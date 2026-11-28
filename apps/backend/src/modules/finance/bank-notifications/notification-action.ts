import type { GraphQLContext } from '../../../core/graphql/graphql.js';
import { withTransactionClient } from '../../../core/database/database.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import { changeTransfer, payCard, purchase, transfer } from '../banking/banking.js';
import { cents, day, invalid, money, statementDates } from '../banking/rules.js';
import type { NotificationMovement } from './notification-analysis.js';

export type Tx = Prisma.TransactionClient;
export type Movement = NotificationMovement & {
  accountId: string;
  categoryId: string | null;
  cardId: string | null;
  otherAccountId: string | null;
  statementDate: string | null;
  bankReferenceIsGlobal?: boolean;
};

export type Action =
  | { type: 'BLOCKED'; reason: string }
  | { type: 'EXISTING'; destination: string; targetId: string }
  | { type: 'CREATE_ACCOUNT'; destination: string; category: string }
  | { type: 'SETTLE_ACCOUNT'; destination: string; targetId: string; category: string; description: string }
  | { type: 'PURCHASE'; destination: string; category: string }
  | { type: 'PAY_CARD'; destination: string; dueDate: string }
  | { type: 'TRANSFER'; destination: string; sourceId: string; destinationId: string; targetId: string | null };

const blocked = (reason: string): Action => ({ type: 'BLOCKED', reason });
const normalized = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '')
  .toLowerCase().replace(/[^a-z\d]+/g, ' ').trim();
const isoDay = (date: Date) => date.toISOString().slice(0, 10);
const offsetDay = (date: Date, days: number) => new Date(date.getTime() + days * 86_400_000);
const decimal = (movement: Movement) => money(BigInt(movement.amountCents));

async function unclaimed<T extends { id: string }>(db: Tx, userId: string, matches: T[]) {
  if (!matches.length) return matches;
  // Identical purchases can be distinct events. A previous notification receipt
  // already explains that ledger row, so it cannot claim another distinct event.
  const linked = await db.bankNotificationSuggestion.findMany({
    where: { userId, status: 'CONFIRMED', entityId: { in: matches.map(item => item.id) } },
    select: { entityId: true }
  });
  const claimed = new Set(linked.map(item => item.entityId));
  return matches.filter(item => !claimed.has(item.id));
}

async function resolveCash(db: Tx, userId: string, movement: Movement, destination: string): Promise<Action> {
  const incoming = movement.kind === 'INCOME';
  const date = day(movement.date);
  const amount = decimal(movement);
  const where = { userId, financialAccountId: movement.accountId, deletedAt: null, amount };
  const exactDescription = (item: { description: string }) => normalized(item.description) === normalized(movement.description);
  const occurredAt = { gte: date, lt: offsetDay(date, 1) };
  const existing = incoming
    ? await db.income.findMany({ where: { ...where, occurredAt } })
    : await db.expense.findMany({ where: { ...where, occurredAt } });
  const duplicates = await unclaimed(db, userId, existing.filter(exactDescription).map(item => ({
    id: item.settlementId ?? item.id
  })));
  if (duplicates.length === 1) return { type: 'EXISTING', destination, targetId: duplicates[0]!.id };
  if (duplicates.length > 1) return blocked('Há mais de um lançamento compatível.');

  const dueDate = { gte: offsetDay(date, -7), lt: offsetDay(date, 8) };
  const open = { ...where, dueDate, status: { in: ['PENDING', 'OVERDUE'] } };
  const pending = (incoming
    ? await db.accountReceivable.findMany({ where: open, include: { category: true } })
    : await db.accountPayable.findMany({ where: { ...open, cardStatementKey: null }, include: { category: true } }))
    .filter(exactDescription);
  if (pending.length > 1) return blocked('Há mais de uma conta pendente compatível.');
  if (pending.length === 1) {
    const item = pending[0]!;
    return { type: 'SETTLE_ACCOUNT', destination, targetId: item.id, category: item.category.name, description: item.description };
  }

  const category = await findCategory(db, userId, movement.categoryId, incoming ? 'INCOME' : 'EXPENSE');
  if (!category) return blocked('Atualize a categoria padrão nas configurações.');
  return { type: 'CREATE_ACCOUNT', destination, category: category.name };
}

function findCategory(db: Tx, userId: string, id: string | null, type: 'INCOME' | 'EXPENSE') {
  if (!id) return null;
  return db.financialCategory.findFirst({ where: { id, userId, deletedAt: null, type: { in: [type, 'BOTH'] } } });
}

async function resolveTransfer(db: Tx, userId: string, movement: Movement, bankReference: string | null): Promise<Action> {
  if (!movement.otherAccountId || movement.otherAccountId === movement.accountId) {
    return blocked('A outra conta da transferência não pôde ser identificada.');
  }
  const incoming = movement.kind === 'TRANSFER_IN';
  const sourceId = incoming ? movement.otherAccountId : movement.accountId;
  const destinationId = incoming ? movement.accountId : movement.otherAccountId;
  const accounts = await db.financialAccount.findMany({
    where: { userId, id: { in: [sourceId, destinationId] }, archived: false }, select: { id: true, name: true }
  });
  if (accounts.length !== 2) return blocked('Uma das contas da transferência não está disponível.');
  const destination = accounts.find(item => item.id === sourceId)!.name + ' → ' + accounts.find(item => item.id === destinationId)!.name;
  const date = day(movement.date);
  let matches = await db.transfer.findMany({
    where: { userId, sourceId, destinationId, amount: decimal(movement), OR: [
      { status: 'COMPLETED', effectiveDate: date },
      { status: 'PENDING', dueDate: { gte: offsetDay(date, -7), lt: offsetDay(date, 8) } }
    ] }
  });
  const completedIds = bankReference ? matches.filter(item => item.status === 'COMPLETED').map(item => item.id) : [];
  if (completedIds.length) {
    const receipts = await db.bankNotificationSuggestion.findMany({
      where: { userId, status: 'CONFIRMED', entityId: { in: completedIds }, bankReference: { not: null } },
      select: { entityId: true, bankReference: true, movement: true }
    });
    // Opposite banks may use different local references for the same transfer.
    const oppositeKind = incoming ? 'TRANSFER_OUT' : 'TRANSFER_IN';
    const distinctTransfers = new Set(receipts.filter(receipt => {
      if (receipt.bankReference === bankReference) return false;
      const previous = receipt.movement as unknown as Movement;
      const bothGlobal = previous.bankReferenceIsGlobal && movement.bankReferenceIsGlobal;
      return previous.kind === movement.kind || (previous.kind === oppositeKind && bothGlobal);
    }).map(receipt => receipt.entityId));
    matches = matches.filter(item => !distinctTransfers.has(item.id));
  }
  if (matches.length > 1) return blocked('Há mais de uma transferência compatível.');
  const match = matches[0];
  if (match?.status === 'COMPLETED') return { type: 'EXISTING', destination, targetId: match.id };
  return { type: 'TRANSFER', destination, sourceId, destinationId, targetId: match?.id ?? null };
}

async function resolveCard(db: Tx, userId: string, movement: Movement): Promise<Action> {
  const card = movement.cardId ? await db.creditCard.findFirst({
    where: { id: movement.cardId, userId, financialAccountId: movement.accountId, archived: false }
  }) : null;
  if (!card) return blocked('O cartão da movimentação não pôde ser identificado.');
  const date = day(movement.date);
  const destination = card.name;
  if (movement.kind === 'CARD_PAYMENT') {
    const dueDate = movement.statementDate ? day(movement.statementDate) : undefined;
    const existing = await db.creditCardPayment.findMany({
      where: { cardId: card.id, paidOn: date, amount: decimal(movement), reversed: false, ...(dueDate ? { dueDate } : {}) }
    });
    if (existing.length === 1) return { type: 'EXISTING', destination, targetId: existing[0]!.id };
    if (existing.length > 1) return blocked('Há mais de um pagamento de fatura compatível.');
    const items = await db.creditCardPurchase.findMany({
      where: { cardId: card.id }, select: { dueDate: true, amount: true, paidAmount: true }
    });
    const balances = new Map<string, bigint>();
    for (const item of items) {
      const due = isoDay(item.dueDate);
      balances.set(due, (balances.get(due) ?? 0n) + cents(String(item.amount)) - cents(String(item.paidAmount), true));
    }
    const paid = BigInt(movement.amountCents);
    const matches = [...balances].filter(([dueDate, balance]) => movement.statementDate
      ? dueDate === movement.statementDate && balance >= paid : balance === paid);
    if (matches.length !== 1) return blocked('A fatura paga não pôde ser identificada pelo valor.');
    return { type: 'PAY_CARD', destination, dueDate: matches[0]![0] };
  }

  let month = date.getUTCMonth();
  let cycle = statementDates(date.getUTCFullYear(), month, card.dueDay, card.closingDay, card.dynamicDays, card.businessDays);
  while (date >= cycle.closing) {
    cycle = statementDates(date.getUTCFullYear(), ++month, card.dueDay, card.closingDay, card.dynamicDays, card.businessDays);
  }
  const firstParts = await db.creditCardPurchase.findMany({
    where: { cardId: card.id, installmentNumber: 1, installmentTotal: movement.installments ?? 1, OR: [
      { purchasedOn: date }, { purchasedOn: null, dueDate: cycle.due }
    ] }
  });
  const matchingParts = await unclaimed(db, userId, firstParts.filter(item => normalized(item.description) === normalized(movement.description)));
  if (matchingParts.length) {
    const parts = await db.creditCardPurchase.findMany({
      where: { cardId: card.id, operationId: { in: matchingParts.map(item => item.operationId) } }
    });
    const amounts = new Map<string, bigint>();
    for (const part of parts) amounts.set(part.operationId, (amounts.get(part.operationId) ?? 0n) + cents(String(part.amount)));
    const matches = matchingParts.filter(item => amounts.get(item.operationId) === BigInt(movement.amountCents));
    if (matches.length === 1) return { type: 'EXISTING', destination, targetId: matches[0]!.id };
    if (matches.length > 1) return blocked('Há mais de uma compra compatível no cartão.');
  }
  const category = await findCategory(db, userId, movement.categoryId, 'EXPENSE');
  if (!category) return blocked('Atualize a categoria padrão nas configurações.');
  return { type: 'PURCHASE', destination, category: category.name };
}

export async function resolveNotificationAction(db: Tx, userId: string, movement: Movement, bankReference: string | null): Promise<Action> {
  const account = await db.financialAccount.findFirst({
    where: { id: movement.accountId, userId, archived: false }, select: { name: true }
  });
  if (!account) return blocked('A conta vinculada à notificação não está disponível.');
  if (movement.kind === 'TRANSFER_IN' || movement.kind === 'TRANSFER_OUT') return resolveTransfer(db, userId, movement, bankReference);
  if (movement.kind === 'CARD_PURCHASE' || movement.kind === 'CARD_PAYMENT') return resolveCard(db, userId, movement);
  return resolveCash(db, userId, movement, account.name);
}

export async function executeNotificationAction(
  tx: Tx, context: GraphQLContext, userId: string, operationId: string, movement: Movement, action: Action
): Promise<string> {
  const amount = decimal(movement);
  const date = day(movement.date);
  const incoming = movement.kind === 'INCOME';
  switch (action.type) {
    case 'EXISTING':
      return action.targetId;
    case 'BLOCKED':
      return invalid(action.reason);
    case 'CREATE_ACCOUNT': {
      const data = {
        userId, financialAccountId: movement.accountId, amount, dueDate: date,
        categoryId: movement.categoryId!, description: movement.description
      };
      // Settlement triggers create the matching ledger row at the movement date.
      return incoming
        ? (await tx.accountReceivable.create({ data: { ...data, status: 'RECEIVED', receivedAt: date } })).id
        : (await tx.accountPayable.create({ data: { ...data, status: 'PAID', paidAt: date } })).id;
    }
    case 'SETTLE_ACCOUNT': {
      const where = {
        id: action.targetId, userId, financialAccountId: movement.accountId, amount, deletedAt: null,
        status: { in: ['PENDING', 'OVERDUE'] }, description: action.description
      };
      const changed = incoming
        ? await tx.accountReceivable.updateMany({ where, data: { status: 'RECEIVED', receivedAt: date } })
        : await tx.accountPayable.updateMany({ where: { ...where, cardStatementKey: null }, data: { status: 'PAID', paidAt: date } });
      if (changed.count !== 1) invalid('A conta mudou antes da confirmação. Revise a sugestão novamente.');
      return action.targetId;
    }
    case 'TRANSFER': {
      const result = await withTransactionClient(tx, () => action.targetId
        ? changeTransfer(context, action.targetId, false, movement.date)
        : transfer(context, { operationId, sourceId: action.sourceId, destinationId: action.destinationId,
          amount, dueDate: movement.date, effectiveDate: movement.date }));
      return result.id;
    }
    case 'PURCHASE':
      await withTransactionClient(tx, () => purchase(context, {
        operationId, cardId: movement.cardId!, categoryId: movement.categoryId!, description: movement.description,
        amount, purchasedOn: movement.date, first: 1, total: movement.installments ?? 1
      }));
      return (await tx.creditCardPurchase.findFirstOrThrow({
        where: { cardId: movement.cardId!, operationId, installmentNumber: 1 }, select: { id: true }
      })).id;
    case 'PAY_CARD':
      await withTransactionClient(tx, () => payCard(context, {
        operationId, cardId: movement.cardId!, amount, dueDate: action.dueDate, paidOn: movement.date
      }));
      return (await tx.creditCardPayment.findUniqueOrThrow({
        where: { cardId_operationId: { cardId: movement.cardId!, operationId } }, select: { id: true }
      })).id;
  }
}

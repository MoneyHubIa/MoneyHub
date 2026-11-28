import { createHash } from 'node:crypto';
import { GraphQLError } from 'graphql';
import { z } from 'zod';
import { getPrismaClient } from '../../../core/database/database.js';
import type { GraphQLContext } from '../../../core/graphql/graphql.js';
import { appLogger } from '../../../core/http-logger/http-logger.js';
import type { BankNotificationSuggestion, Prisma } from '../../../generated/prisma/client.js';
import { requireVerifiedUserId } from '../financial-categories/financial-categories.js';
import { lockBankingUser } from '../banking/banking.js';
import { day, invalid, money } from '../banking/rules.js';
import { analyzeBankNotification, movementInput, redactNotificationText } from './notification-analysis.js';
import { executeNotificationAction, resolveNotificationAction, type Action, type Movement } from './notification-action.js';

const uuid = z.string().uuid();
const prepareInput = z.object({
  scopeId: uuid,
  eventId: uuid,
  accountId: uuid,
  incomeCategoryId: uuid.nullish(),
  expenseCategoryId: uuid.nullish(),
  cardId: uuid.nullish(),
  otherAccountId: uuid.nullish(),
  statementDate: z.string().nullish(),
  bankReference: z.string().regex(/^[a-f0-9]{64}$/).nullish(),
  bankReferenceIsGlobal: z.boolean().nullish(),
  captureDate: z.string(),
  movement: movementInput.nullish(),
  messageForAnalysis: z.string().max(700).nullish()
});
const maxAgeMs = 7 * 86_400_000;
const actionRevision = (action: Action) => createHash('sha256')
  .update(JSON.stringify(Object.entries(action).sort())).digest('hex');
const actionValue = (action: Action) => JSON.parse(JSON.stringify(action)) as Prisma.InputJsonValue;

function preview(row: BankNotificationSuggestion) {
  const action = row.action as unknown as Action;
  const movement = row.movement as unknown as Movement;
  return {
    id: row.id,
    eventId: row.eventId,
    status: row.status,
    revision: actionRevision(action),
    kind: movement.kind,
    amount: money(BigInt(movement.amountCents)),
    date: movement.date,
    installments: movement.installments ?? null,
    description: action.type === 'SETTLE_ACCOUNT' ? action.description : movement.description,
    destination: 'destination' in action ? action.destination : null,
    category: 'category' in action ? action.category : null,
    action: action.type,
    reason: action.type === 'BLOCKED' ? action.reason : null
  };
}

function eventMatch(userId: string, eventId: string, bankReference?: string | null) {
  return { userId, OR: [{ eventId }, ...(bankReference ? [{ bankReference }] : [])] };
}

function belongsToDevice(row: BankNotificationSuggestion, scopeId: string, eventId: string) {
  return row.scopeId === scopeId && row.eventId === eventId && row.expiresAt > new Date() ? preview(row) : null;
}

function recordStatus(status: string) {
  appLogger.info({ event: 'bank_notification_suggestion', status });
}

async function requireBrl(db: Pick<Prisma.TransactionClient, 'profile'>, userId: string) {
  const profile = await db.profile.findUnique({ where: { userId }, select: { preferredCurrency: true } });
  if (profile?.preferredCurrency !== 'BRL') invalid('Notificações bancárias exigem perfil em BRL.');
}

export async function prepareBankNotification(context: GraphQLContext, raw: unknown) {
  const userId = requireVerifiedUserId(context);
  const parsed = prepareInput.safeParse(raw);
  if (!parsed.success || Boolean(parsed.data.movement) === Boolean(parsed.data.messageForAnalysis)) {
    return invalid('Dados da notificação bancária inválidos.');
  }
  const input = parsed.data;
  const captureDate = day(input.captureDate);
  const now = Date.now();
  if (captureDate.getTime() < now - maxAgeMs - 86_400_000 || captureDate.getTime() > now + 86_400_000) {
    return null;
  }
  const db = getPrismaClient();
  const where = eventMatch(userId, input.eventId, input.bankReference);
  const existing = await db.bankNotificationSuggestion.findFirst({ where });
  if (existing) return belongsToDevice(existing, input.scopeId, input.eventId);
  await requireBrl(db, userId);
  if (!await db.financialAccount.findFirst({ where: { id: input.accountId, userId }, select: { id: true } })) {
    return invalid('A conta vinculada à notificação não pertence à sessão atual.');
  }
  if (!await db.financialAccount.findFirst({ where: { id: input.accountId, userId }, select: { id: true } })) {
    return invalid('A conta vinculada à notificação não pertence à sessão atual.');
  }

  const extraction = input.movement ?? await analyzeBankNotification(input.messageForAnalysis!, input.captureDate).catch(error => {
    recordStatus('ANALYSIS_FAILED');
    throw error;
  });
  if (!extraction) { recordStatus('UNDETERMINED'); return null; }
  const statementDate = input.statementDate ? day(input.statementDate).toISOString().slice(0, 10) : null;
  const movementDate = day(!input.movement && extraction.date === statementDate ? input.captureDate : extraction.date);
  if (movementDate.getTime() > captureDate.getTime() + 86_400_000) return null;
  const movement: Movement = {
    ...extraction,
    date: movementDate.toISOString().slice(0, 10),
    description: redactNotificationText(extraction.description),
    installments: extraction.kind === 'CARD_PURCHASE' ? extraction.installments ?? 1 : null,
    accountId: input.accountId,
    categoryId: (extraction.kind === 'INCOME' ? input.incomeCategoryId : input.expenseCategoryId) ?? null,
    cardId: input.cardId ?? null,
    otherAccountId: input.otherAccountId ?? null,
    statementDate,
    bankReferenceIsGlobal: Boolean(input.bankReference && input.bankReferenceIsGlobal)
  };
  const result = await db.$transaction(async tx => {
    await lockBankingUser(tx, userId);
    const previous = await tx.bankNotificationSuggestion.findFirst({ where });
    if (previous) return belongsToDevice(previous, input.scopeId, input.eventId);
    const action = await resolveNotificationAction(tx, userId, movement, input.bankReference ?? null);
    const row = await tx.bankNotificationSuggestion.create({
      data: {
        userId, scopeId: input.scopeId, eventId: input.eventId, bankReference: input.bankReference ?? null,
        status: action.type === 'BLOCKED' ? 'BLOCKED' : 'PENDING',
        movement: JSON.parse(JSON.stringify(movement)) as Prisma.InputJsonValue,
        action: actionValue(action),
        expiresAt: new Date(now + maxAgeMs)
      }
    });
    return preview(row);
  });
  if (result) recordStatus(result.status);
  return result;
}

export async function listBankNotifications(context: GraphQLContext, scope: string) {
  const userId = requireVerifiedUserId(context);
  if (!uuid.safeParse(scope).success) return invalid('Identificador de configuração inválido.');
  const rows = await getPrismaClient().bankNotificationSuggestion.findMany({
    where: { userId, scopeId: scope, status: { in: ['PENDING', 'BLOCKED'] }, expiresAt: { gt: new Date() } },
    orderBy: [{ status: 'desc' }, { createdAt: 'asc' }], take: 30
  });
  return rows.map(preview);
}

export async function decideBankNotification(
  context: GraphQLContext, input: { id: string; scopeId: string; revision?: string }, confirm: boolean
) {
  const userId = requireVerifiedUserId(context);
  if (!uuid.safeParse(input.id).success || !uuid.safeParse(input.scopeId).success) {
    return invalid('Identificador de sugestão inválido.');
  }
  const result = await getPrismaClient().$transaction(async tx => {
    await lockBankingUser(tx, userId);
    const row = await tx.bankNotificationSuggestion.findFirst({ where: { id: input.id, scopeId: input.scopeId, userId } });
    if (!row) throw new GraphQLError('Sugestão não encontrada.', { extensions: { code: 'NOT_FOUND' } });
    if (row.status === 'CONFIRMED' || row.status === 'IGNORED') return preview(row);
    if (row.expiresAt <= new Date()) return invalid('A sugestão expirou.');
    if (!confirm) return preview(await tx.bankNotificationSuggestion.update({
      where: { id: row.id }, data: { status: 'IGNORED' }
    }));
    await requireBrl(tx, userId);
    const original = row.action as unknown as Action;
    if (input.revision !== actionRevision(original) || row.status !== 'PENDING') return preview(row);
    const movement = row.movement as unknown as Movement;
    const action = await resolveNotificationAction(tx, userId, movement, row.bankReference);
    if (actionRevision(action) !== actionRevision(original)) {
      return preview(await tx.bankNotificationSuggestion.update({
        where: { id: row.id }, data: { action: actionValue(action), status: action.type === 'BLOCKED' ? 'BLOCKED' : 'PENDING' }
      }));
    }
    const entityId = await executeNotificationAction(tx, context, userId, row.id, movement, action).catch(error => {
      recordStatus('EXECUTION_FAILED');
      throw error;
    });
    return preview(await tx.bankNotificationSuggestion.update({
      where: { id: row.id }, data: { status: 'CONFIRMED', entityId }
    }));
  });
  recordStatus(result.status);
  return result;
}

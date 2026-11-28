import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { withDatabaseClient } from '../../../../src/core/database/database.js';
import type { GraphQLContext } from '../../../../src/core/graphql/graphql.js';
import { transfer } from '../../../../src/modules/finance/banking/banking.js';
import { MockLlmAdapter } from '../../../../src/modules/ai/llm-adapter/ai-llm-adapter.js';
import { previewBankStatementImport, confirmBankStatementImport } from '../../../../src/modules/finance/bank-statement-imports/bank-statement-imports.js';
import { decideBankNotification, listBankNotifications, prepareBankNotification } from '../../../../src/modules/finance/bank-notifications/bank-notifications.js';
import { analyzeBankNotification, type NotificationMovement } from '../../../../src/modules/finance/bank-notifications/notification-analysis.js';
import { createTestDatabase } from '../../../helpers/pglite-prisma.js';

test('notification analysis only accepts evidence grounded in the redacted bank message', async () => {
  const message = 'Pagamento compensado de R$ 24,00. Data 27/11/2026. Documento 123.456.789-00, e-mail cliente@example.com. Cartão ****1234, final do cartão 2345 e cartão de crédito final: 3456';
  const valid = {
    kind: 'EXPENSE', amountCents: '2400', date: '2026-11-27', description: 'Pagamento compensado',
    installments: null, evidence: 'Pagamento compensado de R$ 24,00.'
  };
  const adapter = (output: unknown) => new MockLlmAdapter({
    customResponder: prompt => {
      assert.doesNotMatch(prompt.userPrompt, /123\.456\.789-00|cliente@example\.com|1234|2345|3456/);
      assert.match(prompt.userPrompt, /Pagamento compensado de R\$ 24,00/);
      assert.match(prompt.userPrompt, /Cartão \*{4}\[oculto\]/);
      return { content: JSON.stringify(output) };
    }
  });
  assert.deepEqual(await analyzeBankNotification(message, '2026-11-28', adapter(valid)), {
    kind: 'EXPENSE', amountCents: '2400', date: '2026-11-27', description: 'Pagamento compensado', installments: null
  });
  assert.equal(await analyzeBankNotification(message, '2026-11-28', adapter({ ...valid, amountCents: '4200' })), null);
  assert.equal(await analyzeBankNotification(message, '2026-11-28', adapter({ ...valid, kind: 'INCOME' })), null);
  assert.equal(await analyzeBankNotification('Pix recusado de R$ 24,00', '2026-11-28', adapter(valid)), null);
});

test('bank notification suggestions confirm once and use the existing financial ledger', async t => {
  const database = await createTestDatabase();
  const db = database.prisma;
  try {
    await withDatabaseClient(db, async () => {
      async function owner() {
        const user = await db.user.create({
          data: { firebaseUid: randomUUID(), email: `${randomUUID()}@example.test`, profile: { create: { fullName: 'Bank Notification Test' } } },
          include: { profile: true }
        });
        const context: GraphQLContext = {
          requestId: 'bank-notification-test',
          auth: { uid: user.firebaseUid, userId: user.id, profileId: user.profile!.id, email: user.email, emailVerified: true }
        };
        const scopeId = randomUUID();
        const account = await db.financialAccount.findFirstOrThrow({ where: { userId: user.id, isDefault: true } });
        const category = await db.financialCategory.create({ data: { userId: user.id, name: 'Importação', type: 'BOTH' } });
        const today = new Date().toISOString().slice(0, 10);
        const date = new Date(today);
        const common = { scopeId, accountId: account.id, incomeCategoryId: category.id, expenseCategoryId: category.id, captureDate: today };
        const input = (kind: NotificationMovement['kind'], amountCents: string, description: string, options = {}) => ({
          ...common, eventId: randomUUID(), movement: { kind, amountCents, description, date: today }, ...options
        });
        return {
          accountId: account.id, categoryId: category.id, context, userId: user.id, scopeId, today, date, input,
          prepare: async (...args: Parameters<typeof input>) => (await prepareBankNotification(context, input(...args)))!,
          decide: (suggestion: { id: string; revision: string }, confirm = true) => decideBankNotification(context, { ...suggestion, scopeId }, confirm)
        };
      }

      await t.test('prepares without any ledger write, retries safely, and supports ignore', async () => {
        const own = await owner();
        const input = own.input('EXPENSE', '8490', 'Pix Mercado', { bankReference: 'a'.repeat(64) });
        const first = (await prepareBankNotification(own.context, input))!;
        assert.equal(first.status, 'PENDING');
        assert.equal(first.action, 'CREATE_ACCOUNT');
        assert.equal(await db.expense.count({ where: { userId: own.userId } }), 0);
        assert.equal((await prepareBankNotification(own.context, input))?.id, first.id);
        assert.equal(await prepareBankNotification(own.context, { ...input, eventId: randomUUID() }), null);
        await Promise.all([own.decide(first), own.decide(first)]);
        const expense = await db.expense.findFirstOrThrow({ where: { userId: own.userId } });
        assert.equal(expense.amount.toString(), '84.9');
        assert.equal(expense.occurredAt.toISOString(), own.date.toISOString());
        assert.equal(await db.expense.count({ where: { userId: own.userId } }), 1);
        const separatePurchase = await own.prepare('EXPENSE', '8490', 'Pix Mercado');
        assert.equal(separatePurchase.action, 'CREATE_ACCOUNT');
        const ignored = await own.prepare('INCOME', '10000', 'Pix recebido');
        assert.equal((await own.decide(ignored, false)).status, 'IGNORED');
        assert.equal((await own.decide(ignored)).status, 'IGNORED');
        assert.equal(await db.income.count({ where: { userId: own.userId } }), 0);
        const income = await own.prepare('INCOME', '20000', 'Pix recebido');
        assert.equal((await own.decide(income)).status, 'CONFIRMED');
        assert.equal(await db.income.count({ where: { userId: own.userId } }), 1);
        const stranger = await owner();
        assert.deepEqual(await listBankNotifications(stranger.context, own.scopeId), []);
        await assert.rejects(() => decideBankNotification(stranger.context, { ...first, scopeId: own.scopeId }, true), /Sugestão não encontrada/);
      });

      await t.test('revises a pending-account match before settling and reconciles a prior import', async () => {
        const own = await owner();
        const draft = await own.prepare('EXPENSE', '4500', 'Conta de luz');
        const payable = await db.accountPayable.create({ data: {
          description: 'Conta de luz', amount: '45', dueDate: own.date, userId: own.userId,
          categoryId: own.categoryId, financialAccountId: own.accountId
        } });
        const revised = await own.decide(draft);
        assert.equal(revised.status, 'PENDING');
        assert.equal(revised.action, 'SETTLE_ACCOUNT');
        assert.notEqual(revised.revision, draft.revision);
        assert.equal(await db.expense.count({ where: { userId: own.userId } }), 0);
        assert.equal((await own.decide(revised)).status, 'CONFIRMED');
        assert.equal((await db.accountPayable.findUniqueOrThrow({ where: { id: payable.id } })).status, 'PAID');

        const imported = await previewBankStatementImport(own.context, {
          financialAccountId: own.accountId, fileName: 'extrato.csv',
          base64: Buffer.from(`Data;Descrição;Valor\n${own.today};Mercado;-12.34`).toString('base64'),
          csvMapping: { delimiter: ';', dateColumn: 0, descriptionColumn: 1, amountColumn: 2, dateFormat: 'ISO', decimalSeparator: '.' }
        });
        await confirmBankStatementImport(own.context, {
          id: imported.batch!.id, decisions: [{ rowNumber: 2, action: 'CREATE', categoryId: own.categoryId }]
        });
        const duplicate = await own.prepare('EXPENSE', '1234', 'Mercado');
        assert.equal(duplicate.action, 'EXISTING');
        await own.decide(duplicate);
        assert.equal(await db.expense.count({ where: { userId: own.userId } }), 2);
      });

      await t.test('reconciles transfers by bank reference without counting opposite sides twice', async () => {
        const own = await owner();
        const other = await db.financialAccount.findFirstOrThrow({ where: { userId: own.userId, isDefault: false } });
        const outgoing = (amount: string, options = {}) => own.input('TRANSFER_OUT', amount, 'Transfer', {
          ...options, otherAccountId: other.id
        });
        const incoming = (amount: string, options = {}) => own.input('TRANSFER_IN', amount, 'Transfer', {
          ...options, accountId: other.id, otherAccountId: own.accountId
        });
        const prepare = async (input: ReturnType<typeof own.input>) => (await prepareBankNotification(own.context, input))!;

        await transfer(own.context, {
          operationId: randomUUID(), sourceId: own.accountId, destinationId: other.id,
          amount: '30.00', dueDate: own.today, effectiveDate: own.today
        });
        const firstReference = 'a'.repeat(64);
        const first = await prepare(outgoing('3000', { bankReference: firstReference, bankReferenceIsGlobal: true }));
        const second = await prepare(outgoing('3000', { bankReference: 'b'.repeat(64) }));
        assert.equal(first.action, 'EXISTING');
        assert.equal(second.action, 'EXISTING');
        assert.equal((await own.decide(first)).status, 'CONFIRMED');
        assert.equal(await prepareBankNotification(own.context, incoming('3000', {
          bankReference: firstReference, bankReferenceIsGlobal: true, scopeId: randomUUID()
        })), null);
        const revised = await own.decide(second);
        assert.equal(revised.status, 'PENDING');
        assert.equal(revised.action, 'TRANSFER');
        assert.notEqual(revised.revision, second.revision);
        assert.equal((await own.decide(revised)).status, 'CONFIRMED');
        assert.equal((await prepare(incoming('3000'))).status, 'BLOCKED');

        const local = await prepare(outgoing('4000', { bankReference: 'c'.repeat(64) }));
        assert.equal((await own.decide(local)).status, 'CONFIRMED');
        const otherLocal = await prepare(incoming('4000', { bankReference: 'd'.repeat(64) }));
        assert.equal(otherLocal.action, 'EXISTING');
        assert.equal((await own.decide(otherLocal)).status, 'CONFIRMED');
        assert.equal((await prepare(incoming('4000'))).action, 'EXISTING');

        const global = await prepare(outgoing('5000', { bankReference: 'e'.repeat(64), bankReferenceIsGlobal: true }));
        assert.equal((await own.decide(global)).status, 'CONFIRMED');
        const otherGlobal = await prepare(incoming('5000', { bankReference: 'f'.repeat(64), bankReferenceIsGlobal: true }));
        assert.equal(otherGlobal.action, 'TRANSFER');
        assert.equal((await own.decide(otherGlobal)).status, 'CONFIRMED');
        assert.equal(await db.transfer.count({ where: { userId: own.userId, sourceId: own.accountId, destinationId: other.id } }), 5);
      });

      await t.test('handles installments, identifiable card payments and transfers', async () => {
        const own = await owner();
        const card = await db.creditCard.create({ data: {
          userId: own.userId, financialAccountId: own.accountId, name: 'Cartão de teste',
          brand: 'Visa', creditLimit: '1000', dueDay: 15, closingDay: 8
        } });
        const blocked = await own.prepare('CARD_PURCHASE', '15000', 'Loja');
        assert.equal(blocked.status, 'BLOCKED');
        const purchaseInput = own.input('CARD_PURCHASE', '15000', 'Loja', { cardId: card.id });
        purchaseInput.movement = { ...purchaseInput.movement, installments: 3 } as typeof purchaseInput.movement;
        const purchase = (await prepareBankNotification(own.context, purchaseInput))!;
        assert.equal(purchase.action, 'PURCHASE');
        await own.decide(purchase);
        const parts = await db.creditCardPurchase.findMany({ where: { cardId: card.id }, orderBy: { installmentNumber: 'asc' } });
        assert.equal(parts.length, 3);
        assert.ok(parts.every(item => item.amount.toString() === '50'));
        assert.equal(await db.expense.count({ where: { userId: own.userId } }), 0);
        const payment = await own.prepare('CARD_PAYMENT', '2500', 'Fatura paga', {
          cardId: card.id, statementDate: parts[0]!.dueDate.toISOString().slice(0, 10)
        });
        assert.equal(payment.action, 'PAY_CARD');
        await own.decide(payment);
        const duplicatePayment = await own.prepare('CARD_PAYMENT', '2500', 'Fatura paga', {
          cardId: card.id, statementDate: parts[0]!.dueDate.toISOString().slice(0, 10)
        });
        assert.equal(duplicatePayment.action, 'EXISTING');
        await own.decide(duplicatePayment);
        const secondPayment = await own.prepare('CARD_PAYMENT', '2500', 'Fatura paga', {
          cardId: card.id, statementDate: parts[1]!.dueDate.toISOString().slice(0, 10)
        });
        assert.equal(secondPayment.action, 'PAY_CARD');
        await own.decide(secondPayment);
        const payments = await db.creditCardPayment.findMany({ where: { cardId: card.id }, orderBy: { dueDate: 'asc' } });
        assert.deepEqual(payments.map(item => item.dueDate), parts.slice(0, 2).map(item => item.dueDate));
        const other = await db.financialAccount.findFirstOrThrow({ where: { userId: own.userId, isDefault: false } });
        const movement = await own.prepare('TRANSFER_OUT', '3000', 'Transferência entre contas', { otherAccountId: other.id });
        assert.equal(movement.action, 'TRANSFER');
        await own.decide(movement);
        assert.equal(await db.transfer.count({ where: { userId: own.userId, sourceId: own.accountId, destinationId: other.id } }), 1);
        assert.equal(await db.expense.count({ where: { userId: own.userId } }), 2);
      });
    });
  } finally { await database.close(); }
});

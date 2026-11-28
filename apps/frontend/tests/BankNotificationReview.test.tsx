import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { AppState } from 'react-native';
import { BankNotificationReview } from '../src/components/BankNotificationReview';
import {
  BANK_NOTIFICATION_ACCOUNTS, CONFIRM_BANK_NOTIFICATION, IGNORE_BANK_NOTIFICATION,
  PREPARE_BANK_NOTIFICATION, bankNotificationInput,
  type BankNotificationConfig, type BankNotificationEvent, type BankNotificationSuggestion
} from '../src/services/bankNotifications';
import { ThemeProvider } from '../src/theme/ThemeContext';

const mockMutate = jest.fn();
const mockQuery = jest.fn();
const mockRefetch = jest.fn();
const mockSnapshot = jest.fn();
const mockAcknowledge = jest.fn();
const mockParams = jest.fn();
const mockApollo = { mutate: mockMutate, query: mockQuery, refetchQueries: mockRefetch };
jest.mock('@apollo/client/react', () => ({ useApolloClient: () => mockApollo }));
jest.mock('expo-router', () => ({ useLocalSearchParams: () => mockParams() }));
jest.mock('../src/services/bankNotifications', () => ({
  ...jest.requireActual('../src/services/bankNotifications'),
  readBankNotificationSnapshot: (owner: string) => mockSnapshot(owner),
  nativeBankNotifications: {
    addListener: () => ({ remove: jest.fn() }),
    acknowledge: (...args: string[]) => mockAcknowledge(...args)
  }
}));

const config: BankNotificationConfig = {
  sources: { 'app.banco': { accountId: 'bank', cards: { '1234': 'card' } } },
  incomeCategoryId: 'income', expenseCategoryId: 'expense', scopeId: 'scope', allowAnalysis: false
};
const event: BankNotificationEvent = {
  eventId: 'event', packageName: 'app.banco', captureDate: '2026-11-28',
  movement: { kind: 'EXPENSE', date: '2026-11-28', amountCents: '8490', description: 'Pix Mercado' }
};
const suggestion: BankNotificationSuggestion = {
  id: 'draft', eventId: 'event', status: 'PENDING', revision: 'revision', kind: 'EXPENSE', amount: '84.90',
  description: 'Pix Mercado', date: '2026-11-28', installments: null,
  destination: 'Conta Corrente', category: 'Mercado', action: 'CREATE_ACCOUNT', reason: null
};

beforeEach(() => {
  jest.resetAllMocks();
  AppState.currentState = 'active';
  jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: jest.fn() });
  mockParams.mockReturnValue({});
  mockQuery.mockResolvedValue({ data: { myBankNotificationSuggestions: [] } });
  mockSnapshot.mockResolvedValue({ accessGranted: true, config, events: [event] });
  mockRefetch.mockResolvedValue([]);
  mockAcknowledge.mockResolvedValue(undefined);
});

test('Android asks once before confirming a captured expense', async () => {
  mockMutate.mockResolvedValueOnce({ data: { prepareBankNotification: suggestion } })
    .mockResolvedValueOnce({ data: { confirmBankNotification: { ...suggestion, status: 'CONFIRMED' } } });
  await render(<ThemeProvider><BankNotificationReview owner="user" request={0} /></ThemeProvider>);
  await waitFor(() => expect(screen.getByText('Quer lançar esta movimentação?')).toBeOnTheScreen());
  expect(screen.getByText(/Pix Mercado.*84,90/)).toBeOnTheScreen();
  expect(screen.getByText('Conta Corrente')).toBeOnTheScreen();
  expect(mockMutate).toHaveBeenCalledTimes(1);
  expect(mockMutate).toHaveBeenCalledWith(expect.objectContaining({ mutation: PREPARE_BANK_NOTIFICATION }));
  expect(mockAcknowledge).toHaveBeenCalledWith('user', 'scope', 'event');
  await fireEvent.press(screen.getByRole('button', { name: 'Lançar' }));
  await waitFor(() => expect(screen.getByText('Movimentação lançada.')).toBeOnTheScreen());
  expect(mockMutate).toHaveBeenLastCalledWith(expect.objectContaining({
    mutation: CONFIRM_BANK_NOTIFICATION, variables: { id: 'draft', scopeId: 'scope', revision: 'revision' }
  }));
});

test('skips processing when Android access has been revoked', async () => {
  mockSnapshot.mockResolvedValue({ accessGranted: false, config, events: [event] });
  await render(<ThemeProvider><BankNotificationReview owner="user" request={0} /></ThemeProvider>);
  expect(mockQuery).not.toHaveBeenCalled();
  expect(mockMutate).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: 'Lançar' })).toBeNull();
});

test('ignores a suggestion without confirming it or refreshing the ledger', async () => {
  mockSnapshot.mockResolvedValue({ accessGranted: true, config, events: [] });
  mockQuery.mockResolvedValue({ data: { myBankNotificationSuggestions: [suggestion] } });
  mockMutate.mockResolvedValueOnce({ data: { ignoreBankNotification: { ...suggestion, status: 'IGNORED' } } });

  await render(<ThemeProvider><BankNotificationReview owner="user" request={0} /></ThemeProvider>);
  await fireEvent.press(await screen.findByRole('button', { name: 'Ignorar' }));

  expect(mockMutate).toHaveBeenCalledTimes(1);
  expect(mockMutate).toHaveBeenCalledWith(expect.objectContaining({
    mutation: IGNORE_BANK_NOTIFICATION, variables: { id: 'draft', scopeId: 'scope' }
  }));
  expect(mockRefetch).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: 'Ignorar' })).toBeNull();
});

test('asks for confirmation again when the server revises the action', async () => {
  const revised = { ...suggestion, revision: 'revision-2', action: 'EXISTING' };
  mockSnapshot.mockResolvedValue({ accessGranted: true, config, events: [] });
  mockQuery.mockResolvedValue({ data: { myBankNotificationSuggestions: [suggestion] } });
  mockMutate.mockResolvedValueOnce({ data: { confirmBankNotification: revised } })
    .mockResolvedValueOnce({ data: { confirmBankNotification: { ...revised, status: 'CONFIRMED' } } });

  await render(<ThemeProvider><BankNotificationReview owner="user" request={0} /></ThemeProvider>);
  await fireEvent.press(await screen.findByRole('button', { name: 'Lançar' }));

  expect(await screen.findByRole('alert')).toHaveTextContent('A sugestão mudou. Revise os dados para decidir.');
  expect(mockMutate).toHaveBeenCalledTimes(1);
  expect(mockRefetch).not.toHaveBeenCalled();
  await fireEvent.press(screen.getByRole('button', { name: 'Vincular' }));

  expect(mockMutate).toHaveBeenNthCalledWith(2, expect.objectContaining({
    mutation: CONFIRM_BANK_NOTIFICATION, variables: { id: 'draft', scopeId: 'scope', revision: revised.revision }
  }));
  expect(await screen.findByText('Movimentação vinculada ao lançamento existente.')).toBeOnTheScreen();
  expect(mockRefetch).toHaveBeenCalledWith({ include: 'active' });
  await fireEvent.press(screen.getByRole('button', { name: 'Fechar' }));
  expect(screen.queryByText('Movimentação vinculada ao lançamento existente.')).toBeNull();
});

test('keeps a captured transfer queued after a transient failure until retry succeeds', async () => {
  const transfer: BankNotificationEvent = {
    ...event,
    otherAccountDigits: '5678',
    movement: { ...event.movement!, kind: 'TRANSFER_OUT' }
  };
  const transferSuggestion: BankNotificationSuggestion = { ...suggestion, kind: 'TRANSFER_OUT', action: 'TRANSFER' };
  mockParams.mockReturnValue({ bankNotification: event.eventId });
  mockSnapshot.mockResolvedValue({ accessGranted: true, config, events: [transfer] });
  mockQuery.mockImplementation(async ({ query }) => query === BANK_NOTIFICATION_ACCOUNTS
    ? { data: { myFinancialAccounts: [{ id: 'other', name: 'Outra conta', accountNumber: '0000-5678', archived: false }] } }
    : { data: { myBankNotificationSuggestions: [] } });
  mockMutate.mockRejectedValueOnce(new Error('Connection lost'))
    .mockResolvedValueOnce({ data: { prepareBankNotification: transferSuggestion } });

  await render(<ThemeProvider><BankNotificationReview owner="user" request={0} /></ThemeProvider>);
  const retry = await screen.findByRole('button', { name: 'Tentar novamente' });
  expect(screen.getByText('Não foi possível atualizar as sugestões.')).toBeOnTheScreen();
  expect(mockAcknowledge).not.toHaveBeenCalled();
  await fireEvent.press(retry);

  expect(await screen.findByRole('button', { name: 'Lançar' })).toBeOnTheScreen();
  expect(mockMutate).toHaveBeenCalledTimes(2);
  expect(mockMutate).toHaveBeenLastCalledWith(expect.objectContaining({
    mutation: PREPARE_BANK_NOTIFICATION,
    variables: { input: expect.objectContaining({ eventId: event.eventId, otherAccountId: 'other' }) }
  }));
  expect(mockAcknowledge).toHaveBeenCalledTimes(1);
  expect(mockAcknowledge).toHaveBeenCalledWith('user', 'scope', 'event');
});

test('only sends fallback text with consent and resolves unambiguous destinations', () => {
  const fallback = {
    eventId: event.eventId, packageName: event.packageName, captureDate: event.captureDate,
    messageForAnalysis: 'Pagamento compensado de R$ 84,90',
    statementDate: '2026-12-10'
  };
  expect(bankNotificationInput(config, fallback, [])).toBeNull();
  expect(bankNotificationInput({ ...config, allowAnalysis: true }, fallback, [])).toMatchObject({
    messageForAnalysis: fallback.messageForAnalysis,
    statementDate: fallback.statementDate
  });
  const accounts = [{ id: 'other', name: 'Outra conta', archived: false, accountNumber: '0000-5678' }];
  expect(bankNotificationInput(config, { ...event, cardDigits: '1234', otherAccountDigits: '5678' }, accounts))
    .toMatchObject({ cardId: 'card', otherAccountId: 'other' });
  expect(bankNotificationInput(config, { ...event, cardDigits: '9999' }, accounts)).toMatchObject({ cardId: null });
});

test('sends the captured statement date and reference metadata without the card digits', () => {
  const payment: BankNotificationEvent = {
    ...event,
    movement: { kind: 'CARD_PAYMENT', date: event.captureDate, amountCents: '8490', description: 'Pagamento de fatura' },
    cardDigits: '1234',
    statementDate: '2026-12-10',
    bankReference: 'a'.repeat(64),
    bankReferenceIsGlobal: true
  };
  const input = bankNotificationInput(config, payment, []);
  expect(input).toMatchObject({
    cardId: 'card',
    statementDate: payment.statementDate,
    bankReference: payment.bankReference,
    bankReferenceIsGlobal: true
  });
  expect(input).not.toHaveProperty('cardDigits');
});

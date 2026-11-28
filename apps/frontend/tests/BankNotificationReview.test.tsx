import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { AppState } from 'react-native';
import { BankNotificationReview } from '../src/components/BankNotificationReview';
import {
  CONFIRM_BANK_NOTIFICATION, PREPARE_BANK_NOTIFICATION, bankNotificationInput,
  type BankNotificationConfig, type BankNotificationEvent, type BankNotificationSuggestion
} from '../src/services/bankNotifications';
import { ThemeProvider } from '../src/theme/ThemeContext';

const mockMutate = jest.fn();
const mockQuery = jest.fn();
const mockRefetch = jest.fn();
const mockSnapshot = jest.fn();
const mockAcknowledge = jest.fn();
const mockApollo = { mutate: mockMutate, query: mockQuery, refetchQueries: mockRefetch };
jest.mock('@apollo/client/react', () => ({ useApolloClient: () => mockApollo }));
jest.mock('expo-router', () => ({ useLocalSearchParams: () => ({}) }));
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

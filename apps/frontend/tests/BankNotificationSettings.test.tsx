import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { AppState } from 'react-native';
import { BankNotificationSettings } from '../src/components/BankNotificationSettings';
import {
  BANK_NOTIFICATION_CONTEXT,
  type BankNotificationConfig,
  type BankNotificationContext,
  type BankNotificationSnapshot
} from '../src/services/bankNotifications';
import { ThemeProvider } from '../src/theme/ThemeContext';

const mockUser = jest.fn();
const mockQuery = jest.fn();
const mockSnapshot = jest.fn();
const mockListApps = jest.fn();
const mockSaveSettings = jest.fn();
const mockOpenNotificationAccess = jest.fn();
const mockRequestAlerts = jest.fn();

jest.mock('@apollo/client/react', () => ({ useQuery: (...args: unknown[]) => mockQuery(...args) }));
jest.mock('../src/providers/AuthProvider', () => ({ useAuth: () => ({ user: mockUser() }) }));
jest.mock('../src/services/bankNotifications', () => ({
  ...jest.requireActual('../src/services/bankNotifications'),
  readBankNotificationSnapshot: (owner: string) => mockSnapshot(owner),
  nativeBankNotifications: {
    listApps: () => mockListApps(),
    saveSettings: (owner: string, settings: string | null) => mockSaveSettings(owner, settings),
    openNotificationAccess: () => mockOpenNotificationAccess(),
    requestAlerts: () => mockRequestAlerts()
  }
}));

const context: BankNotificationContext = {
  myProfile: { preferredCurrency: 'BRL' },
  myFinancialAccounts: [
    { id: 'bank', name: 'Conta Corrente', accountNumber: null, archived: false },
    { id: 'other', name: 'Poupança', accountNumber: null, archived: false },
    { id: 'archived', name: 'Conta arquivada', accountNumber: null, archived: true }
  ],
  myCreditCards: [
    { id: 'card', name: 'Cartão Principal', financialAccountId: 'bank', archived: false },
    { id: 'secondary', name: 'Cartão Secundário', financialAccountId: 'bank', archived: false },
    { id: 'savings', name: 'Cartão Poupança', financialAccountId: 'other', archived: false },
    { id: 'archived-card', name: 'Cartão arquivado', financialAccountId: 'bank', archived: true }
  ],
  myCategories: [
    { id: 'income', name: 'Salário', type: 'INCOME' },
    { id: 'expense', name: 'Mercado', type: 'EXPENSE' },
    { id: 'shared', name: 'Outros', type: 'BOTH' }
  ]
};
const config: BankNotificationConfig = {
  scopeId: 'scope',
  sources: { 'app.banco': { accountId: 'bank', cards: { '1234': 'card' } } },
  incomeCategoryId: 'income',
  expenseCategoryId: 'expense',
  allowAnalysis: false
};
const inactive: BankNotificationSnapshot = { accessGranted: false, alertsEnabled: false };

function showSettings(onReview?: () => void) {
  return render(<ThemeProvider><BankNotificationSettings onReview={onReview} /></ThemeProvider>);
}

function button(name: string) {
  return screen.getByRole('button', { name });
}

async function select(label: string, option: string) {
  await fireEvent.press(button(label));
  await fireEvent.press(button(option));
}

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: jest.fn() });
  mockUser.mockReturnValue({ uid: 'user', emailVerified: true });
  mockQuery.mockReturnValue({ data: context, loading: false });
  mockSnapshot.mockResolvedValue(inactive);
  mockListApps.mockResolvedValue(JSON.stringify([{ packageName: 'app.banco', name: 'Banco' }]));
  mockSaveSettings.mockResolvedValue(null);
});

afterEach(() => {
  jest.restoreAllMocks();
});

test('configures eligible accounts and cards and saves the selected categories and consent', async () => {
  await showSettings();

  expect(mockQuery).toHaveBeenCalledWith(BANK_NOTIFICATION_CONTEXT);
  expect(button('Ativar captura')).toBeDisabled();
  await select('App bancário', 'Banco');
  await fireEvent.press(button('Conta vinculada'));
  expect(screen.queryByRole('button', { name: 'Conta arquivada' })).toBeNull();
  await fireEvent.press(button('Conta Corrente'));

  await fireEvent.press(button('Cartão de crédito'));
  expect(screen.queryByRole('button', { name: 'Cartão arquivado' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Cartão Poupança' })).toBeNull();
  await fireEvent.press(button('Cartão Principal'));
  const digits = screen.getByLabelText('Final do cartão');
  await fireEvent.changeText(digits, '12a');
  expect(button('Vincular cartão')).toBeDisabled();
  await fireEvent.changeText(digits, '12a34');
  await fireEvent.press(button('Vincular cartão'));
  expect(screen.getByText('Cartão Principal · final 1234')).toBeOnTheScreen();

  await select('Cartão de crédito', 'Cartão Principal');
  await fireEvent.changeText(digits, '4321');
  await fireEvent.press(button('Vincular cartão'));
  expect(screen.queryByText('Cartão Principal · final 1234')).toBeNull();

  await select('Cartão de crédito', 'Cartão Secundário');
  await fireEvent.changeText(digits, '5678');
  await fireEvent.press(button('Vincular cartão'));
  await fireEvent.press(button('Desvincular cartão final 4321'));
  expect(screen.queryByText('Cartão Principal · final 4321')).toBeNull();

  await select('Categoria padrão de entradas', 'Salário');
  expect(button('Ativar captura')).toBeDisabled();
  await select('Categoria padrão de saídas', 'Outros');
  await fireEvent.press(screen.getByRole('switch', { name: 'Permitir análise pela IA quando necessário' }));
  const settings = {
    sources: { 'app.banco': { accountId: 'bank', cards: { '5678': 'secondary' } } },
    incomeCategoryId: 'income',
    expenseCategoryId: 'shared',
    allowAnalysis: true
  };
  mockSnapshot.mockResolvedValueOnce({ ...inactive, config: { ...settings, scopeId: 'scope' } });
  await fireEvent.press(button('Ativar captura'));

  expect(mockSaveSettings).toHaveBeenCalledTimes(1);
  const [owner, saved] = mockSaveSettings.mock.calls[0]!;
  expect(owner).toBe('user');
  expect(JSON.parse(saved)).toEqual(settings);
  expect(await screen.findByText('Acesso às notificações pendente')).toBeOnTheScreen();
});

test('refreshes access after returning to the app, opens review and disables capture', async () => {
  const remove = jest.fn();
  const appState = jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove });
  const review = jest.fn();
  mockSnapshot.mockResolvedValue({ ...inactive, config });
  const view = await showSettings(review);

  expect(await screen.findByText('Acesso às notificações pendente')).toBeOnTheScreen();
  expect(screen.queryByRole('button', { name: 'Ver sugestões de lançamento' })).toBeNull();
  await fireEvent.press(button('Conceder acesso no Android'));
  await fireEvent.press(button('Ativar avisos no Android'));
  expect(mockOpenNotificationAccess).toHaveBeenCalledTimes(1);
  expect(mockRequestAlerts).toHaveBeenCalledTimes(1);

  const onStateChange = appState.mock.calls[0]![1];
  await act(async () => onStateChange('background'));
  expect(mockSnapshot).toHaveBeenCalledTimes(1);
  mockSnapshot.mockResolvedValueOnce({ accessGranted: true, alertsEnabled: true, config });
  await act(async () => onStateChange('active'));
  expect(screen.getByText('Captura ativa')).toBeOnTheScreen();
  expect(button('Gerenciar acesso no Android')).toBeOnTheScreen();
  expect(screen.queryByRole('button', { name: 'Ativar avisos no Android' })).toBeNull();
  await fireEvent.press(button('Ver sugestões de lançamento'));
  expect(review).toHaveBeenCalledTimes(1);

  mockSnapshot.mockResolvedValueOnce(inactive);
  await fireEvent.press(button('Desativar captura'));
  expect(mockSaveSettings).toHaveBeenCalledWith('user', null);
  expect(await screen.findByText('Captura desativada')).toBeOnTheScreen();
  await view.unmount();
  expect(remove).toHaveBeenCalledTimes(1);
});

test('keeps cards when reselecting the same account and clears links after changing accounts', async () => {
  mockSnapshot.mockResolvedValue({ ...inactive, config });
  await showSettings();

  expect(await screen.findByText('Cartão Principal · final 1234')).toBeOnTheScreen();
  await select('Conta vinculada', 'Conta Corrente');
  expect(screen.getByText('Cartão Principal · final 1234')).toBeOnTheScreen();
  await select('Conta vinculada', 'Poupança');
  expect(screen.queryByText('Cartão Principal · final 1234')).toBeNull();
  await fireEvent.press(button('Remover app da seleção'));
  expect(screen.queryByText('Apps selecionados: Banco')).toBeNull();
  expect(button('Salvar configuração de captura')).toBeDisabled();
});

test('reports save errors and lets the user retry', async () => {
  mockSnapshot.mockResolvedValue({ ...inactive, config });
  mockSaveSettings.mockRejectedValueOnce(new Error('storage failure'));
  await showSettings();

  await fireEvent.press(await screen.findByRole('button', { name: 'Salvar configuração de captura' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Não foi possível salvar a configuração.');
  expect(button('Salvar configuração de captura')).toBeEnabled();
  await fireEvent.press(button('Salvar configuração de captura'));
  expect(mockSaveSettings).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('alert')).toBeNull();
});

test('hides the settings for unverified sessions', async () => {
  mockUser.mockReturnValue({ uid: 'user', emailVerified: false });
  await showSettings();
  expect(screen.queryByRole('header', { name: 'Notificações bancárias' })).toBeNull();
  expect(mockSnapshot).not.toHaveBeenCalled();
});

test('keeps activation disabled for profiles outside BRL', async () => {
  mockQuery.mockReturnValue({ data: { ...context, myProfile: { preferredCurrency: 'USD' } }, loading: false });
  await showSettings();
  expect(screen.getByText('Disponível para perfis em BRL.')).toBeOnTheScreen();
  expect(button('Ativar captura')).toBeDisabled();
});

test('reports failures loading the Android configuration and financial data', async () => {
  mockSnapshot.mockRejectedValueOnce(new Error('Android configuration unavailable'));
  const view = await showSettings();
  expect(await screen.findByRole('alert')).toHaveTextContent('Não foi possível carregar as configurações do Android.');
  await view.unmount();

  mockQuery.mockReturnValue({ error: new Error('GraphQL unavailable'), loading: false });
  await showSettings();
  expect(screen.getByRole('alert')).toHaveTextContent('Não foi possível carregar suas contas, cartões e categorias.');
  expect(button('Ativar captura')).toBeDisabled();
});

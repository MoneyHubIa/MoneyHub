import { gql } from '@apollo/client';
import { requireOptionalNativeModule } from 'expo';
import { Platform } from 'react-native';

export type BankNotificationKind = 'INCOME' | 'EXPENSE' | 'CARD_PURCHASE' | 'TRANSFER_IN' | 'TRANSFER_OUT' | 'CARD_PAYMENT';
export type BankNotificationMovement = {
  kind: BankNotificationKind;
  amountCents: string;
  description: string;
  date: string;
  installments?: number;
};

export type BankNotificationSource = { accountId: string; cards: Record<string, string> };
export type BankNotificationSettings = {
  sources: Record<string, BankNotificationSource>;
  allowAnalysis: boolean;
  incomeCategoryId: string;
  expenseCategoryId: string;
};
export type BankNotificationConfig = BankNotificationSettings & { scopeId: string };
export type BankNotificationEvent = {
  eventId: string;
  packageName: string;
  captureDate: string;
  movement?: BankNotificationMovement;
  messageForAnalysis?: string;
  cardDigits?: string;
  otherAccountDigits?: string;
  bankReference?: string;
  bankReferenceIsGlobal?: boolean;
  statementDate?: string;
};

export type BankNotificationSnapshot = {
  accessGranted: boolean;
  alertsEnabled: boolean;
  config?: BankNotificationConfig;
  events?: BankNotificationEvent[];
};
export type InstalledApp = { packageName: string; name: string };

type NativeBankNotifications = {
  setOwner(owner: string | null): Promise<void>;
  snapshot(owner: string): Promise<string>;
  listApps(): Promise<string>;
  saveSettings(owner: string, settings: string | null): Promise<string | null>;
  acknowledge(owner: string, scopeId: string, eventId: string): Promise<void>;
  openNotificationAccess(): void;
  requestAlerts(): void;
  addListener(event: 'onBankNotificationChange', listener: () => void): { remove(): void };
};
export const nativeBankNotifications = Platform.OS === 'android'
  ? requireOptionalNativeModule<NativeBankNotifications>('MoneyHubBankNotifications')
  : null;

export async function readBankNotificationSnapshot(owner: string): Promise<BankNotificationSnapshot> {
  const value = await nativeBankNotifications?.snapshot(owner);
  return value ? JSON.parse(value) as BankNotificationSnapshot : { accessGranted: false, alertsEnabled: false };
}

export type BankNotificationAccount = { id: string; name: string; accountNumber: string | null; archived: boolean };
export type BankNotificationContext = {
  myProfile: { preferredCurrency: string };
  myFinancialAccounts: BankNotificationAccount[];
  myCreditCards: { id: string; name: string; financialAccountId: string; archived: boolean }[];
  myCategories: { id: string; name: string; type: string }[];
};
export const BANK_NOTIFICATION_CONTEXT = gql`
  query BankNotificationContext {
    myProfile { preferredCurrency }
    myFinancialAccounts { id name accountNumber archived }
    myCreditCards { id name financialAccountId archived }
    myCategories { id name type }
  }
`;
export const BANK_NOTIFICATION_ACCOUNTS = gql`
  query BankNotificationAccounts {
    myFinancialAccounts { id name accountNumber archived }
  }
`;

export type BankNotificationSuggestion = {
  id: string;
  eventId: string;
  status: 'PENDING' | 'BLOCKED' | 'CONFIRMED' | 'IGNORED';
  revision: string;
  kind: BankNotificationKind;
  amount: string;
  date: string;
  description: string;
  installments: number | null;
  destination: string | null;
  category: string | null;
  action: 'BLOCKED' | 'EXISTING' | 'CREATE_ACCOUNT' | 'SETTLE_ACCOUNT' | 'PURCHASE' | 'PAY_CARD' | 'TRANSFER';
  reason: string | null;
};

const SUGGESTION = gql`
  fragment BankNotificationSuggestionDetails on BankNotificationSuggestion {
    id eventId status revision kind amount date description installments destination category action reason
  }
`;
export const BANK_NOTIFICATION_SUGGESTIONS = gql`
  query BankNotificationSuggestions($scopeId: ID!) {
    myBankNotificationSuggestions(scopeId: $scopeId) { ...BankNotificationSuggestionDetails }
  }
  ${SUGGESTION}
`;
export const PREPARE_BANK_NOTIFICATION = gql`
  mutation PrepareBankNotification($input: PrepareBankNotificationInput!) {
    prepareBankNotification(input: $input) { ...BankNotificationSuggestionDetails }
  }
  ${SUGGESTION}
`;
export const CONFIRM_BANK_NOTIFICATION = gql`
  mutation ConfirmBankNotification($id: ID!, $scopeId: ID!, $revision: String!) {
    confirmBankNotification(id: $id, scopeId: $scopeId, revision: $revision) { ...BankNotificationSuggestionDetails }
  }
  ${SUGGESTION}
`;
export const IGNORE_BANK_NOTIFICATION = gql`
  mutation IgnoreBankNotification($id: ID!, $scopeId: ID!) {
    ignoreBankNotification(id: $id, scopeId: $scopeId) { ...BankNotificationSuggestionDetails }
  }
  ${SUGGESTION}
`;

export function bankNotificationInput(
  config: BankNotificationConfig, event: BankNotificationEvent, accounts: BankNotificationAccount[]
) {
  const source = config.sources[event.packageName];
  if (!source || (!event.movement && !(config.allowAnalysis && event.messageForAnalysis))) return null;
  const cardIds = Object.values(source.cards);
  const cardId = event.cardDigits ? source.cards[event.cardDigits] : cardIds.length === 1 ? cardIds[0] : null;
  const candidates = event.otherAccountDigits ? accounts.filter(account => !account.archived && account.id !== source.accountId
    && account.accountNumber?.replace(/\D/g, '').endsWith(event.otherAccountDigits!)) : [];
  return {
    scopeId: config.scopeId,
    eventId: event.eventId,
    captureDate: event.captureDate,
    accountId: source.accountId,
    incomeCategoryId: config.incomeCategoryId,
    expenseCategoryId: config.expenseCategoryId,
    cardId: cardId ?? null,
    otherAccountId: candidates.length === 1 ? candidates[0]!.id : null,
    bankReference: event.bankReference ?? null,
    bankReferenceIsGlobal: event.bankReferenceIsGlobal,
    statementDate: event.statementDate ?? null,
    ...(event.movement ? { movement: event.movement } : { messageForAnalysis: event.messageForAnalysis })
  };
}

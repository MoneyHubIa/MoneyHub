import type { GraphQLContext } from '../../../core/graphql/graphql.js';
import { decideBankNotification, listBankNotifications, prepareBankNotification } from './bank-notifications.js';
import { bankNotificationKinds } from './notification-analysis.js';

export const bankNotificationsTypeDefs = `
  enum BankNotificationKind { ${bankNotificationKinds.join(' ')} }
  enum BankNotificationStatus { PENDING BLOCKED CONFIRMED IGNORED }
  enum BankNotificationAction { BLOCKED EXISTING CREATE_ACCOUNT SETTLE_ACCOUNT PURCHASE PAY_CARD TRANSFER }
  input BankNotificationMovementInput {
    kind: BankNotificationKind!, amountCents: String!, description: String!, date: String!, installments: Int
  }
  input PrepareBankNotificationInput {
    scopeId: ID!, eventId: ID!, captureDate: String!, accountId: ID!, incomeCategoryId: ID,
    expenseCategoryId: ID, cardId: ID, otherAccountId: ID, bankReference: String, bankReferenceIsGlobal: Boolean, statementDate: String,
    movement: BankNotificationMovementInput, messageForAnalysis: String
  }
  type BankNotificationSuggestion {
    id: ID!, eventId: ID!, status: BankNotificationStatus!, revision: String!, kind: BankNotificationKind!,
    amount: String!, date: String!, installments: Int, description: String!,
    destination: String, category: String, action: BankNotificationAction!, reason: String
  }
  extend type Query { myBankNotificationSuggestions(scopeId: ID!): [BankNotificationSuggestion!]! }
  extend type Mutation {
    prepareBankNotification(input: PrepareBankNotificationInput!): BankNotificationSuggestion
    confirmBankNotification(id: ID!, scopeId: ID!, revision: String!): BankNotificationSuggestion!
    ignoreBankNotification(id: ID!, scopeId: ID!): BankNotificationSuggestion!
  }
`;

export const bankNotificationsResolvers = {
  Query: {
    myBankNotificationSuggestions: (_: unknown, args: { scopeId: string }, context: GraphQLContext) =>
      listBankNotifications(context, args.scopeId)
  },
  Mutation: {
    prepareBankNotification: (_: unknown, args: { input: unknown }, context: GraphQLContext) =>
      prepareBankNotification(context, args.input),
    confirmBankNotification: (_: unknown, args: { id: string; scopeId: string; revision: string }, context: GraphQLContext) =>
      decideBankNotification(context, args, true),
    ignoreBankNotification: (_: unknown, args: { id: string; scopeId: string }, context: GraphQLContext) =>
      decideBankNotification(context, args, false)
  }
};

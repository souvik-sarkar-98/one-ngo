import type { BankReconciliationService } from '../../domain/accounts/bank-reconciliation-service.js';
import type { MoneyAccountService } from '../../domain/accounts/money-account-service.js';
import type { FiscalPeriodService } from '../../domain/ledger/fiscal-period-service.js';
import type { PaymentService } from '../../domain/payments/payment-service.js';
import type { ConfirmPaymentManually, HandlePaymentWebhook, RequestPayment } from './confirm-payment.js';

/** Money accounts, transfers, payments and payment gateway set-up. */
export interface PaymentsApi {
  moneyAccounts: Pick<MoneyAccountService, 'list' | 'open' | 'update' | 'transfer' | 'balances' | 'accountLedger' | 'ledgerAccounts' | 'trialBalance' | 'journal' | 'ledgerAccount'>;
  bankReconciliation: Pick<
    BankReconciliationService,
    'importStatement' | 'autoMatchAccount' | 'statement' | 'bookLines' | 'match' | 'ignore' | 'reopen' | 'book' | 'report' | 'signOff' | 'signOffs'
  >;
  /** Financial years: the list, and opening, closing and reopening them. */
  fiscalPeriods: Pick<FiscalPeriodService, 'list' | 'open' | 'close' | 'reopen'>;
  payments: Pick<PaymentService, 'get' | 'matchStatement' | 'gateways' | 'saveGatewayCredentials'>;
  requestPayment: RequestPayment;
  confirmPayment: ConfirmPaymentManually;
}

/** Provider webhooks: public, checked by the provider's signature over the raw body the webhook route keeps. */
export interface WebhooksApi {
  paymentWebhook: HandlePaymentWebhook;
}

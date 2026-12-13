import { PublishedPaymentTerms } from '../application/payments/payment-terms.js';
import { TransferEvidence } from '../application/files/transfer-evidence.js';
import { PgFileCatalog } from '../infrastructure/postgres/stores/file-catalog.js';
import { PgFileLinks } from '../infrastructure/postgres/stores/file-link-store.js';
import { BankReconciliationService } from '../domain/accounts/bank-reconciliation-service.js';
import { MoneyAccountService } from '../domain/accounts/money-account-service.js';
import { FiscalPeriodService } from '../domain/ledger/fiscal-period-service.js';
import { PaymentService } from '../domain/payments/payment-service.js';
import { paymentSecrets } from '../infrastructure/crypto/payment-secrets.js';
import { CashfreeProvider, RazorpayProvider } from '../infrastructure/payments/providers.js';
import { pgBankReconciliationStore } from '../infrastructure/postgres/stores/bank-reconciliation-store.js';
import { pgMoneyAccountStore } from '../infrastructure/postgres/stores/money-account-store.js';
import { pgPaymentStore } from '../infrastructure/postgres/stores/payment-store.js';
import type { Definitions } from './definitions.js';
import type { Base, Cryptography } from './infrastructure.js';
import type { Finance, Records } from './records.js';

/** Money accounts and online payments through the configured gateways. */
export function wirePayments(base: Base, { definitions }: Definitions, { secretKeys }: Cryptography, { records }: Records, { ledger }: Finance) {
  const { tm, owner, options } = base;
  // The file stores are stateless, so the transfer's evidence reads them here; the files composition builds the rest.
  const evidence = new TransferEvidence(new PgFileCatalog(), new PgFileLinks(), base.audit, (tx, ctx, recordId, fieldKey) =>
    records.fieldReadableIn(tx, ctx, recordId, fieldKey),
  );
  return {
    moneyAccounts: new MoneyAccountService(tm, pgMoneyAccountStore, ledger, evidence),
    fiscalPeriods: new FiscalPeriodService(tm, ledger),
    bankReconciliation: new BankReconciliationService(tm, pgBankReconciliationStore, pgMoneyAccountStore, ledger),
    payments: new PaymentService(tm, pgPaymentStore, owner.tenants, records, new PublishedPaymentTerms(definitions), paymentSecrets(secretKeys), options.paymentProviders ?? [new RazorpayProvider(), new CashfreeProvider()]),
  };
}
export type Payments = ReturnType<typeof wirePayments>;

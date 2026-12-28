import type { ActionRunResult, FieldOptionsAnswer, PendingApproval, QueryResult, Receipt, ReceiptPrint, RecordQueryBody, RecordView, SaveResult } from '../../models';

/** What the record screens need from the server. The only implementation that talks HTTP is in http-gateway.ts. */
export interface RecordsGateway {
  query(type: string, body: RecordQueryBody): Promise<QueryResult>;
  get(type: string, id: string): Promise<RecordView>;
  create(type: string, data: Record<string, unknown>): Promise<SaveResult>;
  update(type: string, id: string, data: Record<string, unknown>, expectedVersion: number): Promise<SaveResult>;
  transition(type: string, id: string, step: string, data: Record<string, unknown>, expectedVersion: number): Promise<SaveResult>;
  runAction(type: string, id: string, action: string, input: Record<string, unknown>, expectedVersion: number): Promise<ActionRunResult>;
  receipts(type: string, id: string): Promise<Receipt[]>;
  printReceipt(receiptId: string): Promise<ReceiptPrint>;
  createReceiptLink(receiptId: string): Promise<{ path: string }>;
  revokeReceiptLink(receiptId: string): Promise<void>;
  pendingApproval(type: string, id: string): Promise<PendingApproval | null>;
  decide(approvalId: string, decision: 'approve' | 'reject'): Promise<{ status: string; message?: string }>;
  /** An administrator's delete at the version they read; the record goes to the recycle bin. */
  remove(type: string, id: string, version: number): Promise<void>;
  /** The record's live public link, or null when it has none. */
  publicLink(type: string, id: string): Promise<string | null>;
  revokePublicLink(type: string, id: string): Promise<void>;
  /** The options of a choice field that looks them up, for the record as filled in so far; q is the search text of a searchable field. */
  fieldOptions(type: string, field: string, record: Record<string, unknown>, q?: string, recordId?: string): Promise<FieldOptionsAnswer>;
}

/** An error as the server reports it: a message, a code, and per-field issues. */
export interface GatewayError {
  message: string;
  code?: string;
  issues?: { path: string; message: string }[];
}

export function asGatewayError(e: unknown, fallback: string): GatewayError {
  if (e && typeof e === 'object' && 'message' in e && 'code' in e) {
    const x = e as { message: string; code: string; issues?: { path: string; message: string }[] };
    return { message: x.message, code: x.code, issues: x.issues ?? [] };
  }
  return { message: fallback, issues: [] };
}

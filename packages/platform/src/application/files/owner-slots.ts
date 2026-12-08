/** A named place on a login account or a money account that holds files, and what may go there. */
export interface SlotSpec {
  label: string;
  /** Kinds of file accepted (image, pdf, document, spreadsheet). Empty accepts any. */
  accept: readonly string[];
  maxSizeMb: number;
  /** Whether the slot holds several files at once. */
  multiple: boolean;
}

/** The owners that can hold files besides records. */
export type OwnerKind = 'member' | 'money_account';

/** Files a login account (a member of the organisation) can hold. */
export const MEMBER_FILE_SLOTS: Record<string, SlotSpec> = {
  photo: { label: 'Photo', accept: ['image'], maxSizeMb: 2, multiple: false },
  idProof: { label: 'ID proof', accept: ['image', 'pdf'], maxSizeMb: 5, multiple: true },
};

/** Files a money account can hold. */
export const MONEY_ACCOUNT_FILE_SLOTS: Record<string, SlotSpec> = {
  statement: { label: 'Statement', accept: ['pdf', 'spreadsheet'], maxSizeMb: 10, multiple: true },
  document: { label: 'Document', accept: ['image', 'pdf', 'document'], maxSizeMb: 5, multiple: true },
};

export function slotsOf(kind: OwnerKind): Record<string, SlotSpec> {
  return kind === 'member' ? MEMBER_FILE_SLOTS : MONEY_ACCOUNT_FILE_SLOTS;
}

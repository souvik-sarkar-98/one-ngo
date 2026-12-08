import type { FileKind } from '../definitions/types.js';

/** The largest signature image a signature field accepts. */
export const SIGNATURE_MAX_BYTES = 200 * 1024;

const MIME_KIND: Record<string, FileKind> = {
  'image/png': 'image',
  'image/jpeg': 'image',
  'image/gif': 'image',
  'image/webp': 'image',
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'document',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'document',
  'application/msword': 'document',
  'application/vnd.ms-powerpoint': 'document',
  'text/plain': 'document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'spreadsheet',
  'application/vnd.ms-excel': 'spreadsheet',
  'text/csv': 'spreadsheet',
};

export function kindOfMime(mime: string): FileKind | null {
  return MIME_KIND[mime] ?? null;
}

/**
 * Why a stored file cannot fill a slot that accepts certain kinds and sizes, or null when it fits. The
 * message completes "<label> ..." and is the same for record fields and for login and money account slots.
 */
export function fileFitProblem(
  file: { mime: string; size: number | string },
  slot: { accept?: readonly string[]; maxSizeMb?: number },
): string | null {
  const kind = kindOfMime(file.mime);
  if (slot.accept?.length && (!kind || !slot.accept.includes(kind))) return `accepts only ${slot.accept.join(', ')} files`;
  if (slot.maxSizeMb && Number(file.size) > slot.maxSizeMb * 1024 * 1024) return `accepts files of at most ${slot.maxSizeMb} MB`;
  return null;
}


import type { Tx } from '../../../domain/ports/transaction.js';
import type { BooksInput, BooksResult, MigrationCheck, MigrationColumn, ProfileStatus } from '../migration-service.js';
import type { SourceMapping } from '../mapping.js';

/** Stored in place of a check while the check job runs; an edit clears it, so the job's result is dropped. */
export interface CheckPending {
  pending: string;
}

export interface ProfileRow {
  id: string;
  name: string;
  status: ProfileStatus;
  books: BooksInput;
  books_applied_at: string | Date | null;
  books_result: BooksResult | null;
  /** The check, or while a check job runs, the job's marker (`pending`). */
  check_result: MigrationCheck | CheckPending | null;
  job_id: string | null;
  created_by: string;
  created_at: string | Date;
  updated_at: string | Date;
  /** When the source files and failed-row data were deleted; null before. */
  purged_at: string | Date | null;
}

export interface SourceRow {
  id: string;
  profile_id: string;
  file_id: string;
  file_name: string;
  columns: MigrationColumn[];
  row_count: number;
  position: number;
  mapping: SourceMapping | null;
  /** When the file was deleted; null while it is still stored. */
  purged_at: string | Date | null;
}

export interface NewSource {
  profileId: string;
  fileId: string;
  fileName: string;
  columns: MigrationColumn[];
  rowCount: number;
}

/** The record an old id became, with its version for the next update. */
export interface KeyedRecord {
  recordId: string;
  version: number;
}

export interface SourceCounts {
  created: number;
  updated: number;
  failed: number;
  /** Rows that saved but have something to know (people: roles skipped for a suspended person). */
  warned?: number;
}

/** A person a legacy user id was linked to. */
export interface LinkedPerson {
  userId: string;
  /** Lowercased. */
  email: string;
  /** The name the organisation holds for the person. */
  name: string;
}

/** A file uploaded to a profile, under a relative path, for a file column to name. */
export interface AttachmentInfo {
  id: string;
  path: string;
  fileId: string;
  size: number;
  mime: string;
  uploadedBy: string;
  /** Whether any record or other owner holds the file. */
  linked: boolean;
}

export interface AttachmentItem {
  id: string;
  path: string;
  size: number;
  mime: string;
  /** How many links hold the file: records and other owners. 0 while none does. */
  usedBy: number;
}

/** The organisation's data migrations, in the open transaction. */
export interface MigrationStore {
  addProfile(tx: Tx, p: { name: string; createdBy: string }): Promise<ProfileRow>;
  /** Newest first. */
  profiles(tx: Tx, limit: number): Promise<ProfileRow[]>;
  profile(tx: Tx, id: string): Promise<ProfileRow | undefined>;
  /** A profile's files, in load order. */
  sources(tx: Tx, profileId: string): Promise<SourceRow[]>;
  /** Adds the file last; undefined when the profile already has a file of that name. */
  addSource(tx: Tx, s: NewSource): Promise<SourceRow | undefined>;
  /** Puts a corrected CSV in a file's place: same id, position and mapping; undefined when the file is not there. */
  replaceSourceFile(tx: Tx, profileId: string, sourceId: string, s: Omit<NewSource, 'profileId'>): Promise<SourceRow | undefined>;
  /** Deletes one file row; the id of the stored file it held, or undefined when there is no such file. */
  removeSource(tx: Tx, profileId: string, sourceId: string): Promise<string | undefined>;
  saveMapping(tx: Tx, profileId: string, sourceId: string, mapping: SourceMapping): Promise<boolean>;
  /** Positions follow `sourceIds`, which lists every file of the profile. */
  setOrder(tx: Tx, profileId: string, sourceIds: string[]): Promise<void>;
  /** Gives the profile a new name. Changes nothing else: the check, files and books stay as they are. */
  rename(tx: Tx, profileId: string, name: string): Promise<void>;
  saveBooks(tx: Tx, profileId: string, books: BooksInput): Promise<void>;
  /** Back to draft with no check, unless the profile is running; false then. */
  reset(tx: Tx, profileId: string): Promise<boolean>;
  /** Marks the profile as being checked by a job: back to draft, and no check until the job saves one. */
  markChecking(tx: Tx, profileId: string, jobId: string): Promise<void>;
  /** Saves the check only while this job still holds the profile; false when an edit came first. */
  saveCheck(tx: Tx, profileId: string, check: MigrationCheck, jobId: string): Promise<boolean>;
  /** Drops this job's marker, if the profile still holds it (the check did not finish). */
  clearChecking(tx: Tx, profileId: string, jobId: string): Promise<void>;
  /** Marks a checked, or stopped (failed), profile running; false when it was neither. */
  claim(tx: Tx, profileId: string): Promise<boolean>;
  setJob(tx: Tx, profileId: string, jobId: string): Promise<void>;
  setStatus(tx: Tx, profileId: string, status: ProfileStatus): Promise<void>;
  /** Records what applying the books did; `applied` false keeps them unapplied (it failed). */
  saveBooksResult(tx: Tx, profileId: string, result: BooksResult, applied: boolean): Promise<void>;
  /** Locks the profile row for the rest of the transaction, so the books apply once. */
  lockProfile(tx: Tx, profileId: string): Promise<ProfileRow | undefined>;
  /** Lets this transaction run as long as a purge or the books take, past the serving login's statement limit. */
  allowLongWork(tx: Tx): Promise<void>;
  /** The live records the given old ids of a record type became. */
  keys(tx: Tx, typeKey: string, oldIds: string[]): Promise<Map<string, KeyedRecord>>;
  /** Remembers which record an old id became, replacing an earlier one. */
  putKey(tx: Tx, k: { typeKey: string; oldId: string; recordId: string; profileId: string }): Promise<void>;
  /** The people the given legacy user ids became in this organisation, with the email they have now. */
  personKeys(tx: Tx, oldIds: string[]): Promise<Map<string, LinkedPerson>>;
  /** Which of the lowercased emails belong to members of this organisation, whatever their status. Reads this organisation only. */
  memberEmails(tx: Tx, emails: string[]): Promise<Set<string>>;
  /** Remembers which person a legacy user id became; an id already linked is never re-linked. */
  putPersonKey(tx: Tx, k: { oldId: string; userId: string; profileId: string }): Promise<void>;
  /** Up to `limit` failed rows of one file after job item `after`, in order. */
  failedRows(tx: Tx, jobId: string, sourceId: string, after: number, limit: number): Promise<{ seq: number; message: string | null; data: { cells?: string[] } | null }[]>;
  /** The latest `limit` failed rows of a run, newest first, with the file each came from. */
  recentFailed(tx: Tx, jobId: string, limit: number): Promise<{ seq: number; message: string | null; sourceId: string | null }[]>;
  /** Records created and updated, and rows failed, per file. Rows an earlier run loaded and this run skipped count as loaded. */
  counts(tx: Tx, jobId: string): Promise<Map<string, SourceCounts>>;
  /** The items of an earlier run whose row loaded (done, or carried over as skipped), by seq, with the data they kept. */
  loadedItems(tx: Tx, jobId: string, seqs: number[]): Promise<Map<number, unknown>>;
  /** Replaces a file's column list (used to blank samples). */
  setColumns(tx: Tx, profileId: string, sourceId: string, columns: MigrationColumn[]): Promise<void>;
  /** Stores the given columns (samples emptied) and stamps the file purged, unless it already is. */
  markSourcePurged(tx: Tx, profileId: string, sourceId: string, columns: MigrationColumn[]): Promise<void>;
  /** Stamps the profile purged, unless it already is; true when this call did it. */
  markProfilePurged(tx: Tx, profileId: string): Promise<boolean>;
  /** Blanks the given cell positions of one file's failed rows in a job; the rows and reasons stay. */
  blankFailedCells(tx: Tx, jobId: string, sourceId: string, positions: number[]): Promise<void>;
  /**
   * Removes what the given jobs keep of the file's rows: the cells and the reason of every item, and the error lines
   * of the job's log (they repeat the reasons). Counts and the other log lines stay.
   */
  clearJobDetails(tx: Tx, jobIds: string[]): Promise<void>;
  /** Empties the problems and the warning samples of the profile's check, which quote the file; the counts stay. */
  clearCheckDetails(tx: Tx, profileId: string): Promise<void>;
  /** How many attachments the profile holds and their total size. */
  attachmentTotals(tx: Tx, profileId: string): Promise<{ count: number; bytes: number }>;
  /** Adds an attachment; false when the profile already has one at that path, ignoring case. */
  addAttachment(tx: Tx, a: { profileId: string; path: string; fileId: string; size: number; uploadedBy: string }): Promise<boolean>;
  /** Attachments whose path contains `q` (ignoring case), by path; `total` ignores the page. */
  attachmentPage(tx: Tx, profileId: string, page: { q: string; limit: number; offset: number }): Promise<{ items: AttachmentItem[]; total: number }>;
  /** The attachments at the given lowercased paths whose file is still stored, keyed by lowercased path. */
  attachmentsByPath(tx: Tx, profileId: string, lowerPaths: string[]): Promise<Map<string, AttachmentInfo>>;
  /** The files of every attachment of the profile. */
  attachmentFileIds(tx: Tx, profileId: string): Promise<string[]>;
  /** Every attachment of the profile with its file, by path. */
  attachmentList(tx: Tx, profileId: string): Promise<{ path: string; fileId: string }[]>;
  /** Deletes one attachment row; its file id, or undefined when there is none. */
  removeAttachment(tx: Tx, profileId: string, attachmentId: string): Promise<string | undefined>;
  /** Deletes every attachment row of the profile; the file ids they held. */
  clearAttachments(tx: Tx, profileId: string): Promise<string[]>;
}

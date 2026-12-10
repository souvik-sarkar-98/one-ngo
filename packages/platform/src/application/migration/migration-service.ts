import { conflict, notFound, PlatformError, validationFailed } from '@onengo/kernel/errors';
import type { LedgerService } from '../../domain/ledger/ledger-service.js';
import type { MemberDirectory } from '../../domain/identity/ports/identity-directory.js';
import type { RoleStore } from '../../domain/identity/ports/role-store.js';
import { can, demand, mayGrant } from '../../domain/permissions.js';
import type { AuditTrail } from '../../domain/ports/audit-trail.js';
import { ScriptFailure } from '../../domain/script-failure.js';
import type { TenantContext } from '../../domain/ports/tenant-context.js';
import type { TransactionManager, Tx } from '../../domain/ports/transaction.js';
import type { ReceiptService } from '../../domain/receipts/receipt-service.js';
import type { DefinitionReader } from '../../runtime/definitions/definition-service.js';
import type { FieldDef, RecordTypeDef } from '../../runtime/definitions/types.js';
import type { JobBatch, JobItemResult, JobReport, JobRun, JobRunner, JobView } from '../../runtime/records/ports/job-runner.js';
import { SHIPPED_LOCALES } from '../../runtime/definitions/messages.js';
import type { RecordService } from '../../runtime/records/record-service.js';
import type { FileService, UploadInput } from '../files/file-service.js';
import type { IdentityService } from '../identity/identity-service.js';
import type { CsvCodec } from '../records/ports/csv-codec.js';
import { cleanFileName } from '../shared/file-name.js';
import { csvTable, parseDate, problemsOf, readCell, type CellProblem, type CsvRow } from '../shared/import-cells.js';
import { applyBooks, hasBooks, readBooks, type BooksInput, type BooksResult } from './books.js';
import { checkOrder, columnsUsedBy, deriveOrder, isPeople, MAX_SOURCES, peopleOf, placeholders, readSourceMapping, renderTemplate, stateOf, targetsOf, transformValue, type MigrationTarget, type OrderedSource, type PeopleMapping, type RecordsMapping, type SourceMapping, type TypesByKey } from './mapping.js';
import { CANNOT_ADD, LINKED_ELSEWHERE, readPersonRow, shown, type ParsedPerson, type ParsedSupplement, type PersonEnv, type PersonProblem, type RoleRule } from './people.js';
import { problemsCsvText, warningLines, withoutHeldValue } from './problems-csv.js';
import { primaryStates, typeGuards } from './guards.js';
import type { ImportHistory } from '../../runtime/records/save/context.js';
import type { PlannedPosting } from '../../runtime/records/save/effects.js';
import type { AttachmentInfo, AttachmentItem, LinkedPerson, MigrationStore, ProfileRow, SourceCounts, SourceRow } from './ports/migration-store.js';
import { kindOfMime } from '../../runtime/records/file-kinds.js';

export type { BooksInput, BooksResult } from './books.js';
export type { FileMapping, MigrationRef, MigrationTarget, PersonMapping, PeopleMapping, PeopleSpec, RecordsMapping, SourceMapping, ValueTransform } from './mapping.js';
export type { DerivedMapping } from './mapping.js';

const MB = 1024 * 1024;
/** Attachments one profile holds, and the longest relative path of one. */
export const MIGRATION_MAX_ATTACHMENTS = 5000;
export const MIGRATION_MAX_PATH = 255;
export const MIGRATION_MAX_BYTES = 10 * MB;
export const MIGRATION_MAX_ROWS = 20_000;
/** Job items of one file are numbered from its place in the run times this, plus the row. */
const SEQ_PER_SOURCE = 1_000_000;
const PROBLEMS_SHOWN = 200;
/** The problems a check keeps for the problems CSV; the profile view carries only the first `PROBLEMS_SHOWN`. */
const PROBLEMS_STORED = 5000;
/**
 * A check runs a script for every row, so over thousands of rows one run is likely to meet a busy machine and pass its
 * wall-clock limit though the script is tiny. A row whose script ran out of time is tried again, up to this many times in all,
 * before it is called a problem; a script that really overruns fails every time and is still reported (named, with its limit).
 */
const SCRIPT_ATTEMPTS = 3;
const SAMPLES = 3;
const WARNING_SAMPLES = 5;
const ROLLUPS_PER_BATCH = 200;
const KEY_CHUNK = 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const MIGRATE = 'data:migrate';
export const MIGRATE_BOOKS = 'data:migrate:books';
export const MIGRATE_PEOPLE = 'data:migrate:people';
/** Sets a migrated record's status without a transition: it skips guards and approvals, so it has its own permission. Its posting rules still post. */
export const MIGRATE_STATE = 'data:migrate:state';
const MEMBERS_MANAGE = 'members:manage';
const PURGE_AFTER_DONE = 'The migration data can be deleted once the migration is marked Done.';
const RENAME_AFTER_DONE = 'A migration that is marked Done cannot be renamed.';
const CLONE_AFTER_DONE = 'Only a migration that is marked Done can be cloned.';
const CLONE_PURGED = 'Cannot clone this migration because its files have been deleted.';
const COPY_SUFFIX = ' (Copy)';
const DONE_READ_ONLY = 'This migration is done, so its files, mappings and order are read-only. Start a new migration to load more.';

/** Runs `attempt`, again when a script ran out of time (see SCRIPT_ATTEMPTS); any other failure, and the last attempt's, is thrown. */
export async function retryingScriptTimeouts<T>(attempt: () => Promise<T>): Promise<T> {
  for (let n = 1; ; n++) {
    try {
      return await attempt();
    } catch (e) {
      const timedOut = e instanceof ScriptFailure && e.code === 'script_limit' && e.message.includes('time limit');
      if (!timedOut || n >= SCRIPT_ATTEMPTS) throw e;
    }
  }
}

export type ProfileStatus = 'draft' | 'checked' | 'running' | 'done' | 'failed';

export interface MigrationColumn {
  name: string;
  samples: string[];
}

export interface MigrationProblem extends CellProblem {
  sourceId: string;
  fileName: string;
  /** The target the problem is about, when it is one target's. */
  target?: string;
  /** Default `error`: it blocks the row (or, for a guard, every row of the type). A `warning` never blocks. */
  severity?: 'error' | 'warning';
}

/** Something to know before running that does not block it, grouped by kind and file so the check stays small. */
export interface MigrationWarning {
  kind: string;
  sourceId: string | null;
  fileName: string | null;
  count: number;
  /** The file column the warning is about, when it is one column's (unresolved legacy user ids). */
  column?: string;
  /** The target the warning is about, when it is one target's (an optional target left out). */
  target?: string;
  /** At most five examples. */
  samples: string[];
}

export interface SourceCheck {
  sourceId: string;
  /** A file holding people and records is checked once for each; older checks have no kind. */
  kind?: 'records' | 'people';
  fileName: string;
  rows: number;
  ready: number;
  invalid: number;
  creates: number;
  updates: number;
}

/** What a run would do, file by file, with the first problems; nothing is saved. */
export interface MigrationCheck {
  rows: number;
  ready: number;
  invalid: number;
  creates: number;
  updates: number;
  sources: SourceCheck[];
  problems: MigrationProblem[];
  /** Up to `PROBLEMS_STORED` problems, for the problems CSV. Kept with the check but never sent in the profile view. Missing in older checks. */
  allProblems?: MigrationProblem[];
  /** Up to `PROBLEMS_STORED` warning lines, for the same CSV. Kept with the check but never sent in the profile view. Missing in older checks, which fall back to the warning samples. */
  allWarnings?: MigrationProblem[];
  /** Missing in checks stored before warnings existed; read as empty. */
  warnings: MigrationWarning[];
  checkedAt: string;
  /** The job that made this check, so its log can be read after it ends. Missing on checks stored before. */
  jobId?: string;
}

export interface SourceView {
  id: string;
  fileName: string;
  columns: MigrationColumn[];
  rowCount: number;
  position: number;
  /** What the file fills: records (also while it has no mapping) or people. */
  kind: 'records' | 'people';
  mapping: SourceMapping | null;
  /** When the file was deleted by a purge; null while it is stored. A purged file cannot be checked or run. */
  purgedAt: string | null;
  /** After a run: records created and updated, and rows that failed. */
  counts: SourceCounts | null;
}

export interface ProfileSummary {
  id: string;
  name: string;
  status: ProfileStatus;
  files: number;
  /** When the migration's files were deleted by a purge; null while they are stored. A purged migration cannot be cloned. */
  purgedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProfileView extends Omit<ProfileSummary, 'files'> {
  sources: SourceView[];
  books: BooksInput;
  booksAppliedAt: string | null;
  booksResult: BooksResult | null;
  check: MigrationCheck | null;
  /** The check job still running, while the check is being made; null otherwise. */
  checkJobId: string | null;
  jobId: string | null;
  /** When the source files and failed-row data were deleted; null before. */
  purgedAt: string | null;
  /** The files uploaded for file columns to name. */
  attachments: { count: number; bytes: number };
  /** While it runs: the latest rows that failed, newest first, with the reason. Empty otherwise. */
  recentFailures: { fileName: string; message: string }[];
}

/** How many failed rows the running view lists. */
const RECENT_FAILURES = 8;

interface RunState {
  order?: string[];
  index?: number;
  next?: number;
  progress?: number;
  parents?: string[];
}

/** A row whose required target cannot be written; the row's other records roll back with it. */
class RowFailure extends Error {
  constructor(readonly problems: CellProblem[]) {
    super('row failed');
  }
}

interface Prepared {
  /** The old id is blank: an optional target is left out, a required one fails the row. */
  blank: boolean;
  oldId: string;
  data: Record<string, unknown>;
  problems: CellProblem[];
  columnOf: Map<string, string>;
  /** Reference fields that point at a record the check expects an earlier row or file to create. */
  pending: Set<string>;
  /** What each pending reference or person field waits on, by field key. */
  waiting: Map<string, Waiting>;
  /** Person columns whose legacy user id nothing loaded stands for; the field is left blank (`onMissing: 'blank'`). */
  unresolved: { column: string; oldId: string }[];
  /** The attachments the row's file columns name, found. */
  attached: { fileId: string; size: number; linked: boolean; name: string; column: string; field: string }[];
  /** Names no attachment has, left out (`onMissing: 'skip'`). */
  skippedFiles: { column: string; name: string }[];
  /** The legacy dates and the status the row's record is saved with; empty when the target has none of them. */
  history: ImportHistory;
}

/** The attachments at the given lowercased paths. */
type FileLookup = (lowerPaths: string[]) => Promise<ReadonlyMap<string, AttachmentInfo>>;
const noFiles: FileLookup = async () => new Map();

/** The person a legacy user id became: their user id, `pending` when the check expects a people file to add them, or null. */
type PersonLookup = (oldId: string) => string | 'pending' | null;

/** A record by old id: its id, `pending` when the check expects it to be created first, or null. */
type OldIdLookup = (typeKey: string, oldId: string) => Promise<string | 'pending' | null>;

/** What a pending field waits on: an earlier target of the row, a record (`type:old id`) an earlier row creates, or a person a people file adds. */
type Waiting = { target: string } | { record: string } | { person: string };

const iso = (v: string | Date) => new Date(v).toISOString();
const reasonOf = (problems: CellProblem[]) => problems.map((p) => p.message).join('; ');

/**
 * Adds the value the file holds to a problem about one of its cells, so the message names what is wrong. Columns in
 * `hidden` are never repeated, and a value the message already shows is not repeated either.
 */
export function withValue(problem: CellProblem, cells: readonly string[], at: ReadonlyMap<string, number>, hidden: ReadonlySet<string>): CellProblem {
  if (!problem.column || hidden.has(problem.column)) return problem;
  const value = (cells[at.get(problem.column) ?? -1] ?? '').trim();
  if (!value || problem.message.includes(shown(value))) return problem;
  const sentence = /[.!?]$/.test(problem.message) ? problem.message : `${problem.message}.`;
  return { ...problem, message: `${sentence} The value in the file is ${shown(value)}.` };
}

/**
 * The file's columns whose values a problem message must not repeat: legacy ids, and the columns that fill personal or
 * sensitive fields. Messages are stored with the check and the job, so these stay out of them.
 */
function hiddenColumnsOf(mapping: SourceMapping, columns: readonly MigrationColumn[], types: TypesByKey): Set<string> {
  const names = new Set<string>(targetsOf(mapping).map((t) => t.oldId));
  for (const i of columnsFilling(mapping, columns, types, hidesSample)) names.add(columns[i]!.name);
  return names;
}

/** The rows a check goes through: a file holding people and records is checked once for each. */
const checkUnits = (mapped: readonly SourceRow[]) => mapped.reduce((n, s) => n + (peopleOf(s.mapping) ? s.row_count : 0) + (targetsOf(s.mapping).length ? s.row_count : 0), 0);

/**
 * Data migration: CSV files exported from another system, each mapped onto one or more record
 * types, checked without saving and run in order by a job. The old id of every record written is
 * kept, so a later file can point at it and a second run updates it. The opening journal and the
 * next receipt numbers are applied once, before the rows; a migrated row's posting rules post their
 * entries at the row's dates, and no receipt is issued.
 */
export class MigrationService {
  private readonly parsed = new Map<string, { header: string[]; rows: CsvRow[] }>();

  constructor(
    private readonly tm: TransactionManager,
    private readonly store: MigrationStore,
    private readonly defs: DefinitionReader,
    private readonly records: RecordService,
    private readonly files: FileService,
    private readonly jobs: JobRunner,
    private readonly csv: CsvCodec,
    private readonly ledger: Pick<LedgerService, 'post' | 'fiscalYearOf' | 'checkPlanned'>,
    private readonly receipts: Pick<ReceiptService, 'continueNumbering'>,
    private readonly audit: AuditTrail,
    private readonly identity: Pick<IdentityService, 'importMember' | 'forgetActors'>,
    private readonly members: Pick<MemberDirectory, 'accountByEmail'>,
    private readonly roleStore: Pick<RoleStore, 'roles'>,
    /** Creates a job inside the caller's transaction, so the job and the check's marker commit together. */
    private readonly jobsInTx: { insert(tx: Tx, ctx: TenantContext, kind: string, input: Record<string, unknown>, options: { total?: number }): Promise<JobView | null>; started(): void },
  ) {
    jobs.register<{ profileId: string }, Record<string, never>>('migration.check', {
      label: 'Migration check',
      // One check or run at a time per organisation: a check reads the files a run is writing.
      exclusive: true,
      // One batch: the rows are checked together, because the check's problems and counts span all of them.
      batchSize: 1,
      requires: () => MIGRATE,
      run: (job) => this.runCheck(job),
      notice: (job) => this.checkNotice(job),
    });
    jobs.register<{ profileId: string; retryOf?: string }, RunState>('migration', {
      label: 'Data migration',
      exclusive: true,
      batchSize: 100,
      requires: () => MIGRATE,
      run: (job) => this.runBatch(job),
      notice: (job) => this.notice(job),
    });
  }

  // ------------------------------------------------------------- profiles

  async create(ctx: TenantContext, input: { name?: unknown }): Promise<ProfileView> {
    demand(ctx.actor, MIGRATE);
    const name = typeof input?.name === 'string' ? input.name.trim() : '';
    if (!name || name.length > 120) throw validationFailed('Name the migration (at most 120 characters).', [{ path: '/name', message: 'is required' }]);
    const row = await this.tm.withTenant(ctx.tenantId, async (tx) => {
      const p = await this.store.addProfile(tx, { name, createdBy: ctx.actor.id });
      await this.audit.audit(tx, { actorId: ctx.actor.id, action: 'migration.created', entity: 'migration', entityId: p.id, after: { name } });
      return p;
    });
    return this.view(ctx, row);
  }

  /**
   * Starts a new draft migration from a done one, to load the same files again. The copy has the original's
   * files, mappings, file order and attachments, but no check, books, warnings, problems or run history. Each
   * file and attachment is written again under its own id, so purging, replacing or removing a file of one
   * migration never touches the other. The original is not changed beyond an audit entry.
   *
   * Refused (409) unless the original is done, and while its files are purged: the copy would be a shell that
   * cannot be checked or run. Refused (403) unless the caller may import each record type the files map to and,
   * for a people file, may add people. The copy is named `<name> (Copy)` unless `input.name` names it.
   */
  async clone(ctx: TenantContext, id: string, input: { name?: unknown } = {}): Promise<ProfileView> {
    const original = await this.load(ctx, id);
    if (original.status !== 'done') throw conflict(CLONE_AFTER_DONE);
    const name = this.cloneName(original.name, input?.name);

    const gone = () => conflict(CLONE_PURGED);
    const read = (tx: Tx) => Promise.all([this.store.sources(tx, original.id), this.store.attachmentList(tx, original.id)]);
    if (original.purged_at) throw gone();
    const [sources, attachments] = await this.tm.withTenant(ctx.tenantId, read, { readOnly: true });
    // The copy keeps the mappings, so its owner must be allowed what mapping, checking and running them need.
    // The check and the run demand the same again, since permissions can change before they happen.
    for (const s of sources) {
      if (peopleOf(s.mapping)) demandPeople(ctx);
      for (const t of targetsOf(s.mapping)) demandTarget(ctx, t);
    }
    if (sources.some((s) => s.purged_at)) throw gone();

    // The bytes are copied first, outside the transaction; a copy that does not get linked is deleted again.
    const copied: string[] = [];
    const copy = async (fileId: string): Promise<{ id: string; size: number }> => {
      try {
        const file = await this.files.copy(ctx, fileId);
        copied.push(file.id);
        return file;
      } catch (e) {
        // A stored file that is no longer there (or whose bytes are) is as good as purged.
        // The file row (a PlatformError) or the store (an InfrastructureError, or the disk) says it is not there.
        const code = (e as { code?: unknown } | null)?.code;
        if (code === 'not_found' || code === 'ENOENT') throw gone();
        throw e;
      }
    };
    try {
      const sourceFiles = new Map<string, string>();
      for (const s of sources) sourceFiles.set(s.id, (await copy(s.file_id)).id);
      const attachmentFiles: { path: string; fileId: string; size: number }[] = [];
      for (const a of attachments) {
        const file = await copy(a.fileId);
        attachmentFiles.push({ path: a.path, fileId: file.id, size: file.size });
      }

      const created = await this.tm.withTenant(ctx.tenantId, async (tx) => {
        // The original may have been purged while its files were copied; the lock makes this check final.
        const locked = await this.store.lockProfile(tx, original.id);
        if (!locked) throw notFound('Migration not found.');
        if (locked.status !== 'done') throw conflict(CLONE_AFTER_DONE);
        if (locked.purged_at) throw gone();
        const [now, nowAttachments] = await read(tx);
        if (now.some((s) => s.purged_at) || now.length !== sources.length || now.some((s, i) => s.id !== sources[i]!.id)) throw gone();
        if (nowAttachments.length !== attachments.length) throw gone();

        const profile = await this.store.addProfile(tx, { name, createdBy: ctx.actor.id });
        // `sources` is in load order and the store appends, so the copy keeps the order.
        for (const s of sources) {
          const added = await this.store.addSource(tx, { profileId: profile.id, fileId: sourceFiles.get(s.id)!, fileName: s.file_name, columns: s.columns, rowCount: s.row_count });
          if (!added) throw duplicateFile(s.file_name);
          if (s.mapping) await this.store.saveMapping(tx, profile.id, added.id, s.mapping);
        }
        for (const a of attachmentFiles) {
          if (!(await this.store.addAttachment(tx, { profileId: profile.id, path: a.path, fileId: a.fileId, size: a.size, uploadedBy: ctx.actor.id }))) throw duplicatePath(a.path);
        }
        await this.audit.audit(tx, {
          actorId: ctx.actor.id,
          action: 'migration.cloned',
          entity: 'migration',
          entityId: profile.id,
          after: { name, from: original.id, files: sources.length, attachments: attachmentFiles.length },
        });
        return profile;
      });
      return await this.view(ctx, created);
    } catch (e) {
      await this.discard(ctx.tenantId, copied);
      throw e;
    }
  }

  /**
   * Gives a migration a new name. The name is a label only: the files, mappings, check, books and run stay as they
   * are, so this is allowed in any state but running and done. A done migration keeps its name with its record.
   */
  async rename(ctx: TenantContext, id: string, input: { name?: unknown } = {}): Promise<ProfileView> {
    const name = typeof input?.name === 'string' ? input.name.trim() : '';
    if (!name || name.length > 120) throw validationFailed('Name the migration (at most 120 characters).', [{ path: '/name', message: 'is required' }]);
    const profile = await this.load(ctx, id);
    if (profile.status === 'running') throw conflict('This migration is running. Wait for it to finish or cancel it.');
    if (profile.status === 'done') throw conflict(RENAME_AFTER_DONE);
    await this.tm.withTenant(ctx.tenantId, async (tx) => {
      const locked = await this.store.lockProfile(tx, profile.id);
      if (!locked) throw notFound('Migration not found.');
      if (locked.status === 'running') throw conflict('This migration is running. Wait for it to finish or cancel it.');
      if (locked.status === 'done') throw conflict(RENAME_AFTER_DONE);
      await this.store.rename(tx, profile.id, name);
      await this.audit.audit(tx, { actorId: ctx.actor.id, action: 'migration.renamed', entity: 'migration', entityId: profile.id, after: { from: locked.name, name } });
    });
    return this.get(ctx, profile.id);
  }

  private cloneName(original: string, asked: unknown): string {
    if (asked === undefined || asked === null || asked === '') return `${original.slice(0, 120 - COPY_SUFFIX.length)}${COPY_SUFFIX}`;
    const name = typeof asked === 'string' ? asked.trim() : '';
    if (!name || name.length > 120) throw validationFailed('Name the migration (at most 120 characters).', [{ path: '/name', message: 'is required' }]);
    return name;
  }

  async list(ctx: TenantContext): Promise<{ items: ProfileSummary[] }> {
    demand(ctx.actor, MIGRATE);
    return this.tm.withTenant(
      ctx.tenantId,
      async (tx) => {
        const rows = await this.store.profiles(tx, 100);
        const items: ProfileSummary[] = [];
        for (const r of rows) {
          const sources = await this.store.sources(tx, r.id);
          items.push({ id: r.id, name: r.name, status: r.status, files: sources.length, purgedAt: r.purged_at ? iso(r.purged_at) : null, createdAt: iso(r.created_at), updatedAt: iso(r.updated_at) });
        }
        return { items };
      },
      { readOnly: true },
    );
  }

  async get(ctx: TenantContext, id: string): Promise<ProfileView> {
    let row = await this.load(ctx, id);
    if (row.status === 'running' && row.job_id) {
      const job = await this.jobs.get(ctx, row.job_id).catch(() => null);
      if (job && (job.status === 'failed' || job.status === 'cancelled')) {
        await this.tm.withTenant(ctx.tenantId, (tx) => this.store.setStatus(tx, row.id, 'failed'));
        row = await this.load(ctx, id);
      }
    }
    // A check whose job failed or was cancelled before it saved a result: drop its marker, so the profile can be checked again.
    const checking = pendingOf(row);
    if (checking) {
      const job = await this.jobs.get(ctx, checking).catch(() => null);
      if (job && (job.status === 'failed' || job.status === 'cancelled')) {
        await this.tm.withTenant(ctx.tenantId, (tx) => this.store.clearChecking(tx, row.id, checking));
        row = await this.load(ctx, id);
      }
    }
    return this.view(ctx, row);
  }

  // ---------------------------------------------------------------- files

  /** Adds a CSV of any columns; it loads only once it has a mapping. */
  async addSource(ctx: TenantContext, id: string, body: UploadInput['body'], name: string): Promise<ProfileView> {
    const profile = await this.editable(ctx, id);
    const fileName = cleanFileName(name);
    if (!/\.csv$/i.test(fileName)) throw validationFailed('Choose a CSV file (.csv). Export each table of the old system as CSV.');
    const existing = await this.tm.withTenant(ctx.tenantId, (tx) => this.store.sources(tx, profile.id));
    if (existing.length >= MAX_SOURCES) throw validationFailed(`A migration can hold at most ${MAX_SOURCES} files.`);
    if (existing.some((s) => sameFileName(s.file_name, fileName))) throw duplicateFile(fileName);
    const file = await this.files.upload(ctx, { body, name: fileName, maxBytes: MIGRATION_MAX_BYTES });
    if (file.mime !== 'text/csv') throw validationFailed('Choose a CSV file (.csv). Export each table of the old system as CSV.');
    const { columns, rowCount } = await this.csvColumns(ctx, file.id);
    await this.tm.withTenant(ctx.tenantId, async (tx) => {
      const added = await this.store.addSource(tx, { profileId: profile.id, fileId: file.id, fileName, columns, rowCount });
      if (!added) throw duplicateFile(fileName);
      await this.store.reset(tx, profile.id);
    });
    return this.get(ctx, profile.id);
  }

  /**
   * Puts a corrected CSV in place of a file. The file keeps its place and its mapping, so the new file must still
   * have every column the mapping uses; a refusal names them and changes nothing. The check, the samples of sensitive
   * columns and the failed-row cells then follow the new file, as after any mapping change.
   */
  async replaceSource(ctx: TenantContext, id: string, sourceId: string, body: UploadInput['body'], name: string): Promise<ProfileView> {
    const profile = await this.editable(ctx, id);
    const fileName = cleanFileName(name);
    if (!/\.csv$/i.test(fileName)) throw validationFailed('Choose a CSV file (.csv). Export each table of the old system as CSV.');
    const types = await this.types(ctx);
    const file = await this.files.upload(ctx, { body, name: fileName, maxBytes: MIGRATION_MAX_BYTES });
    let replacedFileId: string;
    try {
      if (file.mime !== 'text/csv') throw validationFailed('Choose a CSV file (.csv). Export each table of the old system as CSV.');
      const { columns, rowCount } = await this.csvColumns(ctx, file.id);
      replacedFileId = await this.tm.withTenant(ctx.tenantId, async (tx) => {
        const locked = await this.store.lockProfile(tx, profile.id);
        if (!locked) throw notFound('Migration not found.');
        if (locked.status === 'running') throw conflict('This migration is running. Wait for it to finish or cancel it.');
        if (locked.status === 'done') throw conflict(DONE_READ_ONLY);
        const sources = await this.store.sources(tx, profile.id);
        const source = sources.find((s) => s.id === sourceId);
        if (!source) throw notFound('File not found.');
        if (sources.some((s) => s.id !== source.id && sameFileName(s.file_name, fileName))) throw duplicateFile(fileName);
        if (source.mapping) {
          const names = new Set(columns.map((c) => c.name));
          const missing = columnsUsedBy(source.mapping).filter((c) => !names.has(c));
          if (missing.length) {
            const which = missing.map((c) => `'${c}'`).join(', ');
            throw validationFailed(`The new file has no ${which}, which this file's mapping uses. Keep ${missing.length === 1 ? 'that column' : 'those columns'}, or remove this file and map the new one.`, missing.map((c) => ({ path: '/columns', message: `the file has no column '${c}'` })));
          }
        }
        const hidden = new Set(source.mapping ? columnsFilling(source.mapping, columns, types, hidesSample) : []);
        const kept = columns.map((c, i) => (hidden.has(i) ? { ...c, samples: [] } : c));
        if (!(await this.store.replaceSourceFile(tx, profile.id, source.id, { fileId: file.id, fileName, columns: kept, rowCount }))) throw notFound('File not found.');
        // The failed cells of an earlier run are the old file's, so the sensitive ones are blanked at the old file's positions.
        if (locked.job_id && source.mapping) await this.store.blankFailedCells(tx, locked.job_id, source.id, columnsFilling(source.mapping, source.columns, types, hidesCell));
        await this.store.reset(tx, profile.id);
        return source.file_id;
      });
    } catch (e) {
      await this.files.discardUnlinked(ctx.tenantId, [file.id]);
      throw e;
    }
    await this.files.discardUnlinked(ctx.tenantId, [replacedFileId]);
    return this.get(ctx, profile.id);
  }

  /** Removes one file and its stored bytes at once: nothing is kept for the clean-up to find later. */
  async removeSource(ctx: TenantContext, id: string, sourceId: string): Promise<ProfileView> {
    const profile = await this.editable(ctx, id);
    const fileId = await this.tm.withTenant(ctx.tenantId, async (tx) => {
      const gone = UUID.test(sourceId) ? await this.store.removeSource(tx, profile.id, sourceId) : undefined;
      if (!gone) throw notFound('File not found.');
      await this.store.reset(tx, profile.id);
      return gone;
    });
    await this.discard(ctx.tenantId, [fileId]);
    return this.get(ctx, profile.id);
  }

  // ---------------------------------------------------------- attachments

  /**
   * Uploads one file for a file column to name, under a relative path (`photos/a.jpg`). It goes through
   * `FileService.upload`, so quota, content sniffing and the size limit apply, and the person uploading is
   * the only one who can link it. Answers the profile's totals. Adding one returns the profile to draft.
   */
  async addAttachment(ctx: TenantContext, id: string, body: UploadInput['body'], rawPath: string): Promise<{ count: number; bytes: number }> {
    const profile = await this.editable(ctx, id);
    const path = attachmentPath(rawPath);
    const lower = path.toLowerCase();
    await this.tm.withTenant(
      ctx.tenantId,
      async (tx) => {
        if ((await this.store.attachmentTotals(tx, profile.id)).count >= MIGRATION_MAX_ATTACHMENTS) throw tooMany();
        if ((await this.store.attachmentsByPath(tx, profile.id, [lower])).size) throw duplicatePath(path);
      },
      { readOnly: true },
    );
    const file = await this.files.upload(ctx, { body, name: path.slice(path.lastIndexOf('/') + 1) });
    try {
      return await this.tm.withTenant(ctx.tenantId, async (tx) => {
        const locked = await this.store.lockProfile(tx, profile.id);
        if (!locked) throw notFound('Migration not found.');
        if (locked.status === 'running') throw conflict('This migration is running. Wait for it to finish or cancel it.');
        if ((await this.store.attachmentTotals(tx, profile.id)).count >= MIGRATION_MAX_ATTACHMENTS) throw tooMany();
        if (!(await this.store.addAttachment(tx, { profileId: profile.id, path, fileId: file.id, size: file.size, uploadedBy: ctx.actor.id }))) throw duplicatePath(path);
        await this.store.reset(tx, profile.id);
        return this.store.attachmentTotals(tx, profile.id);
      });
    } catch (e) {
      await this.files.discardUnlinked(ctx.tenantId, [file.id]);
      throw e;
    }
  }

  /** The profile's attachments by path, filtered by `q` (a part of the path, any case). */
  async attachments(ctx: TenantContext, id: string, query: { q?: unknown; limit?: unknown; offset?: unknown } = {}): Promise<{ items: AttachmentItem[]; total: number }> {
    const profile = await this.load(ctx, id);
    const q = typeof query.q === 'string' ? query.q.trim().slice(0, 255) : '';
    const limit = Math.min(Math.max(Math.trunc(Number(query.limit ?? 50)) || 50, 1), 200);
    const offset = Math.max(Math.trunc(Number(query.offset ?? 0)) || 0, 0);
    return this.tm.withTenant(ctx.tenantId, (tx) => this.store.attachmentPage(tx, profile.id, { q, limit, offset }), { readOnly: true });
  }

  /** Removes one attachment and its stored file (a file already linked to a record stays with the record). */
  async removeAttachment(ctx: TenantContext, id: string, attachmentId: string): Promise<void> {
    const profile = await this.editable(ctx, id);
    const fileId = await this.tm.withTenant(ctx.tenantId, async (tx) => {
      const gone = UUID.test(attachmentId) ? await this.store.removeAttachment(tx, profile.id, attachmentId) : undefined;
      if (!gone) throw notFound('Attachment not found.');
      await this.store.reset(tx, profile.id);
      return gone;
    });
    await this.files.discardUnlinked(ctx.tenantId, [fileId]);
  }

  /** Removes every attachment of the profile. */
  async clearAttachments(ctx: TenantContext, id: string): Promise<void> {
    const profile = await this.editable(ctx, id);
    const fileIds = await this.tm.withTenant(ctx.tenantId, async (tx) => {
      const ids = await this.store.clearAttachments(tx, profile.id);
      if (ids.length) await this.store.reset(tx, profile.id);
      return ids;
    });
    await this.discard(ctx.tenantId, fileIds);
  }

  private async discard(tenantId: string, fileIds: string[]): Promise<void> {
    for (let i = 0; i < fileIds.length; i += KEY_CHUNK) await this.files.discardUnlinked(tenantId, fileIds.slice(i, i + KEY_CHUNK));
  }

  /**
   * Saves which record types a file fills and from which columns, or (`{ kind: 'people', people }`)
   * that its rows are people of the organisation (that needs `data:migrate:people` and
   * `members:manage`). When the file now looks up records another file writes later, the files are
   * reordered so it waits for that file.
   */
  async setMapping(ctx: TenantContext, id: string, sourceId: string, input: unknown): Promise<ProfileView> {
    const profile = await this.editable(ctx, id);
    const types = await this.types(ctx);
    const stateKeys = await primaryStates(this.defs, ctx.tenantId, types.keys());
    await this.tm.withTenant(ctx.tenantId, async (tx) => {
      const sources = await this.store.sources(tx, profile.id);
      const source = sources.find((s) => s.id === sourceId);
      if (!source) throw notFound('File not found.');
      const mapping = readSourceMapping(input, source.columns.map((c) => c.name), types, (await this.roleStore.roles(tx)).map((r) => r.key), stateKeys);
      if (peopleOf(mapping)) demandPeople(ctx);
      for (const t of targetsOf(mapping)) demandTarget(ctx, t);
      const next = sources.map((s) => (s.id === source.id ? { ...s, mapping } : s));
      const ordered = deriveOrder(next.map(ordering), types);
      if (ordered.some((s, i) => s.id !== next[i]!.id)) await this.store.setOrder(tx, profile.id, ordered.map((s) => s.id));
      await this.store.saveMapping(tx, profile.id, source.id, mapping);
      // Redaction: samples of columns that fill sensitive or personal fields are blanked for good
      // (re-mapping later does not bring them back), and so are the failed-row cells of sensitive ones.
      const hiddenSamples = new Set(columnsFilling(mapping, source.columns, types, hidesSample));
      if (hiddenSamples.size) {
        await this.store.setColumns(tx, profile.id, source.id, source.columns.map((c, i) => (hiddenSamples.has(i) ? { ...c, samples: [] } : c)));
      }
      if (profile.job_id) await this.store.blankFailedCells(tx, profile.job_id, source.id, columnsFilling(mapping, source.columns, types, hidesCell));
      await this.store.reset(tx, profile.id);
    });
    return this.get(ctx, profile.id);
  }

  /** Puts every file of the profile in the given order; a file may not load before one it looks up. */
  async setOrder(ctx: TenantContext, id: string, input: { sourceIds?: unknown }): Promise<ProfileView> {
    const profile = await this.editable(ctx, id);
    const ids = Array.isArray(input?.sourceIds) ? input.sourceIds : null;
    const types = await this.types(ctx);
    await this.tm.withTenant(ctx.tenantId, async (tx) => {
      const sources = await this.store.sources(tx, profile.id);
      const byId = new Map(sources.map((s) => [s.id, s]));
      if (!ids || ids.length !== sources.length || new Set(ids).size !== ids.length || ids.some((x) => typeof x !== 'string' || !byId.has(x))) {
        throw validationFailed('List every file of this migration once.', [{ path: '/sourceIds', message: 'must list every file once' }]);
      }
      checkOrder((ids as string[]).map((x) => ordering(byId.get(x)!)), types);
      await this.store.setOrder(tx, profile.id, ids as string[]);
      await this.store.reset(tx, profile.id);
    });
    return this.get(ctx, profile.id);
  }

  // ---------------------------------------------------------------- books

  async setBooks(ctx: TenantContext, id: string, input: unknown): Promise<ProfileView> {
    const profile = await this.notRunning(ctx, id);
    demand(ctx.actor, MIGRATE_BOOKS);
    if (profile.books_applied_at) throw conflict('The books of this migration have already been applied.');
    // A done migration changes its books only to fix a failed apply, which then applies them (see applyBooks).
    if (profile.status === 'done' && !profile.books_result?.error) throw conflict(DONE_READ_ONLY);
    const books = readBooks(input);
    await this.tm.withTenant(ctx.tenantId, async (tx) => {
      // The opening balances are the balances at the start of a financial year: the migrated entries post from there.
      if (books.cutoverDate) {
        const year = await this.ledger.fiscalYearOf(tx, books.cutoverDate);
        if (year.startsOn !== books.cutoverDate) {
          throw validationFailed(`The cutover date must be the first day of the financial year, ${year.startsOn}.`, [{ path: '/cutoverDate', message: `Use ${year.startsOn}` }]);
        }
      }
      await this.store.saveBooks(tx, profile.id, books);
      // The check's balances count these opening balances, so a check made before them is out of date (as after a mapping edit).
      if (profile.status !== 'done') await this.store.reset(tx, profile.id);
    });
    return this.get(ctx, profile.id);
  }

  /** Applies the books of a finished run; after a failure, once the cause is fixed. */
  async applyBooks(ctx: TenantContext, id: string): Promise<ProfileView> {
    const profile = await this.load(ctx, id);
    demand(ctx.actor, MIGRATE_BOOKS);
    if (profile.status !== 'done') throw conflict('The books apply with the run, before its rows. Run the migration first.');
    if (profile.books_applied_at) throw conflict('The books of this migration have already been applied.');
    if (!hasBooks(profile.books)) throw validationFailed('This migration has no opening balances or receipt numbers to apply.');
    const outcome = await this.putBooks(ctx, profile.id);
    if ('error' in outcome) throw outcome.error;
    return this.get(ctx, profile.id);
  }

  /** Posts the books in one transaction and records the outcome either way. */
  private async putBooks(ctx: TenantContext, id: string): Promise<{ result: BooksResult } | { error: PlatformError }> {
    try {
      const result = await this.tm.withTenant(ctx.tenantId, async (tx) => {
        await this.store.allowLongWork(tx);
        const locked = await this.store.lockProfile(tx, id);
        if (!locked) throw notFound('Migration not found.');
        if (locked.books_applied_at) throw conflict('The books of this migration have already been applied.');
        const out = await applyBooks(tx, ctx.actor, locked.books, this.ledger, this.receipts);
        await this.store.saveBooksResult(tx, id, out, true);
        await this.audit.audit(tx, { actorId: ctx.actor.id, action: 'migration.books_applied', entity: 'migration', entityId: id, after: { books: locked.books, result: out } });
        return out;
      });
      return { result };
    } catch (e) {
      if (!(e instanceof PlatformError)) throw e;
      if (e.code !== 'conflict') await this.tm.withTenant(ctx.tenantId, (tx) => this.store.saveBooksResult(tx, id, { error: e.message }, false));
      return { error: e };
    }
  }

  // ----------------------------------------------------------- check, run

  /**
   * Starts the check: every row of every mapped file through the record engine's checks, in a background job,
   * without saving. The job saves the result when it ends; an edit before then drops it (see `saveCheck`).
   */
  async check(ctx: TenantContext, id: string): Promise<ProfileView> {
    const profile = await this.editable(ctx, id);
    const types = await this.types(ctx);
    const sources = await this.tm.withTenant(ctx.tenantId, (tx) => this.store.sources(tx, profile.id));
    assertReadable(sources);
    const mapped = sources.filter((s) => s.mapping);
    if (!mapped.length) throw validationFailed('Match at least one file to a record type first.');
    checkOrder(sources.map(ordering), types);
    for (const s of mapped) {
      if (peopleOf(s.mapping)) demandPeople(ctx);
      for (const t of targetsOf(s.mapping)) demandTarget(ctx, t);
    }
    const total = mapped.reduce((n, s) => n + s.row_count, 0);
    await this.tm.withTenant(ctx.tenantId, async (tx) => {
      const locked = await this.store.lockProfile(tx, profile.id);
      if (!locked) throw notFound('Migration not found.');
      if (locked.status === 'running') throw conflict('This migration is running. Wait for it to finish or cancel it.');
      if (pendingOf(locked)) throw conflict('This migration is already being checked.');
      const started = await this.jobsInTx.insert(tx, ctx, 'migration.check', { profileId: profile.id }, { total });
      if (!started) throw conflict('This migration is already being checked.');
      await this.store.markChecking(tx, profile.id, started.id);
    });
    this.jobsInTx.started();
    return this.get(ctx, profile.id);
  }

  /** The check job: checks the rows of the profile as it stands when the job starts, and saves the result if nothing changed since. */
  private async runCheck({ ctx, jobId, input, report }: JobRun<{ profileId: string }, Record<string, never>>): Promise<JobBatch<Record<string, never>>> {
    const profile = await this.load(ctx, input.profileId);
    if (pendingOf(profile) !== jobId) throw conflict('This migration changed before it was checked. Check it again.');
    let total = 0;
    try {
      const sources = await this.tm.withTenant(ctx.tenantId, (tx) => this.store.sources(tx, profile.id));
      total = checkUnits(sources.filter((s) => s.mapping));
      const result = await this.buildCheck(ctx, profile, sources, report);
      report({ progress: total, activity: 'Saving the check result' });
      const saved = await this.tm.withTenant(ctx.tenantId, (tx) => this.store.saveCheck(tx, profile.id, { ...result, jobId }, jobId));
      if (!saved) throw conflict('This migration changed while it was being checked. Check it again.');
      report({ activity: 'Check finished', log: `Check finished: ${result.rows} rows, ${result.ready} ready, ${result.invalid} with problems.` });
    } catch (e) {
      await this.tm.withTenant(ctx.tenantId, (tx) => this.store.clearChecking(tx, profile.id, jobId));
      throw e;
    }
    return { state: {}, progress: total, total, done: true, result: { profileId: profile.id } };
  }

  private checkNotice(job: JobView) {
    const profileId = (job.result as { profileId?: string } | null)?.profileId;
    if (job.status !== 'done' || !profileId) {
      return { subject: job.status === 'cancelled' ? 'Migration check cancelled' : 'Migration check failed', body: job.error ? `The migration check stopped: ${job.error}` : 'The migration check stopped.' };
    }
    return { subject: 'Migration check finished', body: 'The migration check is ready. Review its problems and warnings before you run the migration.', link: `/admin/migration/${profileId}/check` };
  }

  /** Every row of every mapped file through the record engine's checks, in load order, without saving. Runs in the check job. */
  private async buildCheck(ctx: TenantContext, profile: ProfileRow, sources: readonly SourceRow[], report: (update: JobReport) => void = () => {}): Promise<MigrationCheck> {
    const types = await this.types(ctx);
    const mapped = sources.filter((s) => s.mapping);
    // Rows gone through so far, across files, for the check's progress bar.
    const total = checkUnits(mapped);
    let seen = 0;
    report({ progress: 0, total, activity: 'Preparing the check', log: `Check started: ${mapped.length} ${mapped.length === 1 ? 'file' : 'files'}, ${total} rows.` });
    const result: MigrationCheck = { rows: 0, ready: 0, invalid: 0, creates: 0, updates: 0, sources: [], problems: [], warnings: [], checkedAt: new Date().toISOString() };
    const guards = await typeGuards(this.defs, ctx.tenantId, types, mapped.flatMap((s) => targetsOf(s.mapping).map((t) => t.type)));
    const peopleEnv = mapped.some((s) => peopleOf(s.mapping)) ? await this.personEnv(ctx) : null;
    // The money each ledger account moves by, in paise, as the rows checked so far would post it: the run posts the opening
    // balances first, so they count from the start unless they were applied already (then the ledger holds them).
    let pending = new Map<string, number>();
    if (profile.books.lines?.length && !profile.books_applied_at) {
      const books = profile.books;
      report({ activity: 'Checking the opening balances', log: 'Checking the opening balances.' });
      const why = await this.tm.withTenant(ctx.tenantId, (tx) =>
        this.ledger.checkPlanned(tx, [{ date: books.cutoverDate!, overdraftReason: 'Opening balances (data migration)', lines: books.lines! }], pending),
      );
      if (why) {
        addProblem(result, { row: 0, message: `The books cannot be applied: ${why}`, sourceId: '', fileName: 'Books', severity: 'error' });
        report({ log: { message: `The opening balances cannot be applied: ${why}`, level: 'error' } });
      }
    }
    const planned = new Map<string, Set<string>>();
    // The data each record an earlier ready row of this check creates or updates will hold, as its save would leave it: a later row for it is checked as an update of that.
    const plannedData = new Map<string, Record<string, unknown>>();
    // A stand-in id for each record or person not created yet, so a planned record can hold it and two rows naming the same one match.
    const standIns = new Map<string, string>();
    const standIn = (token: string) => {
      let id = standIns.get(token);
      if (!id) standIns.set(token, (id = `00000000-0000-4000-8000-${(standIns.size + 1).toString(16).padStart(12, '0')}`));
      return id;
    };
    // Unique values of the planned records (`type:field:value`) to the record holding them, and each record's own.
    const uniqueHolders = new Map<string, string>();
    const uniqueHeld = new Map<string, string[]>();
    const plan = (typeKey: string, oldId: string) => {
      const set = planned.get(typeKey) ?? new Set<string>();
      planned.set(typeKey, set);
      set.add(oldId);
    };
    // Legacy user ids an earlier people file of this profile would add, as found as those already linked.
    const plannedPeople = new Set<string>();
    // Records are checked as a run saves them: a suspended member may fill a person field.
    const checkCtx: TenantContext = { ...ctx, migrating: true };
    const refs = new Map<string, Promise<string>>();
    // Attachments no record holds yet, by file id, with their sizes: linking them adds nothing to the quota, which they already count against.
    const toLinkBytes = new Map<string, number>();
    for (const [fileNo, source] of mapped.entries()) {
      const full = source.mapping!;
      const where = `file ${fileNo + 1} of ${mapped.length}`;
      report({ activity: `Reading ${source.file_name} (${where})`, log: `Reading ${source.file_name} (${where}).` });
      const { rows } = await this.read(ctx, source.file_id);
      const at = columnIndex(source);
      const hidden = hiddenColumnsOf(full, source.columns, types);
      // A file that holds people is checked as people first, as it is run; then, if it also fills records, as records.
      const spec = peopleOf(full);
      if (spec) {
        report({ activity: `Checking people in ${source.file_name}: looking up the people already here`, log: `Checking the people in ${source.file_name} (${rows.length} rows).` });
        const checked = await this.checkPeople(ctx, source, { kind: 'people', people: spec }, rows, at, peopleEnv!, result, plannedPeople, (row) => {
          seen++;
          report({ progress: seen, activity: `Checking people in ${source.file_name}: row ${row} of ${rows.length}` });
        });
        report({ log: { message: `${source.file_name} (people): ${checked.ready} ready, ${checked.invalid} with problems.`, level: checked.invalid ? 'warn' : 'info' } });
        result.sources.push(targetsOf(full).length ? { ...checked, kind: 'people' } : checked);
        result.rows += checked.rows;
        result.ready += checked.ready;
        result.invalid += checked.invalid;
        result.creates += checked.creates;
        result.updates += checked.updates;
      }
      if (!targetsOf(full).length) continue;
      const mapping: RecordsMapping = { targets: targetsOf(full) };
      report({ activity: `Checking ${source.file_name}: looking up the records already here`, log: `Checking the records in ${source.file_name} (${rows.length} rows).` });
      const known = await this.knownKeys(ctx, mapping, types, rows, at);
      const lookup: OldIdLookup = async (typeKey, oldId) => known.get(typeKey)?.get(oldId)?.recordId ?? (planned.get(typeKey)?.has(oldId) ? 'pending' : null);
      const counts: SourceCheck = { sourceId: source.id, ...(spec ? { kind: 'records' as const } : {}), fileName: source.file_name, rows: rows.length, ready: 0, invalid: 0, creates: 0, updates: 0 };
      const personCells = personColumns(mapping).map((c) => at.get(c) ?? -1);
      const linkedIds = personCells.length ? await this.linkedPeople(ctx, rows.flatMap((r) => personCells.map((i) => (r.cells[i] ?? '').trim())).filter(Boolean)) : new Map<string, LinkedPerson>();
      const person: PersonLookup = (oldId) => linkedIds.get(oldId)?.userId ?? (plannedPeople.has(oldId) ? 'pending' : null);
      // Distinct unresolved legacy user ids by person column, from rows that are ready.
      const unresolved = new Map<string, Set<string>>();
      // Attachments the file columns name, read for exactly those names; names no attachment has, by column, for rows that are ready.
      const attachments = await this.attachmentsNamed(ctx, profile.id, mapping, types, rows, at);
      const fileLookup: FileLookup = async (names) => new Map(names.flatMap((n) => (attachments.has(n) ? [[n, attachments.get(n)!] as const] : [])));
      const missingSkipped = new Map<string, Set<string>>();
      // Optional targets left out of rows that are ready because their values are refused, by target.
      const leftOut = new Map<string, MigrationWarning>();
      // Fields from later files in this profile that fill the same record types, used when a row creates a new record.
      const supplement = await this.supplementaryData(
        ctx,
        mapped.slice(mapped.indexOf(source) + 1),
        types,
        new Set(mapping.targets.map((t) => t.type)),
      );
      // Guards: reported once per file and target, not per row. A blocked type refuses its rows below.
      const blocked = new Set<string>();
      const warned = new Map<string, MigrationWarning>();
      for (const t of mapping.targets) {
        const guard = guards.get(t.type);
        for (const message of guard?.blocking ?? []) {
          blocked.add(t.type);
          addProblem(result, { row: 0, message, sourceId: source.id, fileName: source.file_name, target: t.key, severity: 'error' });
        }
        for (const message of guard?.warnings ?? []) {
          const w = warned.get('script-effects-suppressed') ?? { kind: 'script-effects-suppressed', sourceId: source.id, fileName: source.file_name, count: 0, samples: [] };
          warned.set(w.kind, w);
          w.count++;
          if (w.samples.length < WARNING_SAMPLES && !w.samples.includes(message)) {
            w.samples.push(message);
            addWarning(result, { row: 0, message, sourceId: source.id, fileName: source.file_name, severity: 'warning' });
          }
        }
      }
      result.warnings.push(...warned.values());
      let rowNo = 0;
      for (const r of rows) {
        seen++;
        report({ progress: seen, activity: `Checking ${source.file_name}: row ${++rowNo} of ${rows.length}` });
        const written = new Map<string, string>();
        const rowProblems: MigrationProblem[] = [];
        let creates = 0;
        let updates = 0;
        const toPlan: [string, string, Record<string, unknown>][] = [];
        // This row's targets by key to their record, and the data its checked targets leave each record with so far.
        const rowKeys = new Map<string, string>();
        const rowPlanned = new Map<string, Record<string, unknown>>();
        const plannedOf = (key: string) => rowPlanned.get(key) ?? plannedData.get(key);
        const rowLeftOut: { target: string; sample: string }[] = [];
        const rowUnresolved: { column: string; oldId: string }[] = [];
        const rowSkipped: { column: string; name: string }[] = [];
        // The attachments this row's targets take; the ones no record holds yet are counted once the row is ready.
        const rowAttached: Prepared['attached'] = [];
        // The money the row's postings move by, on top of the rows checked before it; kept only when the row is ready.
        let rowPending = new Map(pending);
        let guarded = false;
        for (const t of mapping.targets) {
          const type = types.get(t.type)!;
          if (blocked.has(t.type)) {
            // Already reported above; a required target fails the row, an optional one is left out.
            if (t.required) {
              guarded = true;
              break;
            }
            continue;
          }
          const p = await this.prepare(ctx, type, t, at, r, refs, lookup, written, person, fileLookup);
          const tag = (problems: CellProblem[]) => problems.map((x) => ({ ...withValue(x, r.cells, at, hidden), sourceId: source.id, fileName: source.file_name, target: t.key }));
          if (p.blank) {
            if (!t.required) continue;
            rowProblems.push(...tag([blankOldId(r.row, t)]));
            break;
          }
          let problems = p.problems;
          const existing = known.get(t.type)?.get(p.oldId);
          const recordKey = `${t.type}:${p.oldId}`;
          let saved: Record<string, unknown> = {};
          if (!problems.length) {
            const tokenOf = (w: Waiting) => ('person' in w ? `person:${w.person}` : `record:${'record' in w ? w.record : rowKeys.get(w.target)}`);
            // A record an earlier row of this check creates is checked as an update of what that row leaves it with, as the run saves it.
            const prior = existing ? undefined : plannedOf(recordKey);
            const supp = !existing && !prior ? supplement.get(recordKey) : undefined;
            const baseData = supp ? { ...supp, ...p.data } : p.data;
            const data = copyPlanned(type, baseData, p.waiting, prior ?? null, (w) => ('person' in w ? undefined : plannedOf('record' in w ? w.record : (rowKeys.get(w.target) ?? ''))), (w) => standIn(tokenOf(w)));
            let postings: PlannedPosting[] = [];
            try {
              // A new record is checked in its legacy status, with the entries its posting rules would make.
              const history = Object.keys(p.history).length ? p.history : undefined;
              const checked = await retryingScriptTimeouts(() => this.records.check(checkCtx, t.type, existing ? { data, id: existing.recordId } : prior ? { data, planned: prior } : { data, history }));
              saved = { ...checked.data };
              postings = checked.postings ?? [];
              for (const [fieldKey, w] of p.waiting) saved[fieldKey] = standIn(tokenOf(w));
              problems = sharedUnique(type, saved, recordKey, uniqueHolders).map((f) => ({ row: r.row, column: p.columnOf.get(f.key), field: f.key, message: `Another ${type.label.toLowerCase()} in this migration already has this ${f.label}.` }));
            } catch (e) {
              if (!(e instanceof PlatformError)) throw e;
              problems = problemsOf(e, r.row, type, p.columnOf).filter((x) => !x.field || !p.pending.has(x.field));
            }
            if (!problems.length && postings.length) {
              // The run posts these inside the row's transaction, after the earlier targets of the row: a refusal fails the whole row.
              const trial = new Map(rowPending);
              const why = await this.tm.withTenant(ctx.tenantId, (tx) => this.ledger.checkPlanned(tx, postings, trial));
              if (why) {
                rowProblems.push(...tag([{ row: r.row, message: `The ledger refused the entry this row would post: ${why.replace(/\.$/, '')}. Correct the row, then check again.` }]));
                break;
              }
              rowPending = trial;
            }
          }
          if (problems.length) {
            if (t.required) {
              rowProblems.push(...tag(problems));
              break;
            }
            const noted = tag(problems);
            rowLeftOut.push({ target: t.key, sample: `Row ${r.row}: ${reasonOf(noted)}` });
            for (const p of noted) addWarning(result, { ...p, severity: 'warning' });
            continue;
          }
          rowUnresolved.push(...p.unresolved);
          rowSkipped.push(...p.skippedFiles);
          rowAttached.push(...p.attached);
          // A record an earlier row of this check creates is updated by this one, as the run will do.
          if (existing || plannedOf(recordKey)) updates++;
          else creates++;
          toPlan.push([t.type, p.oldId, saved]);
          rowKeys.set(t.key, recordKey);
          rowPlanned.set(recordKey, saved);
          written.set(t.key, existing?.recordId ?? 'pending');
        }
        if (guarded || rowProblems.length) {
          counts.invalid++;
          for (const x of rowProblems) addProblem(result, x);
          continue;
        }
        pending = rowPending;
        for (const [typeKey, oldId, data] of toPlan) {
          plan(typeKey, oldId);
          const key = `${typeKey}:${oldId}`;
          plannedData.set(key, data);
          for (const k of uniqueHeld.get(key) ?? []) if (uniqueHolders.get(k) === key) uniqueHolders.delete(k);
          const held = uniqueKeys(types.get(typeKey)!, data).map(([k]) => k);
          for (const k of held) uniqueHolders.set(k, key);
          uniqueHeld.set(key, held);
        }
        for (const x of rowLeftOut) {
          const w = leftOut.get(x.target) ?? { kind: 'optional-target-left-out', sourceId: source.id, fileName: source.file_name, target: x.target, count: 0, samples: [] };
          leftOut.set(x.target, w);
          w.count++;
          if (w.samples.length < WARNING_SAMPLES) w.samples.push(x.sample);
        }
        for (const u of rowUnresolved) {
          unresolved.set(u.column, (unresolved.get(u.column) ?? new Set<string>()).add(u.oldId));
          addWarning(result, {
            row: r.row,
            column: u.column,
            message: `No person with legacy id '${u.oldId}' is in this migration or already here, so this field is left blank.`,
            sourceId: source.id,
            fileName: source.file_name,
            severity: 'warning',
          });
        }
        for (const s of rowSkipped) {
          missingSkipped.set(s.column, (missingSkipped.get(s.column) ?? new Set<string>()).add(s.name));
          addWarning(result, {
            row: r.row,
            column: s.column,
            message: `The file '${s.name}' was not uploaded, so the record is saved without it.`,
            sourceId: source.id,
            fileName: source.file_name,
            severity: 'warning',
          });
        }
        for (const a of rowAttached) if (!a.linked) toLinkBytes.set(a.fileId, a.size);
        counts.ready++;
        counts.creates += creates;
        counts.updates += updates;
      }
      for (const [column, ids] of unresolved) {
        result.warnings.push({ kind: 'unresolved-legacy-users', sourceId: source.id, fileName: source.file_name, column, count: ids.size, samples: [...ids].slice(0, WARNING_SAMPLES) });
      }
      for (const [column, names] of missingSkipped) {
        result.warnings.push({ kind: 'missing-attachments', sourceId: source.id, fileName: source.file_name, column, count: names.size, samples: [...names].slice(0, WARNING_SAMPLES) });
      }
      result.warnings.push(...leftOut.values());
      result.sources.push(counts);
      report({ log: { message: `${source.file_name}${spec ? ' (records)' : ''}: ${counts.ready} ready, ${counts.invalid} with problems, ${counts.creates} to create, ${counts.updates} to update.`, level: counts.invalid ? 'warn' : 'info' } });
      result.rows += counts.rows;
      result.ready += counts.ready;
      result.invalid += counts.invalid;
      result.creates += counts.creates;
      result.updates += counts.updates;
    }
    if (toLinkBytes.size) {
      // Uploads count against the quota from the moment they are stored, so linking adds nothing; say so when the organisation is over its limit anyway.
      const { used, quota } = await this.files.usageOf(ctx.tenantId);
      const bytes = [...toLinkBytes.values()].reduce((n, b) => n + b, 0);
      if (used > quota) {
        const message = `${toLinkBytes.size} attachments (${bytes} bytes) are still to link; the organisation uses ${used} of ${quota} bytes of file storage, so new uploads are refused until files are removed`;
        result.warnings.push({ kind: 'storage-over-quota', sourceId: null, fileName: null, count: toLinkBytes.size, samples: [message] });
        addWarning(result, { row: 0, message, sourceId: '', fileName: '', severity: 'warning' });
      }
    }
    return result;
  }

  /**
   * Starts the run of a checked migration, or runs a stopped one again (a run that failed or was cancelled, with its check
   * kept): the rows already loaded are updated, not loaded twice. One migration or import runs at a time per organisation.
   */
  async run(ctx: TenantContext, id: string): Promise<ProfileView> {
    const profile = await this.load(ctx, id);
    if (profile.status === 'running') throw conflict('This migration is already running.');
    if (pendingOf(profile)) throw conflict('The check is still running. Wait for it to finish, then run.');
    // A stopped run keeps its check: an edit clears it, so a check that is there is still the one the files give.
    const again = profile.status === 'failed' && !!profile.check_result;
    if (profile.status !== 'checked' && !again) throw conflict('Check the files before running the migration.');
    if (hasBooks(profile.books) && !profile.books_applied_at) demand(ctx.actor, MIGRATE_BOOKS);
    const sources = await this.tm.withTenant(ctx.tenantId, (tx) => this.store.sources(tx, profile.id));
    assertReadable(sources);
    for (const s of sources) {
      if (peopleOf(s.mapping)) demandPeople(ctx);
      for (const t of targetsOf(s.mapping)) demandTarget(ctx, t);
    }
    // The guards are read again: a rule published since the check must not slip through.
    const types = await this.types(ctx);
    const guards = await typeGuards(this.defs, ctx.tenantId, types, sources.flatMap((s) => targetsOf(s.mapping).map((t) => t.type)));
    const stop = [...guards.values()].flatMap((g) => g.blocking)[0];
    if (stop) throw conflict(`This migration cannot run: ${stop} Check it again.`);
    // The opening balances are posted before any row, so the rows' entries are checked against them as the run makes them.
    // If they cannot be posted the run does not start; the books stay unapplied and can be applied once the cause is fixed.
    if (hasBooks(profile.books) && !profile.books_applied_at) {
      const outcome = await this.putBooks(ctx, profile.id);
      if ('error' in outcome) throw conflict(`The books could not be applied, so the migration did not start: ${outcome.error.message}`);
    }
    const total = sources.filter((s) => s.mapping).reduce((n, s) => n + s.row_count, 0);
    // One transaction, and the runner starts only after it commits: the profile's foreign key to the job
    // locks the job row until then, and the runner's claim skips locked rows, leaving the job queued.
    await this.tm.withTenant(ctx.tenantId, async (tx) => {
      if (!(await this.store.claim(tx, profile.id))) throw conflict('This migration has changed or already started. Check it again.');
      // A run again skips the rows the stopped run loaded (see runBatch); that run is the profile's last job.
      const input = again && profile.job_id ? { profileId: profile.id, retryOf: profile.job_id } : { profileId: profile.id };
      const job = (await this.jobsInTx.insert(tx, ctx, 'migration', input, { total }))!;
      await this.store.setJob(tx, profile.id, job.id);
      await this.audit.audit(tx, { actorId: ctx.actor.id, action: 'migration.started', entity: 'migration', entityId: profile.id, after: { jobId: job.id, rows: total } });
    });
    this.jobsInTx.started();
    return this.get(ctx, profile.id);
  }

  /** Stops a running migration before its next batch. Rows already saved stay. */
  async cancel(ctx: TenantContext, id: string): Promise<ProfileView> {
    const profile = await this.load(ctx, id);
    if (profile.status !== 'running' || !profile.job_id) throw conflict('This migration is not running.');
    await this.jobs.cancel(ctx, profile.job_id);
    return this.get(ctx, profile.id);
  }

  // --------------------------------------------------------------- purge

  /**
   * Permanently deletes what a finished migration still holds of the old system's data. Only the
   * administrator's button calls this, and only once the migration is Done; nothing deletes the data
   * by itself. Gone: the source CSVs (the stored bytes; the file row keeps its name and size) and the
   * attachments no record holds, the column samples, the cells and reasons of failed rows, the values
   * the check shows in its problems and warnings, and the failed-row lines of the run log. The
   * profile, its mappings and counts stay, and every purged file and the profile get `purged_at`.
   *
   * A done migration is read-only, so its files are not uploaded again. A purged file's failed rows and
   * problems cannot be downloaded. Repeating a purge only deletes what was added since.
   */
  async purge(ctx: TenantContext, id: string): Promise<ProfileView> {
    const profile = await this.notRunning(ctx, id);
    if (profile.status !== 'done') throw conflict(PURGE_AFTER_DONE);
    await this.purgeProfile(ctx, profile);
    return this.get(ctx, profile.id);
  }

  private async purgeProfile(ctx: TenantContext, profile: ProfileRow): Promise<void> {
    const sources = await this.tm.withTenant(ctx.tenantId, (tx) => this.store.sources(tx, profile.id));
    const live = sources.filter((s) => !s.purged_at);
    // Files first: it is repeatable, so a failure before the rows are stamped is retried by the next purge.
    await this.files.discardUnlinked(ctx.tenantId, live.map((s) => s.file_id));
    // The attachments too: unlinked ones are deleted with their bytes, ones a record holds stay with the record.
    const attachmentFiles = await this.tm.withTenant(ctx.tenantId, (tx) => this.store.attachmentFileIds(tx, profile.id), { readOnly: true });
    await this.discard(ctx.tenantId, attachmentFiles);
    for (const s of sources) this.parsed.delete(s.file_id);
    await this.tm.withTenant(ctx.tenantId, async (tx) => {
      await this.store.allowLongWork(tx);
      const locked = await this.store.lockProfile(tx, profile.id);
      if (!locked) throw notFound('Migration not found.');
      if (locked.status !== 'done') throw conflict(PURGE_AFTER_DONE);
      for (const s of live) await this.store.markSourcePurged(tx, profile.id, s.id, s.columns.map((c) => ({ ...c, samples: [] })));
      // The run's and the check's jobs: failed-row cells and reasons, and the log lines that repeat them.
      const jobIds = [locked.job_id, checkResultOf(locked)?.jobId].filter((j): j is string => !!j);
      await this.store.clearJobDetails(tx, jobIds);
      await this.store.clearCheckDetails(tx, profile.id);
      const attachments = (await this.store.clearAttachments(tx, profile.id)).length;
      const first = await this.store.markProfilePurged(tx, profile.id);
      if (first || live.length || attachments) {
        await this.audit.audit(tx, { actorId: ctx.actor.id, action: 'migration.purged', entity: 'migration', entityId: profile.id, after: { files: live.length, attachments } });
      }
    });
  }

  /** One file's rows that failed in the last run, as they were in the file, with the reason last. */
  async *failedCsv(ctx: TenantContext, id: string, sourceId: string): AsyncGenerator<string> {
    const profile = await this.load(ctx, id);
    if (!profile.job_id) throw conflict('This migration has not run yet.');
    const source = (await this.tm.withTenant(ctx.tenantId, (tx) => this.store.sources(tx, profile.id))).find((s) => s.id === sourceId);
    if (!source) throw notFound('File not found.');
    if (source.purged_at) throw conflict('The failed rows of this file were deleted when the migration data was purged.');
    await this.tm.withTenant(ctx.tenantId, (tx) =>
      this.audit.audit(tx, {
        actorId: ctx.actor.id,
        action: 'migration.failed_rows_downloaded',
        entity: 'migration',
        entityId: profile.id,
        after: { sourceId: source.id, fileName: source.file_name },
      }),
    );
    yield `\uFEFF${this.csv.csvLine([...source.columns.map((c) => c.name), 'Reason'])}`;
    const jobId = profile.job_id;
    for (let after = 0; ; ) {
      const from = after;
      const items = await this.tm.withTenant(ctx.tenantId, (tx) => this.store.failedRows(tx, jobId, source.id, from, 1000));
      for (const item of items) {
        const cells = source.columns.map((_, i) => item.data?.cells?.[i] ?? '');
        yield this.csv.csvLine([...cells, item.message ?? '']);
      }
      if (items.length < 1000) return;
      after = items.at(-1)!.seq;
    }
  }

  /**
   * The problems and warnings the saved check found, one line each (file, row, column, severity, message), for fixing the files;
   * every file, or one. A blank row is about the whole file. Only what the check said is listed, never a cell of the file.
   * The check may name the value a personal column held (an email, a name, a legacy id); the CSV says what is wrong and
   * leaves that value out. Each list is cut at `PROBLEMS_STORED`; a last line says so, because fixing these and checking
   * again shows the rest. Warnings are the lines after the problems.
   */
  async problemsCsv(ctx: TenantContext, id: string, sourceId?: string): Promise<{ name: string; csv: string }> {
    const profile = await this.load(ctx, id);
    if (profile.purged_at) throw conflict('The problems of this migration were deleted when the migration data was purged.');
    const stored = profile.check_result;
    const check = stored && !('pending' in stored) ? stored : null;
    if (!check) throw conflict('This migration has not been checked yet.');
    const sources = await this.tm.withTenant(ctx.tenantId, (tx) => this.store.sources(tx, profile.id));
    const source = sourceId ? sources.find((s) => s.id === sourceId) : undefined;
    if (sourceId && !source) throw notFound('File not found.');
    const kept = check.allProblems ?? check.problems;
    const warningKept = check.allWarnings ?? warningLines(check.warnings ?? []);
    const ofSource = (rows: readonly MigrationProblem[]) => (source ? rows.filter((p) => p.sourceId === source.id) : rows);
    const found = ofSource(kept);
    const foundWarnings = ofSource(warningKept);
    await this.tm.withTenant(ctx.tenantId, (tx) =>
      this.audit.audit(tx, {
        actorId: ctx.actor.id,
        action: 'migration.problems_downloaded',
        entity: 'migration',
        entityId: profile.id,
        after: { ...(source ? { sourceId: source.id, fileName: source.file_name } : {}), problems: found.length, warnings: foundWarnings.length },
      }),
    );
    const types = await this.types(ctx);
    const hiddenBySource = new Map(sources.map((s) => [s.id, s.mapping ? hiddenColumnsOf(s.mapping, s.columns, types) : new Set<string>()]));
    const listed = [...found, ...foundWarnings].map((p) => {
      if (!p.column || !hiddenBySource.get(p.sourceId)?.has(p.column)) return p;
      const message = withoutHeldValue(p.message);
      return message === p.message ? p : { ...p, message };
    });
    const full = !!(check.allProblems || check.allWarnings);
    const limit = full ? PROBLEMS_STORED : PROBLEMS_SHOWN;
    const cut = full ? (!!check.allProblems && kept.length >= PROBLEMS_STORED) || (!!check.allWarnings && warningKept.length >= PROBLEMS_STORED) : kept.length >= PROBLEMS_SHOWN;
    const base = source ? source.file_name.replace(/\.csv$/i, '') : profile.name;
    return { name: `Check - ${base}.csv`, csv: problemsCsvText((cells) => this.csv.csvLine(cells), listed, cut ? limit : null) };
  }

  /** The file name of one of the profile's files, for the download. */
  async fileName(ctx: TenantContext, id: string, sourceId: string): Promise<string> {
    const profile = await this.load(ctx, id);
    const source = (await this.tm.withTenant(ctx.tenantId, (tx) => this.store.sources(tx, profile.id))).find((s) => s.id === sourceId);
    if (!source) throw notFound('File not found.');
    return source.file_name;
  }

  // -------------------------------------------------------------- the job

  private async runBatch({ ctx, jobId, input, state, batchSize, report }: JobRun<{ profileId: string; retryOf?: string }, RunState>): Promise<JobBatch<RunState>> {
    const profile = await this.load(ctx, input.profileId);
    const sources = await this.tm.withTenant(ctx.tenantId, (tx) => this.store.sources(tx, profile.id));
    // The order is a list of units: a file, or for a file holding people and records its people (`id#people`) and then its records (`id#records`).
    const order = state.order ?? sources.filter((s) => s.mapping).flatMap((s) => (peopleOf(s.mapping) && targetsOf(s.mapping).length ? [`${s.id}#people`, `${s.id}#records`] : [s.id]));
    const byId = new Map(sources.map((s) => [s.id, s]));
    const total = order.reduce((n, unit) => n + (byId.get(unit.split('#')[0]!)?.row_count ?? 0), 0);
    let index = state.index ?? 0;
    let next = state.next ?? 0;
    let progress = state.progress ?? 0;
    const deferred = new Set<string>(state.parents ?? []);

    if (index >= order.length) {
      const parents = [...deferred];
      if (parents.length) {
        const left = `${parents.length} ${parents.length === 1 ? 'record' : 'records'}`;
        report({ progress, total, activity: `Recomputing the totals of ${left}`, log: `Recomputing the totals of ${left} that others add up.` });
      }
      await this.records.recomputeRollups(ctx.tenantId, parents.slice(0, ROLLUPS_PER_BATCH));
      const rest = parents.slice(ROLLUPS_PER_BATCH);
      if (rest.length) return { state: { ...state, parents: rest }, progress, total, done: false };
      report({ progress, total, activity: 'Finishing the migration' });
      await this.tm.withTenant(ctx.tenantId, (tx) => this.store.setStatus(tx, profile.id, 'done'));
      let booksError: string | undefined;
      if (hasBooks(profile.books) && !profile.books_applied_at) {
        report({ activity: 'Applying the opening balances and receipt numbers', log: 'Applying the opening balances and receipt numbers.' });
        if (can(ctx.actor, MIGRATE_BOOKS)) {
          const outcome = await this.putBooks(ctx, profile.id);
          if ('error' in outcome) booksError = outcome.error.message;
        } else {
          booksError = 'You no longer have permission to apply the books.';
          await this.tm.withTenant(ctx.tenantId, (tx) => this.store.saveBooksResult(tx, profile.id, { error: booksError! }, false));
        }
      }
      const sum = sumCounts(await this.tm.withTenant(ctx.tenantId, (tx) => this.store.counts(tx, jobId)));
      report({ activity: 'Migration finished', log: `Migration finished: ${sum.created} created, ${sum.updated} updated, ${sum.failed} failed.` });
      return { state: { ...state, parents: [] }, progress, total, done: true, result: { profileId: profile.id, ...sum, ...(booksError ? { booksError } : {}) } };
    }

    const [unitId, part] = order[index]!.split('#');
    const source = byId.get(unitId!);
    if (!source?.mapping) {
      return { state: { order, index: index + 1, next: 0, progress, parents: [...deferred] }, progress, total, done: false };
    }
    const types = await this.types(ctx);
    const { rows } = await this.read(ctx, source.file_id);
    const at = columnIndex(source);
    const saveCtx: TenantContext = { ...ctx, quiet: true, migrating: true, deferredRollups: deferred };
    const refs = new Map<string, Promise<string>>();
    const items: JobItemResult[] = [];
    const batch = rows.slice(next, next + batchSize);
    const seqOf = (i: number) => index * SEQ_PER_SOURCE + next + i + 1;
    // A run again does not write the rows the stopped run loaded: each is kept as skipped, with its counts, so the totals still hold.
    const retryOf = input.retryOf;
    const loaded = retryOf && batch.length ? await this.tm.withTenant(ctx.tenantId, (tx) => this.store.loadedItems(tx, retryOf, batch.map((_, i) => seqOf(i)))) : new Map<number, unknown>();
    const keptItem = (seq: number): JobItemResult | null => (loaded.has(seq) ? { seq, status: 'skipped', data: loaded.get(seq) } : null);
    const spec = peopleOf(source.mapping);
    const unitName = `${source.file_name}${spec && targetsOf(source.mapping).length ? (part === 'records' ? ' (records)' : ' (people)') : ''}`;
    if (next === 0) {
      report({ progress, total, activity: `Starting ${unitName}`, log: `Starting ${unitName}: ${rows.length} rows (file ${index + 1} of ${order.length}).` });
    }
    // After each row: the bar moves and the line says which row is done; a refused row is logged with why.
    const rowDone = (i: number, r: CsvRow, item: JobItemResult) => {
      const position = next + i + 1;
      report({
        progress: progress + i + 1,
        total,
        activity: `Saving ${unitName}: row ${position} of ${rows.length}`,
        ...(item.status === 'failed' ? { log: { message: `${unitName}, row ${r.row} was not loaded: ${item.message ?? 'refused'}`, level: 'error' as const } } : {}),
      });
    };
    if (spec && part !== 'records') {
      // The creator's access is read again every batch (the job runs with their current roles).
      if (!can(ctx.actor, MIGRATE_PEOPLE) || !can(ctx.actor, MEMBERS_MANAGE)) {
        throw new PlatformError('forbidden', 'You no longer have permission to add people (Data migration: people and Manage people). The migration was stopped; people already added stay.');
      }
      const env = await this.personEnv(ctx);
      const known = await this.linkedPeople(ctx, batch.map((r) => (r.cells[at.get(spec.oldId) ?? -1] ?? '').trim()).filter(Boolean));
      for (const [i, r] of batch.entries()) {
        const seq = seqOf(i);
        const item = keptItem(seq) ?? (await this.runPersonRow(ctx, profile.id, source, spec, at, r, env, known, seq));
        items.push(item);
        rowDone(i, r, item);
      }
      // Each membership and role insert bumped the organisation's access version; this instance forgets its cached people once.
      this.identity.forgetActors();
    } else {
      // The legacy user ids of this batch's person columns are looked up once (this organisation's links only).
      const records: RecordsMapping = { targets: targetsOf(source.mapping) };
      const personCells = personColumns(records).map((c) => at.get(c) ?? -1);
      const people = personCells.length ? await this.linkedPeople(ctx, batch.flatMap((r) => personCells.map((i) => (r.cells[i] ?? '').trim())).filter(Boolean)) : new Map<string, LinkedPerson>();
      const laterSources = order
        .slice(index + 1)
        .map((u) => byId.get(u.split('#')[0]!))
        .filter((s): s is SourceRow => Boolean(s?.mapping && s.id !== source.id));
      const batchOldIds = new Set(
        records.targets.flatMap((t) => {
          const col = at.get(t.oldId) ?? -1;
          return batch.map((r) => (r.cells[col] ?? '').trim()).filter(Boolean);
        }),
      );
      const supplement = await this.supplementaryData(
        ctx,
        laterSources,
        types,
        new Set(records.targets.map((t) => t.type)),
        batchOldIds,
      );
      for (const [i, r] of batch.entries()) {
        const seq = seqOf(i);
        const item = keptItem(seq) ?? (await this.runRow(ctx, saveCtx, profile.id, source, records, types, at, r, refs, people, seq, supplement));
        items.push(item);
        rowDone(i, r, item);
      }
    }
    progress += batch.length;
    next += batch.length;
    if (next >= rows.length) {
      report({ progress, total, log: `Finished ${unitName}: ${rows.length} rows.` });
      index++;
      next = 0;
    }
    return { state: { order, index, next, progress, parents: [...deferred] }, items, progress, total, done: false };
  }

  /** Writes one row's records in one transaction: all of its required targets, or none of them. */
  private async runRow(
    ctx: TenantContext,
    saveCtx: TenantContext,
    profileId: string,
    source: SourceRow,
    mapping: RecordsMapping,
    types: TypesByKey,
    at: Map<string, number>,
    r: CsvRow,
    refs: Map<string, Promise<string>>,
    people: ReadonlyMap<string, LinkedPerson>,
    seq: number,
    supplement: ReadonlyMap<string, Record<string, unknown>> = new Map(),
  ): Promise<JobItemResult> {
    const hidden = hiddenColumnsOf(mapping, source.columns, types);
    const note = (problems: CellProblem[]) => problems.map((x) => withValue(x, r.cells, at, hidden));
    try {
      const out = await this.records.saveTogether(saveCtx, async (rs, tx) => {
        const written = new Map<string, string>();
        const lookup: OldIdLookup = async (typeKey, oldId) => (await this.store.keys(tx, typeKey, [oldId])).get(oldId)?.recordId ?? null;
        const person: PersonLookup = (oldId) => people.get(oldId)?.userId ?? null;
        let warned = 0;
        let created = 0;
        let updated = 0;
        let first: string | undefined;
        const skipped: string[] = [];
        // Optional targets left out because their values were refused, with why; the row saves with a warning.
        const leftOut: string[] = [];
        const leaveOut = (t: MigrationTarget, problems: CellProblem[]) => {
          skipped.push(t.key);
          leftOut.push(`${t.key} left out: ${reasonOf(problems)}`);
        };
        for (const t of mapping.targets) {
          const type = types.get(t.type);
          if (!type) throw new RowFailure([{ row: r.row, message: `Record type '${t.type}' no longer exists.` }]);
          const p = await this.prepare(ctx, type, t, at, r, refs, lookup, written, person, (names) => this.store.attachmentsByPath(tx, profileId, names));
          if (p.blank) {
            if (t.required) throw new RowFailure([blankOldId(r.row, t)]);
            skipped.push(t.key);
            continue;
          }
          if (p.problems.length) {
            if (t.required) throw new RowFailure(note(p.problems));
            leaveOut(t, note(p.problems));
            continue;
          }
          const existing = (await this.store.keys(tx, t.type, [p.oldId])).get(p.oldId);
          if (p.unresolved.length || p.skippedFiles.length) warned = 1;
          const supp = !existing ? supplement.get(`${t.type}:${p.oldId}`) : undefined;
          const data = supp ? { ...supp, ...p.data } : p.data;
          if (!t.required) {
            try {
              await rs.check(saveCtx, t.type, { data, ...(existing ? { id: existing.recordId } : {}) });
            } catch (e) {
              if (!(e instanceof PlatformError)) throw e;
              leaveOut(t, note(problemsOf(e, r.row, type, p.columnOf)));
              continue;
            }
          }
          let recordId: string;
          try {
            const saved = existing
              ? await rs.update(saveCtx, existing.recordId, { data, expectedVersion: existing.version, history: p.history.updatedAt ? { updatedAt: p.history.updatedAt } : undefined })
              : await rs.create(saveCtx, t.type, data, Object.keys(p.history).length ? p.history : undefined);
            recordId = saved.record.id;
          } catch (e) {
            if (e instanceof PlatformError) throw new RowFailure(note(problemsOf(e, r.row, type, p.columnOf)));
            throw e;
          }
          await this.store.putKey(tx, { typeKey: t.type, oldId: p.oldId, recordId, profileId });
          written.set(t.key, recordId);
          first ??= recordId;
          if (existing) updated++;
          else created++;
        }
        return { created, updated, first, skipped, warned: leftOut.length ? 1 : warned, leftOut };
      });
      return {
        seq,
        status: 'done',
        ...(out.first ? { recordId: out.first } : {}),
        ...(out.leftOut.length ? { message: out.leftOut.join('; ') } : {}),
        data: { sourceId: source.id, created: out.created, updated: out.updated, ...(out.skipped.length ? { skipped: out.skipped } : {}), ...(out.warned ? { warned: out.warned } : {}) },
      };
    } catch (e) {
      // Cells of columns that fill sensitive fields are stored empty; the rest is kept for failed.csv.
      const blank = new Set(columnsFilling(mapping, source.columns, types, hidesCell));
      const cells = blank.size ? r.cells.map((c, i) => (blank.has(i) ? '' : c)) : r.cells;
      if (e instanceof RowFailure) return { seq, status: 'failed', message: reasonOf(e.problems), data: { sourceId: source.id, cells } };
      if (e instanceof PlatformError) return { seq, status: 'failed', message: e.message, data: { sourceId: source.id, cells } };
      throw e;
    }
  }

  private notice(job: JobView) {
    const r = job.result as { profileId?: string; created?: number; updated?: number; failed?: number; warned?: number; booksError?: string } | null;
    if (job.status !== 'done' || !r?.profileId) {
      return { subject: job.status === 'cancelled' ? 'Data migration cancelled' : 'Data migration failed', body: job.error ? `Data migration stopped: ${job.error}.` : 'Data migration stopped.' };
    }
    const books = r.booksError ? ` The books were not applied: ${r.booksError}` : '';
    return {
      subject: 'Data migration finished',
      body: `Data migration finished: ${r.created ?? 0} records created, ${r.updated ?? 0} updated, ${r.failed ?? 0} rows failed.${r.warned ? ` ${r.warned} rows have warnings.` : ''}${books}`,
      link: `/admin/migration/${r.profileId}/result`,
    };
  }

  // ------------------------------------------------------------- helpers

  // --------------------------------------------------------------- people

  /** What the organisation's roles allow the person migrating, and the languages it offers. */
  private async personEnv(ctx: TenantContext): Promise<PersonEnv> {
    const roles = await this.tm.withTenant(ctx.tenantId, (tx) => this.roleStore.roles(tx), { readOnly: true });
    const own = (await this.defs.list(ctx.tenantId, 'translation')).map((t) => (t.body as { locale?: string }).locale).filter((l): l is string => typeof l === 'string');
    const rules = new Map<string, RoleRule>(roles.map((r) => [r.key, { requireTwoStep: r.requireTwoStep, grantable: mayGrant(ctx.actor, r.permissions) }]));
    return { roles: rules, locales: new Set<string>([...SHIPPED_LOCALES, ...own]) };
  }

  /** The people the given legacy user ids already stand for in this organisation. */
  private async linkedPeople(ctx: TenantContext, oldIds: string[]): Promise<Map<string, LinkedPerson>> {
    const all = [...new Set(oldIds)];
    return this.tm.withTenant(
      ctx.tenantId,
      async (tx) => {
        const out = new Map<string, LinkedPerson>();
        for (let i = 0; i < all.length; i += KEY_CHUNK) for (const [k, v] of await this.store.personKeys(tx, all.slice(i, i + KEY_CHUNK))) out.set(k, v);
        return out;
      },
      { readOnly: true },
    );
  }

  /**
   * One person of a people file. The legacy id is looked up first, so a changed email never creates a
   * stray account. A reused account in any organisation is silent: only a globally disabled account that
   * is not a member here is refused, with the generic wording. Account and membership are two
   * transactions; if the process stops between them the account stays unseen and the next run converges.
   */
  private async runPersonRow(
    ctx: TenantContext,
    profileId: string,
    source: SourceRow,
    spec: PeopleMapping['people'],
    at: Map<string, number>,
    r: CsvRow,
    env: PersonEnv,
    known: Map<string, LinkedPerson>,
    seq: number,
  ): Promise<JobItemResult> {
    const failed = (message: string): JobItemResult => ({ seq, status: 'failed', message, data: { sourceId: source.id, cells: r.cells } });
    const { person, supplement, problems } = readPersonRow(spec, (column) => (r.cells[at.get(column) ?? -1] ?? '').trim(), env, (oldId) => known.has(oldId));
    if (supplement) return this.runSupplement(ctx, source, r, seq, supplement, known.get(supplement.oldId)!, problems);
    if (!person) return failed(problems.map((p) => p.message).join('; '));
    try {
      const linked = known.get(person.oldId);
      let update = true;
      if (linked) {
        if (linked.email !== person.email) return failed(LINKED_ELSEWHERE);
      } else {
        const account = await this.members.accountByEmail(ctx.tenantId, person.email);
        if (account?.member_status === null && account.status !== 'active') return failed(CANNOT_ADD);
        // Already a member and not migrated: linked and left alone.
        if (account && account.member_status !== null) update = false;
      }
      const saved = await this.identity.importMember(
        ctx,
        { email: person.email, displayName: person.name, roles: person.roles, status: person.status, locale: person.locale, ...(linked ? { userId: linked.userId } : {}), update },
        (tx, userId) => this.store.putPersonKey(tx, { oldId: person.oldId, userId, profileId }),
      );
      known.set(person.oldId, { userId: saved.userId, email: person.email, name: person.name });
      const here = !!linked || !saved.created;
      const warned = saved.status === 'suspended' && person.roles.length ? 1 : 0;
      return { seq, status: 'done', data: { sourceId: source.id, created: here ? 0 : 1, updated: here ? 1 : 0, ...(warned ? { warned } : {}) } };
    } catch (e) {
      if (e instanceof PlatformError) return failed(e.message);
      throw e;
    }
  }

  /**
   * A row that only adds roles to a person already here (no email or name in the row). The person keeps their
   * name, email, language and status; roles are added to them, as with every people import.
   */
  private async runSupplement(
    ctx: TenantContext,
    source: SourceRow,
    r: CsvRow,
    seq: number,
    supplement: ParsedSupplement,
    linked: LinkedPerson,
    problems: PersonProblem[],
  ): Promise<JobItemResult> {
    const failed = (message: string): JobItemResult => ({ seq, status: 'failed', message, data: { sourceId: source.id, cells: r.cells } });
    if (problems.length) return failed(problems.map((p) => p.message).join('; '));
    try {
      const saved = await this.identity.importMember(ctx, {
        email: linked.email,
        displayName: linked.name,
        roles: supplement.roles,
        status: 'active',
        locale: null,
        userId: linked.userId,
        update: false,
      });
      // The person's own status decides whether roles can be added; a suspended person keeps none of them.
      const warned = saved.status === 'suspended' && supplement.roles.length ? 1 : 0;
      return { seq, status: 'done', data: { sourceId: source.id, created: 0, updated: 1, ...(warned ? { warned } : {}) } };
    } catch (e) {
      if (e instanceof PlatformError) return failed(e.message);
      throw e;
    }
  }

  /** A people file's rows through the same rules as a run, from this organisation's own data only. */
  private async checkPeople(
    ctx: TenantContext,
    source: SourceRow,
    mapping: PeopleMapping,
    rows: CsvRow[],
    at: Map<string, number>,
    env: PersonEnv,
    result: MigrationCheck,
    planned: Set<string>,
    /** Called before each row is read, with its position in the file (1 for the first). */
    onRow: (position: number) => void = () => {},
  ): Promise<SourceCheck> {
    const spec = mapping.people;
    const counts: SourceCheck = { sourceId: source.id, fileName: source.file_name, rows: rows.length, ready: 0, invalid: 0, creates: 0, updates: 0 };
    const cellOf = (r: CsvRow) => (column: string) => (r.cells[at.get(column) ?? -1] ?? '').trim();
    // The legacy ids the file names are looked up once; a row with no email and no name needs its person already here.
    const linked = await this.linkedPeople(ctx, rows.map((r) => cellOf(r)(spec.oldId)).filter(Boolean));
    // Every email the file names: a superset of the ready rows', and only used to see who is already a member.
    const emails = [...new Set(rows.map((r) => cellOf(r)(spec.email).toLowerCase()).filter(Boolean))];
    const members = await this.tm.withTenant(
      ctx.tenantId,
      async (tx) => {
        const out = new Set<string>();
        for (let i = 0; i < emails.length; i += KEY_CHUNK) for (const e of await this.store.memberEmails(tx, emails.slice(i, i + KEY_CHUNK))) out.add(e);
        return out;
      },
      { readOnly: true },
    );

    const emailOfOldId = new Map<string, string>();
    const oldIdsOfEmail = new Map<string, Set<string>>();
    const seenOldIds = new Set<string>();
    let alreadyMembers = 0;
    const suspendedWithRoles: { oldId: string; row: number }[] = [];
    // The row where each shared email got its second legacy id, so its CSV line points at that row.
    const sharedAtRow = new Map<string, number>();
    const rolesColumn = spec.roles && 'column' in spec.roles ? spec.roles.column : undefined;
    // A CSV line about one row. The summaries below keep the counts; these say which row and column.
    const rowLine = (row: number, message: string, column?: string) =>
      addWarning(result, { row, ...(column ? { column } : {}), message, sourceId: source.id, fileName: source.file_name, severity: 'warning' });
    let position = 0;
    for (const r of rows) {
      onRow(++position);
      // Read in order, so a roles-only row sees the people the earlier rows of this file (and earlier files) add.
      const { person, supplement, problems } = readPersonRow(spec, cellOf(r), env, (oldId) => linked.has(oldId) || planned.has(oldId));
      const found: { column?: string; message: string }[] = [...problems];
      if (person) {
        const first = emailOfOldId.get(person.oldId);
        if (first !== undefined && first !== person.email) found.push({ column: spec.email, message: `Legacy id '${person.oldId}' appears with two different emails in this file` });
        else emailOfOldId.set(person.oldId, person.email);
        const link = linked.get(person.oldId);
        if (link && link.email !== person.email) found.push({ column: spec.email, message: LINKED_ELSEWHERE });
      }
      if (found.length || (!person && !supplement)) {
        counts.invalid++;
        for (const p of found) addProblem(result, { row: r.row, ...(p.column ? { column: p.column } : {}), message: p.message, sourceId: source.id, fileName: source.file_name, severity: 'error' });
        continue;
      }
      counts.ready++;
      if (!person) {
        // A roles-only row: its person is already here, so the row updates them.
        if (supplement) {
          seenOldIds.add(supplement.oldId);
          counts.updates++;
        }
        continue;
      }
      planned.add(person.oldId);
      const isLinked = linked.has(person.oldId);
      const isMember = members.has(person.email);
      if (isMember && !isLinked && !seenOldIds.has(person.oldId)) {
        alreadyMembers++;
        rowLine(r.row, 'This email is already a member of this organisation, will be linked and not changed', spec.email);
      }
      // Something already here, or an earlier row of this file, makes this row an update.
      const exists = isLinked || isMember || seenOldIds.has(person.oldId) || (oldIdsOfEmail.get(person.email)?.size ?? 0) > 0;
      if (exists) counts.updates++;
      else counts.creates++;
      seenOldIds.add(person.oldId);
      const ids = oldIdsOfEmail.get(person.email) ?? new Set<string>();
      oldIdsOfEmail.set(person.email, ids);
      const sizeBefore = ids.size;
      ids.add(person.oldId);
      if (sizeBefore === 1 && ids.size === 2) sharedAtRow.set(person.email, r.row);
      if (person.status === 'suspended' && person.roles.length) suspendedWithRoles.push({ oldId: person.oldId, row: r.row });
    }

    const sharedMessage = (ids: Set<string>) => `Legacy ids ${[...ids].slice(0, 4).join(', ')} share one email; they will be one person`;
    const shared = [...oldIdsOfEmail.entries()].filter(([, ids]) => ids.size > 1);
    const warn = (kind: string, count: number, samples: string[]) => {
      if (count <= 0) return;
      result.warnings.push({ kind, sourceId: source.id, fileName: source.file_name, count, samples: samples.slice(0, WARNING_SAMPLES) });
    };
    warn('already-members', alreadyMembers, [`${alreadyMembers} already members of this organisation, will be linked and not changed`]);
    warn('duplicate-email', shared.length, shared.map(([, ids]) => sharedMessage(ids)));
    warn('roles-skipped-suspended', suspendedWithRoles.length, suspendedWithRoles.map((s) => `Legacy id ${s.oldId} is suspended, so its roles are skipped`));
    for (const [email, ids] of shared) rowLine(sharedAtRow.get(email) ?? 0, sharedMessage(ids), spec.email);
    for (const s of suspendedWithRoles) rowLine(s.row, `Legacy id ${s.oldId} is suspended, so its roles are skipped`, rolesColumn);
    return counts;
  }
  /** One target's record data from a row, with what could not be read. */
  private async prepare(
    ctx: TenantContext,
    type: RecordTypeDef,
    t: MigrationTarget,
    at: Map<string, number>,
    r: CsvRow,
    refs: Map<string, Promise<string>>,
    lookup: OldIdLookup,
    written: ReadonlyMap<string, string>,
    person: PersonLookup = () => null,
    files: FileLookup = noFiles,
  ): Promise<Prepared> {
    const cell = (column: string) => (r.cells[at.get(column) ?? -1] ?? '').trim();
    const oldId = cell(t.oldId);
    const out: Prepared = { blank: oldId === '', oldId, data: {}, problems: [], columnOf: new Map(), pending: new Set(), waiting: new Map(), unresolved: [], attached: [], skippedFiles: [], history: {} };
    if (out.blank) return out;
    if (oldId.length > 200) {
      out.problems.push({ row: r.row, column: t.oldId, message: `${t.oldId} is longer than 200 characters` });
      return out;
    }
    await this.readTargetFields(ctx, type, t, at, r, refs, out);
    for (const [fieldKey, ref] of Object.entries(t.refs)) {
      const f = type.fields.find((x) => x.key === fieldKey);
      if (!f?.referenceType) continue;
      if ('target' in ref) {
        const id = written.get(ref.target);
        if (id === 'pending') {
          out.pending.add(f.key);
          out.waiting.set(f.key, { target: ref.target });
        } else if (id) out.data[f.key] = id;
        continue;
      }
      out.columnOf.set(f.key, ref.column);
      const raw = cell(ref.column);
      if (raw === '') continue;
      const found = await lookup(f.referenceType, raw);
      if (found === 'pending') {
        out.pending.add(f.key);
        out.waiting.set(f.key, { record: `${f.referenceType}:${raw}` });
      } else if (found) out.data[f.key] = found;
      else out.problems.push({ row: r.row, column: ref.column, field: f.key, message: `${f.label}: nothing loaded has old id '${raw}'` });
    }
    for (const [fieldKey, p] of Object.entries(t.persons ?? {})) {
      const f = type.fields.find((x) => x.key === fieldKey);
      if (!f) continue;
      out.columnOf.set(f.key, p.column);
      const raw = cell(p.column);
      if (raw === '') continue;
      const found = person(raw);
      if (found === 'pending') {
        out.pending.add(f.key);
        out.waiting.set(f.key, { person: raw });
        continue;
      }
      if (found) out.data[f.key] = found;
      else if (p.onMissing === 'fail') out.problems.push({ row: r.row, column: p.column, field: f.key, message: `${f.label}: no person was loaded with legacy user id '${raw}'` });
      else out.unresolved.push({ column: p.column, oldId: raw });
    }
    for (const [fieldKey, m] of Object.entries(t.files ?? {})) {
      const f = type.fields.find((x) => x.key === fieldKey);
      if (!f) continue;
      out.columnOf.set(f.key, m.column);
      const raw = cell(m.column);
      if (raw === '') continue;
      const names = fileNames(raw, f, m);
      const found = await files(names.map((n) => n.toLowerCase()));
      const ids: string[] = [];
      for (const name of names) {
        const a = found.get(name.toLowerCase());
        const bad = (message: string) => out.problems.push({ row: r.row, column: m.column, field: f.key, message });
        if (!a) {
          if (m.onMissing === 'skip') out.skippedFiles.push({ column: m.column, name });
          else bad(`File '${name}' was not uploaded to this migration. Upload it, then check again.`);
          continue;
        }
        // A file a record already holds was checked when it was linked; one still free must fit this field.
        if (!a.linked) {
          const kind = kindOfMime(a.mime);
          if (a.uploadedBy !== ctx.actor.id) {
            bad(`File '${name}' was uploaded by another person; upload again`);
            continue;
          }
          if (f.accept?.length && (!kind || !f.accept.includes(kind))) {
            bad(`${f.label} accepts only ${f.accept.join(', ')} files`);
            continue;
          }
          if (f.maxSizeMb && a.size > f.maxSizeMb * MB) {
            bad(`${f.label} accepts files of at most ${f.maxSizeMb} MB`);
            continue;
          }
        }
        ids.push(a.fileId);
        out.attached.push({ fileId: a.fileId, size: a.size, linked: a.linked, name, column: m.column, field: f.key });
      }
      if (ids.length) out.data[f.key] = f.multiple ? ids : ids[0];
    }
    // Legacy dates and status: a value that is no date, or no status the mapping names, is a problem of the row.
    for (const which of ['createdAt', 'updatedAt'] as const) {
      const column = t.dates?.[which];
      const raw = column ? cell(column) : '';
      if (!column || !raw) continue;
      const stamp = parseStamp(raw);
      if (stamp === null) out.problems.push({ row: r.row, column, message: `${which === 'createdAt' ? 'Created date' : 'Updated date'} '${raw}' is not a date (use dd/mm/yyyy, yyyy-mm-dd or a date and time)` });
      else out.history[which] = stamp;
    }
    if (t.state) {
      const raw = cell(t.state.column);
      if (raw) {
        const to = stateOf(t.state.map, raw);
        if (to === undefined) out.problems.push({ row: r.row, column: t.state.column, message: `Status '${raw}' is not one of the statuses the mapping names` });
        else out.history.status = to;
      }
    }
    return out;
  }

  /** Parses a target's mapped columns and derived templates for one row into `out`. */
  private async readTargetFields(
    ctx: TenantContext,
    type: RecordTypeDef,
    t: MigrationTarget,
    at: Map<string, number>,
    r: CsvRow,
    refs: Map<string, Promise<string>>,
    out: Pick<Prepared, 'data' | 'problems' | 'columnOf'>,
  ): Promise<void> {
    const cell = (column: string) => (r.cells[at.get(column) ?? -1] ?? '').trim();
    for (const [fieldKey, column] of Object.entries(t.fields)) {
      const f = type.fields.find((x) => x.key === fieldKey);
      if (!f) continue;
      out.columnOf.set(f.key, column);
      const raw = transformValue(t.transforms?.[f.key], cell(column), t.defaults?.[f.key]);
      if (raw === '') continue;
      const parsed = await readCell(ctx, this.records, f, raw, refs);
      if ('error' in parsed) out.problems.push({ row: r.row, column, field: f.key, message: `${f.label} ${parsed.error}` });
      else out.data[f.key] = parsed.value;
    }
    for (const [fieldKey, d] of Object.entries(t.derived ?? {})) {
      const f = type.fields.find((x) => x.key === fieldKey);
      if (!f) continue;
      const used = placeholders(d.template);
      out.columnOf.set(f.key, used[0] ?? '');
      const raw = renderTemplate(d.template, (column) => (at.has(column) ? cell(column) : ''));
      if (raw === '') continue;
      const parsed = await readCell(ctx, this.records, f, raw, refs);
      if ('error' in parsed) out.problems.push({ row: r.row, column: used[0], field: f.key, message: `${f.label} ${parsed.error}` });
      else out.data[f.key] = parsed.value;
    }
    for (const [fieldKey, defaultValue] of Object.entries(t.defaults ?? {})) {
      if (fieldKey in t.fields || (t.derived && fieldKey in t.derived)) continue;
      const f = type.fields.find((x) => x.key === fieldKey);
      if (!f) continue;
      const raw = defaultValue.trim();
      if (raw === '') continue;
      const parsed = await readCell(ctx, this.records, f, raw, refs);
      if ('error' in parsed) out.problems.push({ row: r.row, field: f.key, message: `${f.label} ${parsed.error}` });
      else out.data[f.key] = parsed.value;
    }
  }

  /**
   * Field values from later files in the profile that target the same record types,
   * keyed by `type:oldId`. Allows an earlier file to create a record whose required
   * fields are spread across multiple files in the same group.
   */
  private async supplementaryData(
    ctx: TenantContext,
    laterSources: readonly SourceRow[],
    types: TypesByKey,
    targetTypes: ReadonlySet<string>,
    onlyOldIds?: ReadonlySet<string>,
  ): Promise<Map<string, Record<string, unknown>>> {
    const out = new Map<string, Record<string, unknown>>();
    const matching = laterSources.filter((s) => targetsOf(s.mapping).some((t) => targetTypes.has(t.type)));
    if (!matching.length) return out;
    const refs = new Map<string, Promise<string>>();
    for (const source of matching) {
      const { rows } = await this.read(ctx, source.file_id);
      const at = columnIndex(source);
      for (const t of targetsOf(source.mapping)) {
        if (!targetTypes.has(t.type)) continue;
        const type = types.get(t.type);
        if (!type) continue;
        const oldIdIdx = at.get(t.oldId) ?? -1;
        for (const r of rows) {
          const oldId = (r.cells[oldIdIdx] ?? '').trim();
          if (!oldId || oldId.length > 200) continue;
          if (onlyOldIds && !onlyOldIds.has(oldId)) continue;
          const parsed = { data: {} as Record<string, unknown>, problems: [] as CellProblem[], columnOf: new Map<string, string>() };
          await this.readTargetFields(ctx, type, t, at, r, refs, parsed);
          if (!Object.keys(parsed.data).length) continue;
          const key = `${t.type}:${oldId}`;
          const prev = out.get(key);
          out.set(key, prev ? { ...prev, ...parsed.data } : parsed.data);
        }
      }
    }
    return out;
  }

  /** The attachments a file's file columns name (only those), by lowercased path. Reads names, never contents. */
  private async attachmentsNamed(ctx: TenantContext, profileId: string, mapping: RecordsMapping, types: TypesByKey, rows: CsvRow[], at: Map<string, number>): Promise<Map<string, AttachmentInfo>> {
    const wanted = new Set<string>();
    for (const t of mapping.targets) {
      for (const [fieldKey, m] of Object.entries(t.files ?? {})) {
        const f = types.get(t.type)?.fields.find((x) => x.key === fieldKey);
        const i = at.get(m.column);
        if (!f || i === undefined) continue;
        for (const r of rows) for (const n of fileNames((r.cells[i] ?? '').trim(), f, m)) wanted.add(n.toLowerCase());
      }
    }
    const all = [...wanted];
    return this.tm.withTenant(
      ctx.tenantId,
      async (tx) => {
        const out = new Map<string, AttachmentInfo>();
        for (let i = 0; i < all.length; i += KEY_CHUNK) for (const [k, v] of await this.store.attachmentsByPath(tx, profileId, all.slice(i, i + KEY_CHUNK))) out.set(k, v);
        return out;
      },
      { readOnly: true },
    );
  }

  /** The records already loaded for the old ids a file names, by record type. */
  private async knownKeys(
    ctx: TenantContext,
    mapping: RecordsMapping,
    types: TypesByKey,
    rows: CsvRow[],
    at: Map<string, number>,
  ): Promise<Map<string, Map<string, { recordId: string; version: number }>>> {
    const wanted = new Map<string, Set<string>>();
    const want = (typeKey: string, column: string) => {
      const set = wanted.get(typeKey) ?? new Set<string>();
      wanted.set(typeKey, set);
      const i = at.get(column);
      if (i === undefined) return;
      for (const r of rows) {
        const v = (r.cells[i] ?? '').trim();
        if (v) set.add(v);
      }
    };
    for (const t of mapping.targets) {
      want(t.type, t.oldId);
      const type = types.get(t.type);
      for (const [fieldKey, ref] of Object.entries(t.refs)) {
        const refType = type?.fields.find((f) => f.key === fieldKey)?.referenceType;
        if ('column' in ref && refType) want(refType, ref.column);
      }
    }
    return this.tm.withTenant(
      ctx.tenantId,
      async (tx) => {
        const out = new Map<string, Map<string, { recordId: string; version: number }>>();
        for (const [typeKey, ids] of wanted) {
          const all = [...ids];
          const found = new Map<string, { recordId: string; version: number }>();
          for (let i = 0; i < all.length; i += KEY_CHUNK) for (const [k, v] of await this.store.keys(tx, typeKey, all.slice(i, i + KEY_CHUNK))) found.set(k, v);
          out.set(typeKey, found);
        }
        return out;
      },
      { readOnly: true },
    );
  }

  private async types(ctx: TenantContext): Promise<TypesByKey> {
    const list = await this.defs.list(ctx.tenantId, 'recordType');
    return new Map(list.map((d) => [d.key, d.body]));
  }

  /** A CSV as the columns it has, with a few samples each, and its row count; refused with no heading row, no rows, or too many. */
  private async csvColumns(ctx: TenantContext, fileId: string): Promise<{ columns: MigrationColumn[]; rowCount: number }> {
    const { header, rows } = await this.read(ctx, fileId);
    if (!header.length) throw validationFailed('The file has no heading row.');
    if (!rows.length) throw validationFailed('The file has no rows.');
    if (rows.length > MIGRATION_MAX_ROWS) throw validationFailed(`The file has ${rows.length} rows; at most ${MIGRATION_MAX_ROWS} can be loaded from one file. Split it into several files.`);
    const columns = header.map((c, i) => ({
      name: c,
      samples: rows
        .map((r) => (r.cells[i] ?? '').trim())
        .filter(Boolean)
        .slice(0, SAMPLES),
    }));
    return { columns, rowCount: rows.length };
  }

  /** The file's heading and data rows, read once and kept for the migration's later steps. */
  private async read(ctx: TenantContext, fileId: string): Promise<{ header: string[]; rows: CsvRow[] }> {
    const hit = this.parsed.get(fileId);
    if (hit) return hit;
    const { body } = await this.files.open(ctx, fileId);
    const chunks: Buffer[] = [];
    for await (const chunk of body) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const out = csvTable(this.csv.parseCsv(Buffer.concat(chunks).toString('utf8')));
    if (this.parsed.size >= 8) this.parsed.delete(this.parsed.keys().next().value!);
    this.parsed.set(fileId, out);
    return out;
  }

  private async load(ctx: TenantContext, id: string): Promise<ProfileRow> {
    demand(ctx.actor, MIGRATE);
    if (!UUID.test(id)) throw notFound('Migration not found.');
    const row = await this.tm.withTenant(ctx.tenantId, (tx) => this.store.profile(tx, id));
    if (!row) throw notFound('Migration not found.');
    return row;
  }

  /** A profile whose files, mappings and order may change: it is neither running nor done. */
  private async editable(ctx: TenantContext, id: string): Promise<ProfileRow> {
    const row = await this.notRunning(ctx, id);
    if (row.status === 'done') throw conflict(DONE_READ_ONLY);
    return row;
  }

  /** A profile that is not running: a done one may still be purged. */
  private async notRunning(ctx: TenantContext, id: string): Promise<ProfileRow> {
    const row = await this.load(ctx, id);
    if (row.status === 'running') throw conflict('This migration is running. Wait for it to finish or cancel it.');
    return row;
  }

  private async view(ctx: TenantContext, row: ProfileRow): Promise<ProfileView> {
    return this.tm.withTenant(
      ctx.tenantId,
      async (tx: Tx) => {
        const sources = await this.store.sources(tx, row.id);
        const counts = row.job_id ? await this.store.counts(tx, row.job_id) : null;
        const names = new Map(sources.map((s) => [s.id, s.file_name]));
        const recent = row.status === 'running' && row.job_id ? await this.store.recentFailed(tx, row.job_id, RECENT_FAILURES) : [];
        return {
          id: row.id,
          name: row.name,
          status: row.status,
          sources: sources.map((s) => ({
            id: s.id,
            fileName: s.file_name,
            columns: s.columns,
            rowCount: s.row_count,
            position: s.position,
            kind: isPeople(s.mapping) ? 'people' : 'records',
            mapping: s.mapping,
            purgedAt: s.purged_at ? iso(s.purged_at) : null,
            counts: counts ? (counts.get(s.id) ?? (s.mapping ? { created: 0, updated: 0, failed: 0 } : null)) : null,
          })),
          books: row.books ?? {},
          booksAppliedAt: row.books_applied_at ? iso(row.books_applied_at) : null,
          booksResult: row.books_result,
          check: checkResultOf(row),
          checkJobId: pendingOf(row),
          jobId: row.job_id,
          purgedAt: row.purged_at ? iso(row.purged_at) : null,
          attachments: await this.store.attachmentTotals(tx, row.id),
          recentFailures: recent.map((f) => ({ fileName: (f.sourceId && names.get(f.sourceId)) || '', message: f.message ?? '' })),
          createdAt: iso(row.created_at),
          updatedAt: iso(row.updated_at),
        };
      },
      { readOnly: true },
    );
  }
}

/** The names in a file cell: the whole cell for a field of one file, else split by the separator; trimmed, no blanks, each once ignoring case. */
function fileNames(raw: string, f: FieldDef, m: { separator?: string }): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of f.multiple ? raw.split(m.separator ?? ';') : [raw]) {
    const name = part.trim().replace(/\\/g, '/');
    if (name && !seen.has(name.toLowerCase())) {
      seen.add(name.toLowerCase());
      out.push(name);
    }
  }
  return out;
}

/**
 * The row's data with the fields copied through a reference that waits on a planned record filled from that
 * record, as the run's save copies them once it exists. A save copies only when the reference changes, so a
 * row that names the reference the planned record already holds copies nothing.
 */
function copyPlanned(
  type: RecordTypeDef,
  data: Record<string, unknown>,
  waiting: ReadonlyMap<string, Waiting>,
  previous: Record<string, unknown> | null,
  sourceOf: (w: Waiting) => Record<string, unknown> | undefined,
  standInOf: (w: Waiting) => string,
): Record<string, unknown> {
  let out = data;
  for (const f of type.fields) {
    if (!f.copyFrom) continue;
    const w = waiting.get(f.copyFrom.reference);
    if (!w || previous?.[f.copyFrom.reference] === standInOf(w)) continue;
    const source = sourceOf(w);
    if (!source) continue;
    if (out === data) out = { ...data };
    const v = source[f.copyFrom.field];
    if (v === undefined || v === null || v === '') delete out[f.key];
    else out[f.key] = v;
  }
  return out;
}

/** The unique values a record holds, as `type:field:value` compared as a save does (numbers by value, text ignoring case). */
function uniqueKeys(type: RecordTypeDef, data: Record<string, unknown>): [string, FieldDef][] {
  const out: [string, FieldDef][] = [];
  for (const f of type.fields) {
    const v = data[f.key];
    if (!f.unique || v === undefined || v === null || v === '') continue;
    out.push([`${type.key}:${f.key}:${f.type === 'number' ? String(Number(v)) : String(v).toLowerCase()}`, f]);
  }
  return out;
}

/** The unique fields whose value another record planned in the same check already holds. */
function sharedUnique(type: RecordTypeDef, data: Record<string, unknown>, recordKey: string, holders: ReadonlyMap<string, string>): FieldDef[] {
  return uniqueKeys(type, data)
    .filter(([k]) => holders.has(k) && holders.get(k) !== recordKey)
    .map(([, f]) => f);
}

/** An attachment's relative path as stored: slashes forward, at most 255 characters, no `..` part, not absolute. */
function attachmentPath(raw: string): string {
  const path = raw.replace(/\\/g, '/').trim();
  const refuse = (message: string) => validationFailed(message, [{ path: '/x-file-name', message }]);
  if (!path) throw refuse('Name the file with its path (the x-file-name header).');
  if (path.length > MIGRATION_MAX_PATH) throw refuse(`The path is longer than ${MIGRATION_MAX_PATH} characters.`);
  if (path.startsWith('/') || /^[a-z]:/i.test(path)) throw refuse('The path must be relative, such as photos/a.jpg.');
  if (path.split('/').includes('..')) throw refuse("The path cannot contain '..'.");
  if (/[\u0000-\u001f]/.test(path)) throw refuse('The path has characters that cannot be used.');
  if (path.endsWith('/')) throw refuse('The path must end with a file name.');
  return path;
}

const tooMany = () => validationFailed(`A migration can hold at most ${MIGRATION_MAX_ATTACHMENTS} attachments.`);
/** File names are compared ignoring case, as the database keeps them unique per migration. */
const sameFileName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const duplicateFile = (name: string) => conflict(`This migration already has a file named ${name}. Replace that file, or remove it first.`);
const duplicatePath = (path: string) => conflict(`This migration already has an attachment at ${path} (paths are compared ignoring case). Remove it first to replace it.`);

/** A purged file is gone from the store, so the migration cannot be checked or run until it is uploaded again. */
/** The job that is checking a profile, while its check runs; null otherwise. */
function pendingOf(row: Pick<ProfileRow, 'check_result'>): string | null {
  const c = row.check_result;
  return c && 'pending' in c ? c.pending : null;
}

/** The saved check of a profile; null while it has none or one is being made. */
function checkResultOf(row: Pick<ProfileRow, 'check_result'>): MigrationCheck | null {
  const c = row.check_result;
  if (!c || 'pending' in c) return null;
  // The long problem and warning lists are for the CSV only; the view keeps the first problems and the warning summaries.
  const { allProblems: _forCsv, allWarnings: _warningsForCsv, ...view } = c;
  return { ...view, warnings: c.warnings ?? [] };
}

/** The first problems go in the view, more are kept for the problems CSV. */
function addProblem(result: MigrationCheck, problem: MigrationProblem): void {
  if (result.problems.length < PROBLEMS_SHOWN) result.problems.push(problem);
  const all = (result.allProblems ??= []);
  if (all.length < PROBLEMS_STORED) all.push(problem);
}

/** A warning line for the CSV. It never blocks the run, and it is not one of the problems the view lists. */
function addWarning(result: MigrationCheck, problem: MigrationProblem): void {
  const all = (result.allWarnings ??= []);
  if (all.length < PROBLEMS_STORED) all.push({ ...problem, severity: 'warning' });
}

function assertReadable(sources: readonly SourceRow[]): void {
  const gone = sources.find((s) => s.purged_at);
  if (gone) throw conflict(`The file ${gone.file_name} was deleted when the migration data was purged. Remove it and upload it again to check or run this migration.`);
}

/** A people file needs both permissions: the migration one, and the one that creating people needs anywhere. */
function demandPeople(ctx: TenantContext): void {
  demand(ctx.actor, MIGRATE_PEOPLE);
  demand(ctx.actor, MEMBERS_MANAGE);
}

/**
 * A legacy date as an ISO timestamp. A date and time keeps its time (taken as UTC when it names no zone);
 * a date alone is midnight UTC, which keeps its calendar day in India. Null when the text is neither.
 */
function parseStamp(raw: string): string | null {
  const s = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(s)) {
    const text = s.replace(' ', 'T');
    const ms = Date.parse(/(Z|[+-]\d{2}:?\d{2})$/.test(text) ? text : `${text}Z`);
    return Number.isNaN(ms) ? null : new Date(ms).toISOString();
  }
  const day = parseDate(s);
  return day ? `${day}T00:00:00.000Z` : null;
}

/** A target that takes its status from a column needs the state permission, on top of the import permission of its type. */
function demandTarget(ctx: TenantContext, t: MigrationTarget): void {
  demand(ctx.actor, `record:${t.type}:import`);
  if (t.state) demand(ctx.actor, MIGRATE_STATE);
}

const ordering = (s: SourceRow): OrderedSource => ({ id: s.id, fileName: s.file_name, mapping: s.mapping });

/** Samples are hidden for sensitive and personal fields (a person field always counts as personal). */
const hidesSample = (f: FieldDef) => f.sensitive === true || f.personal === true || f.type === 'person';
/** Failed-row cells are hidden for sensitive fields only; the rest is how `failed.csv` lets an administrator fix the file. */
const hidesCell = (f: FieldDef) => f.sensitive === true;

/** Positions of the file's columns that fill a field for which `hides` is true. */
function columnsFilling(mapping: SourceMapping, columns: readonly MigrationColumn[], types: TypesByKey, hides: (f: FieldDef) => boolean): number[] {
  const out = new Set<number>();
  const spec = peopleOf(mapping);
  if (spec && hides === hidesSample) {
    // Names, emails and legacy ids are personal: their samples are hidden. Failed-row cells stay, as failed.csv needs them.
    const { oldId, email, name } = spec;
    for (const n of [oldId, email, name]) {
      const at = columns.findIndex((c) => c.name === n);
      if (at >= 0) out.add(at);
    }
  }
  for (const t of targetsOf(mapping)) {
    const fields = types.get(t.type)?.fields ?? [];
    for (const [fieldKey, column] of Object.entries(t.fields)) {
      const f = fields.find((x) => x.key === fieldKey);
      const at = columns.findIndex((c) => c.name === column);
      if (f && at >= 0 && hides(f)) out.add(at);
    }
    for (const [fieldKey, d] of Object.entries(t.derived ?? {})) {
      const f = fields.find((x) => x.key === fieldKey);
      if (f && hides(f)) for (const name of placeholders(d.template)) {
        const at = columns.findIndex((c) => c.name === name);
        if (at >= 0) out.add(at);
      }
    }
    for (const [fieldKey, p] of Object.entries(t.persons ?? {})) {
      const f = fields.find((x) => x.key === fieldKey);
      const at = columns.findIndex((c) => c.name === p.column);
      if (f && at >= 0 && hides(f)) out.add(at);
    }
    for (const [fieldKey, m] of Object.entries(t.files ?? {})) {
      const f = fields.find((x) => x.key === fieldKey);
      const at = columns.findIndex((c) => c.name === m.column);
      if (f && at >= 0 && hides(f)) out.add(at);
    }
  }
  return [...out];
}

/** The columns of a records file that hold legacy user ids. */
function personColumns(mapping: SourceMapping): string[] {
  return [...new Set(targetsOf(mapping).flatMap((t) => Object.values(t.persons ?? {}).map((p) => p.column)))];
}

const columnIndex = (s: SourceRow) => new Map(s.columns.map((c, i) => [c.name, i]));

const blankOldId = (row: number, t: MigrationTarget): CellProblem => ({ row, column: t.oldId, message: `${t.oldId} is empty; every row needs an old id` });

function sumCounts(counts: Map<string, SourceCounts>): SourceCounts {
  const out = { created: 0, updated: 0, failed: 0, warned: 0 };
  for (const c of counts.values()) {
    out.created += c.created;
    out.updated += c.updated;
    out.failed += c.failed;
    out.warned += c.warned ?? 0;
  }
  return out;
}

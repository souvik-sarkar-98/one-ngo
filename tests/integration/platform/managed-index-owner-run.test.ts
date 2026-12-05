import { createHash } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { MemoryLogger } from '@onengo/kernel/observability';
import type { Database, SqlExecutor, TransactionOptions } from '../../../packages/platform/src/infrastructure/postgres/db.js';
import { ownerCapabilities } from '../../../packages/platform/src/infrastructure/postgres/tenant-directory.js';
import { PATHS } from '../../../packages/platform/src/platform.js';
import { buildManagedIndexes, MANAGED_INDEX_FAILED_EXIT, managedIndexExitCode } from '../../../packages/platform/src/prepare-deployment.js';
import type { DefinitionBodies, DefinitionKind } from '../../../packages/platform/src/runtime/definitions/types.js';
import { createWorld, type TestWorld } from '../../support/platform/helpers.js';

let w: TestWorld;
beforeAll(async () => {
  w = await createWorld({ autoRunJobs: false });
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => w.close());

async function publish<K extends DefinitionKind>(tenant: string, kind: K, body: DefinitionBodies[K]): Promise<void> {
  await w.platform.definitions.saveDraft(w.as(tenant), kind, body);
  await w.platform.definitions.publish(w.as(tenant), kind, body.key);
}
const status = async (name: string) =>
  (await w.platform.db.asSystem((tx) => tx.query<{ status: string }>(`select status from managed_index where name = $1`, [name])))[0]?.status;
const managedIndexes = () =>
  w.platform.db.asSystem((tx) =>
    tx.query<{ name: string; valid: boolean; definition: string }>(
      `select c.relname as name, x.indisvalid as valid, pg_get_indexdef(c.oid) as definition
         from pg_index x join pg_class c on c.oid = x.indexrelid join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = current_schema() and c.relname like 'rx\\_%'`,
    ),
  );
/** How index-manager.ts named an index before 011: unique ones apart, and no expression version. */
const legacyName = (typeKey: string, field: string, cast: string, unique: boolean) =>
  `rx_${createHash('sha256').update(`${typeKey}|${field}|${cast}|${unique ? 'unique' : ''}`).digest('hex').slice(0, 20)}`;
const ownerRun = (logger = new MemoryLogger(), db: Database = w.platform.db) => buildManagedIndexes(db, logger, PATHS);

describe('the owner run of the managed indexes', () => {
  it('builds every pending index concurrently, rebuilds one an interrupted build left invalid, and does nothing the second time', async () => {
    await publish(w.ngoA, 'recordType', { key: 'gadget', label: 'Gadget', fields: [{ key: 'size', label: 'Size', type: 'number' }] });
    await publish(w.ngoA, 'listView', { key: 'gadgets', recordType: 'gadget', filters: ['size'] });
    await w.platform.records.create(w.as(w.ngoA), 'gadget', { size: 1 });
    await w.platform.records.create(w.as(w.ngoA), 'gadget', { size: 2 });
    const size = (await w.platform.indexes.plan(w.ngoA)).needed.find((n) => n.typeKey === 'gadget' && n.field === 'size')!;
    // A concurrent build that stops part way leaves its index behind, invalid.
    await expect(w.platform.db.exec(`create unique index concurrently ${size.name} on record (tenant_id) where type_key = 'gadget' and deleted_at is null`)).rejects.toThrow();
    expect((await managedIndexes()).find((i) => i.name === size.name)?.valid).toBe(false);

    const exec = vi.spyOn(w.platform.db, 'exec');
    const first = await ownerRun();
    expect(first).toMatchObject({ failed: [] });
    expect(first!.built).toContain(size.name);
    const statements = exec.mock.calls.map(([statement, options]) => ({ statement, options }));
    const creates = statements.filter((s) => s.statement.startsWith('create'));
    expect(creates).toHaveLength(first!.built.length);
    for (const create of creates) {
      expect(create.statement).toMatch(/^create index concurrently if not exists rx_[0-9a-f]{20} on record /);
      expect(create.options).toEqual({ lockTimeoutMs: 60_000 });
    }
    expect(statements.map((s) => s.statement)).toContain(`drop index if exists ${size.name}`);

    const built = await managedIndexes();
    expect(built.filter((i) => !i.valid)).toEqual([]);
    expect(built.find((i) => i.name === size.name)?.definition).toMatch(/^CREATE INDEX .*app_try_numeric/);
    for (const name of first!.built) expect(await status(name)).toBe('ready');

    exec.mockClear();
    expect(await ownerRun()).toEqual({ built: [], failed: [], dropped: [] });
    expect(exec).not.toHaveBeenCalled();
  });

  it('keeps an index from before 011 until the index now named for its field is ready, then drops it', async () => {
    await publish(w.ngoA, 'recordType', {
      key: 'meter',
      label: 'Meter',
      fields: [
        { key: 'reading', label: 'Reading', type: 'number' },
        { key: 'serial', label: 'Serial', type: 'text', unique: true },
      ],
    });
    await publish(w.ngoA, 'listView', { key: 'meters', recordType: 'meter', filters: ['reading'] });
    const numeric = legacyName('meter', 'reading', 'numeric', false);
    const unique = legacyName('meter', 'serial', 'lower', true);
    await w.platform.db.exec(`create index ${numeric} on record (tenant_id, ((data->>'reading')::numeric)) where type_key = 'meter' and deleted_at is null`);
    await w.platform.db.exec(`create unique index ${unique} on record (tenant_id, lower(data->>'serial')) where type_key = 'meter' and deleted_at is null`);
    await w.platform.db.asSystem(async (tx) => {
      await tx.query(`insert into managed_index (name, type_key, field, cast_as, kind, status) values ($1, 'meter', 'reading', 'numeric', 'filter', 'ready')`, [numeric]);
      await tx.query(`insert into managed_index (name, type_key, field, cast_as, kind, status) values ($1, 'meter', 'serial', 'text', 'unique', 'ready')`, [unique]);
    });
    const replacements = (await w.platform.indexes.plan(w.ngoA)).needed.filter((n) => n.typeKey === 'meter').map((n) => n.name);
    expect(replacements).toHaveLength(2);
    expect(replacements).not.toContain(numeric);
    expect(replacements).not.toContain(unique);

    // Maintenance registers the replacements as pending; nothing has built them yet.
    const early = await w.platform.indexes.maintain();
    expect(early.dropped).toEqual([]);
    for (const name of replacements) expect(await status(name)).toBe('pending');
    expect((await managedIndexes()).map((i) => i.name)).toEqual(expect.arrayContaining([numeric, unique]));

    const run = await ownerRun();
    expect(run!.built).toEqual(expect.arrayContaining(replacements));
    expect(run!.dropped.sort()).toEqual([numeric, unique].sort());
    const after = await managedIndexes();
    expect(after.map((i) => i.name)).not.toContain(numeric);
    expect(after.map((i) => i.name)).not.toContain(unique);
    for (const name of replacements) expect(after.find((i) => i.name === name)?.definition).toMatch(/^CREATE INDEX /);
    expect(await status(numeric)).toBeUndefined();
    expect(await status(unique)).toBeUndefined();
  });

  it('is refused under a login that does not own record, and reports that without failing the step', async () => {
    const serving = Object.assign(Object.create(w.platform.db), {
      asSystem: (fn: (tx: SqlExecutor) => Promise<unknown>, options?: TransactionOptions) =>
        w.platform.db.asSystem(async (tx) => {
          await tx.query('set local role ngo_main_system');
          return fn(tx);
        }, options),
    }) as Database;
    expect(await ownerCapabilities(w.platform.db).indexes.canBuild()).toBe(true);
    expect(await ownerCapabilities(serving).indexes.canBuild()).toBe(false);
    const logger = new MemoryLogger();
    const run = await ownerRun(logger, serving);
    expect(run).toBeUndefined();
    expect(logger.entries).toContainEqual(expect.objectContaining({ severity: 'ERROR', fields: { alert: 'index.build_failed' }, error: expect.stringMatching(/owner of record/) }));
    expect(managedIndexExitCode(run)).toBe(MANAGED_INDEX_FAILED_EXIT);
  });

  it('exits 3 from --managed-indexes-only when a build failed, and 0 once it built or there is nothing to do', async () => {
    expect(MANAGED_INDEX_FAILED_EXIT).toBe(3);
    await publish(w.ngoA, 'recordType', { key: 'valve', label: 'Valve', fields: [{ key: 'bar', label: 'Bar', type: 'number' }] });
    await publish(w.ngoA, 'listView', { key: 'valves', recordType: 'valve', filters: ['bar'] });
    const bar = (await w.platform.indexes.plan(w.ngoA)).needed.find((n) => n.typeKey === 'valve' && n.field === 'bar')!;
    const exec = w.platform.db.exec.bind(w.platform.db);
    vi.spyOn(w.platform.db, 'exec').mockImplementation((statement, options) =>
      statement.startsWith('create') ? Promise.reject(new Error('canceling statement due to lock timeout')) : exec(statement, options),
    );
    const logger = new MemoryLogger();
    const failed = await ownerRun(logger);
    expect(failed!.failed).toContain(bar.name);
    expect(logger.entries).toContainEqual(expect.objectContaining({ severity: 'ERROR', fields: expect.objectContaining({ alert: 'index.build_failed' }) }));
    expect(managedIndexExitCode(failed)).toBe(3);

    vi.restoreAllMocks();
    const built = await ownerRun();
    expect(built!.built).toContain(bar.name);
    expect(managedIndexExitCode(built)).toBe(0);
    expect(managedIndexExitCode(await ownerRun())).toBe(0);
  });

  it('fails the step only when the database cannot be reached', async () => {
    const unreachable = Object.assign(Object.create(w.platform.db), {
      asSystem: async () => {
        throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' });
      },
    }) as Database;
    await expect(ownerRun(new MemoryLogger(), unreachable)).rejects.toThrow(/ECONNREFUSED/);
  });
});

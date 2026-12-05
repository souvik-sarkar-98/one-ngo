import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { Database } from '../../../packages/platform/src/infrastructure/postgres/db.js';
import { pgManagedIndexes } from '../../../packages/platform/src/infrastructure/postgres/stores/owner/managed-indexes.js';
import { IndexManager, planIndexes } from '../../../packages/platform/src/runtime/definitions/index-manager.js';
import type { ManagedIndexes } from '../../../packages/platform/src/runtime/definitions/ports/managed-indexes.js';
import type { RecordTypeDef } from '../../../packages/platform/src/runtime/definitions/types.js';

const gadget: RecordTypeDef = { key: 'gadget', label: 'Gadget', fields: [{ key: 'size', label: 'Size', type: 'number', unique: true }] };
const legacyName = (typeKey: string, field: string, cast: string, unique: boolean) =>
  `rx_${createHash('sha256').update(`${typeKey}|${field}|${cast}|${unique ? 'unique' : ''}`).digest('hex').slice(0, 20)}`;

describe('managed index plan', () => {
  it('gives a unique field the same plain index a filter on it would use', () => {
    const { needed } = planIndexes([gadget], [{ key: 'gadgets', recordType: 'gadget', filters: ['size'] }], []);
    expect(needed).toHaveLength(1);
    expect(needed[0]).toMatchObject({ field: 'size', cast: 'numeric', kind: 'unique' });
  });

  it('names numeric indexes apart from the ones built before app_try_numeric, so they are rebuilt', () => {
    const [ix] = planIndexes([gadget], [], []).needed;
    expect(ix!.name).toMatch(/^rx_[0-9a-f]{20}$/);
    expect(ix!.name).not.toBe(legacyName('gadget', 'size', 'numeric', true));
    expect(ix!.name).not.toBe(legacyName('gadget', 'size', 'numeric', false));
    const text: RecordTypeDef = { key: 'gadget', label: 'Gadget', fields: [{ key: 'size', label: 'Size', type: 'text' }] };
    const [kept] = planIndexes([text], [{ key: 'gadgets', recordType: 'gadget', filters: ['size'] }], []).needed;
    expect(kept!.name).toBe(legacyName('gadget', 'size', 'text', false));
  });
});

describe('managed index builds', () => {
  function manager(runDdl: ManagedIndexes['runDdl']) {
    const indexes = {
      createStatement: vi.fn((ix: { name: string }, concurrently: boolean) => `create index ${concurrently ? 'concurrently ' : ''}if not exists ${ix.name}`),
      assertKey: () => undefined,
      markNeeded: vi.fn(async () => undefined),
      states: async () => [],
      registered: async () => [],
      canBuild: async () => true,
      markReady: vi.fn(async () => undefined),
      markFailed: vi.fn(async () => undefined),
      unneededFor: async () => [],
      forget: async () => undefined,
      readyAmong: async () => [],
      uniqueField: async () => undefined,
      isInvalid: async () => false,
      runDdl: vi.fn(runDdl),
    } satisfies ManagedIndexes;
    const defs = { list: async (_tenantId: string, kind: string) => (kind === 'recordType' ? [{ body: gadget }] : []) };
    const logger = { log: vi.fn() };
    return { indexes, logger, manager: new IndexManager(indexes, { activeIds: async () => [] }, defs as never, logger) };
  }

  it('marks an index failed when it cannot be built concurrently, and never builds it plainly', async () => {
    const { indexes, logger, manager: m } = manager(async (statement) => {
      if (statement.startsWith('create')) throw new Error('CREATE INDEX CONCURRENTLY cannot be executed from a function');
    });
    const result = await m.buildPending('20000000-0000-4000-8000-000000000002', 10);
    expect(result.failed).toHaveLength(1);
    expect(indexes.markFailed).toHaveBeenCalledWith(result.failed[0], expect.stringMatching(/concurrently/i));
    expect(indexes.markReady).not.toHaveBeenCalled();
    expect(indexes.createStatement).toHaveBeenCalledWith(expect.not.objectContaining({ unique: expect.anything() }), true);
    expect(indexes.createStatement).not.toHaveBeenCalledWith(expect.anything(), false);
    const statements = indexes.runDdl.mock.calls.map(([statement]) => statement);
    expect(statements.filter((s) => s.startsWith('create'))).toEqual([`create index concurrently if not exists ${result.failed[0]}`]);
    expect(logger.log).toHaveBeenCalledWith('WARNING', 'Could not build a managed index', expect.objectContaining({ index: result.failed[0] }), expect.any(Error));
  });

  it('marks an index ready after a concurrent build', async () => {
    const { indexes, manager: m } = manager(async () => undefined);
    const result = await m.buildPending('20000000-0000-4000-8000-000000000002', 10);
    expect(result.built).toHaveLength(1);
    expect(indexes.markReady).toHaveBeenCalledWith(result.built[0]);
  });
});

describe('managed index statements under a login that owns nothing', () => {
  function store() {
    const exec = vi.fn(async (_sql: string, _options?: { lockTimeoutMs?: number }) => {
      throw new Error('must be owner of table record');
    });
    const statements: string[] = [];
    const tx = {
      query: async () => [],
      queryWithRowCount: async (sql: string, params: unknown[] = []) => {
        statements.push([sql, ...params].join(' | '));
        return { rows: [] };
      },
    };
    const db = { exec, asSystem: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx) } as unknown as Database;
    return { exec, statements, indexes: pgManagedIndexes(db, async () => false, async () => false) };
  }

  it('refuses to build, rather than build through the owner function, which could only build plainly', async () => {
    const { exec, statements, indexes } = store();
    const create = indexes.createStatement({ name: `rx_${'a'.repeat(20)}`, typeKey: 'gadget', field: 'size', cast: 'numeric' }, true);
    expect(create).toBe(`create index concurrently if not exists rx_${'a'.repeat(20)} on record (tenant_id, app_try_numeric(data->>'size')) where type_key = 'gadget' and deleted_at is null`);
    await expect(indexes.runDdl(create)).rejects.toThrow(/owner role/);
    expect(exec).toHaveBeenCalledWith(create, { lockTimeoutMs: 60_000 });
    expect(statements).toEqual([]);
  });

  it('drops through the owner function, with the short lock timeout of a plain statement', async () => {
    const { exec, statements, indexes } = store();
    await indexes.runDdl(`drop index if exists rx_${'a'.repeat(20)}`);
    expect(exec).toHaveBeenCalledWith(`drop index if exists rx_${'a'.repeat(20)}`, { lockTimeoutMs: 5000 });
    expect(statements).toEqual(['set local lock_timeout = 5000', `select app_managed_index_ddl($1) | drop index if exists rx_${'a'.repeat(20)}`]);
  });
});

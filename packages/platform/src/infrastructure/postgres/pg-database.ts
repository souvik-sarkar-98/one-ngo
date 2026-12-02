import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes } from 'node:crypto';
import pg from 'pg';
import { JsonLogger } from '@onengo/kernel/observability';
import type { Logger } from '@onengo/kernel/ports';
import { assertUuid, TENANT_PREAMBLE, type Database, type ExecOptions, type SqlExecutor, type SqlResult, type TransactionOptions } from './db.js';
import fs from 'node:fs';

export interface PgDatabaseOptions {
  connectionString: string;
  /**
   * Optional login for tenant transactions: a member of `app_runtime` that owns
   * nothing. Unset, tenant transactions use `connectionString` too.
   */
  runtimeConnectionString?: string;
  /** Free hosted PostgreSQL tiers allow few connections; keep this small. Each pool gets this many. */
  maxConnections?: number;
  /** How long a request waits for a connection, from a full pool or a slow server, before it fails. Defaults to 30000 ms; 0 waits for ever. */
  connectionTimeoutMillis?: number;
  /** Where a pooled connection that fails while idle is reported. Defaults to JSON lines on stdout. */
  logger?: Logger;
  /** Schema to work in, for isolated test schemas. Defaults to the server's search path. */
  schema?: string;
  caCertificate?: string;
}

/** `DATABASE_URL`, e.g. postgres://postgres@localhost:5432/ngo. */
export function databaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const url = env.DATABASE_URL?.trim();
  if (!url) throw new Error('Set DATABASE_URL to a PostgreSQL database, e.g. postgres://postgres@localhost:5432/ngo.');
  return url;
}

/** `RUNTIME_DATABASE_URL`, the optional non-owner login for tenant traffic; undefined when unset. */
export function runtimeDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.RUNTIME_DATABASE_URL?.trim() || undefined;
}

/** Host, port and database of a connection string, without credentials. */
function describe(connectionString: string): string {
  try {
    const url = new URL(connectionString);
    return `${url.hostname}:${url.port || 5432}${url.pathname}`;
  } catch {
    return 'DATABASE_URL';
  }
}

/** Session settings shared by the pool and the short-lived migrator connection. */
export function pgSessionOptions(schema?: string): string {
  if (schema && !/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error('Invalid schema name.');
  return ['-c TimeZone=UTC', ...(schema ? [`-c search_path=${schema},public`] : [])].join(' ');
}

const COUNTED_COMMANDS = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE']);

/** Retention removes a key only after at least a day without a refresh (app_purge_tenant_bind_keys). */
const BIND_KEY_REFRESH_MS = 3_600_000;

const ISOLATION_LEVELS = new Set(['read committed', 'repeatable read', 'serializable']);

function beginStatement({ isolation, readOnly }: TransactionOptions = {}): string {
  if (isolation !== undefined && !ISOLATION_LEVELS.has(isolation)) throw new Error('Invalid isolation level.');
  const modes = [...(isolation ? [`isolation level ${isolation}`] : []), ...(readOnly ? ['read only'] : [])];
  return modes.length ? `begin ${modes.join(', ')}` : 'begin';
}

interface RuntimeRole {
  login: string;
  superuser: boolean;
  bypassRls: boolean;
  runtimeMember: boolean;
}

/**
 * Why the tenant login must not serve tenant traffic, or null when it may: it
 * must be a member of `app_runtime` and neither a superuser, nor able to bypass
 * row-level security, nor the owner (or a member of the owner).
 */
export function runtimeRoleProblem(role: RuntimeRole, owner: string, ownsOrActsAsOwner: boolean): string | null {
  if (role.superuser) return `the runtime login ${role.login} is a superuser`;
  if (role.bypassRls) return `the runtime login ${role.login} bypasses row-level security`;
  if (role.login === owner || ownsOrActsAsOwner) return `the runtime login ${role.login} is, or acts as, the owner ${owner}`;
  if (!role.runtimeMember) return `the runtime login ${role.login} is not a member of app_runtime (grant app_runtime to ${role.login})`;
  return null;
}

/** node-postgres adapter for local and hosted PostgreSQL (Supabase, Neon, Cloud SQL). */
/**
 * The owner transaction a unit of work runs in, and the organisation bound to it. Owner statements and organisation
 * statements made inside `unit` share this one transaction, so they all commit or none do.
 */
interface OpenUnit {
  db: PgDatabase;
  tx: SqlExecutor;
  bound?: { tenantId: string; ready: Promise<void> };
}
const openUnit = new AsyncLocalStorage<OpenUnit>();

/**
 * One connection runs one statement at a time. Callers may start several reads in parallel inside a unit; this queues
 * them on the unit's single transaction rather than handing the driver concurrent queries on one client.
 */
function oneAtATime(tx: SqlExecutor): SqlExecutor {
  let last: Promise<unknown> = Promise.resolve();
  const next = <R>(run: () => Promise<R>): Promise<R> => {
    const result = last.then(run, run);
    last = result.catch(() => undefined);
    return result;
  };
  return {
    query: (sql, params) => next(() => tx.query(sql, params)),
    queryWithRowCount: (sql, params) => next(() => tx.queryWithRowCount(sql, params)),
  };
}

export class PgDatabase implements Database {
  private readonly pool: pg.Pool;
  /** Tenant transactions; the owner pool unless a runtime login is configured. */
  private readonly runtimePool: pg.Pool;
  private readonly target: { connectionString: string; schema?: string };
  /** Presented to app_bind_tenant; only its hash is stored, by the owner (001_core.sql). */
  private readonly bindKey = randomBytes(32).toString('hex');
  private bindKeyRegistered: Promise<void> | undefined;
  private bindKeyRefreshedAt = 0;

  /** Opens the pool and checks the server answers, so a stopped server fails at start-up with a clear message. */
  static async connect(options: PgDatabaseOptions): Promise<PgDatabase> {
    const db = new PgDatabase(options);
    try {
      await db.one(db.pool, 'select 1');
    } catch (error) {
      await db.close().catch(() => undefined);
      const reason = error instanceof Error ? error.message || (error as { code?: string }).code || error.name : String(error);
      throw new Error(`Cannot reach PostgreSQL at ${describe(options.connectionString)} (${reason}). Start PostgreSQL (npm run dev does) or fix DATABASE_URL.`, {
        cause: error,
      });
    }
    if (options.runtimeConnectionString) {
      try {
        await db.assertRuntimeRole();
      } catch (error) {
        await db.close().catch(() => undefined);
        throw error;
      }
    }
    return db;
  }

  constructor(options: PgDatabaseOptions) {
    this.target = { connectionString: options.connectionString, schema: options.schema };
    const logger = options.logger ?? new JsonLogger();
    const pool = (connectionString: string, name: string) => {
      const created = new pg.Pool({
        connectionString,
        max: options.maxConnections ?? 3,
        idleTimeoutMillis: 10_000,
        connectionTimeoutMillis: options.connectionTimeoutMillis ?? 30_000,
        // Day boundaries (date filters, fiscal periods) are UTC as on hosted PostgreSQL, whatever the server's own zone.
        options: pgSessionOptions(options.schema),
        // SSL is enabled only when a certificate is present in the env var
        ...(options.caCertificate ? { ssl: { ca: options.caCertificate, rejectUnauthorized: true } } : {}),
      });
      // node-postgres reports an idle connection that drops here; with no listener the error would end the process.
      created.on('error', (error) => logger.log('WARNING', 'An idle database connection failed', { pool: name }, error));
      return created;
    };
    this.pool = pool(options.connectionString, 'system');
    this.runtimePool = options.runtimeConnectionString ? pool(options.runtimeConnectionString, 'runtime') : this.pool;
  }

  /** Whether tenant transactions use a separate runtime login. */
  get separateRuntimeLogin(): boolean {
    return this.runtimePool !== this.pool;
  }

  /** Refuses a runtime login that could defeat row-level security (S4-14). */
  async assertRuntimeRole(): Promise<void> {
    const [role] = (
      await this.one<RuntimeRole>(
        this.runtimePool,
        `select current_user::text as login, r.rolsuper as superuser, r.rolbypassrls as "bypassRls",
                case when exists (select 1 from pg_roles a where a.rolname = 'app_runtime') then pg_has_role(current_user, 'app_runtime', 'member') else false end as "runtimeMember"
           from pg_roles r where r.rolname = current_user`,
      )
    ).rows;
    const [owner] = (
      await this.one<{ owner: string; acts: boolean }>(
        this.pool,
        `select current_user::text as owner, pg_has_role($1::name, current_user, 'member') as acts`,
        [role!.login],
      )
    ).rows;
    const problem = runtimeRoleProblem(role!, owner!.owner, owner!.acts);
    if (problem) throw new Error(`Refusing RUNTIME_DATABASE_URL: ${problem}.`);
  }

  migratorTarget() {
    return this.target;
  }

  /** One pool connection for the migrator, released afterwards. No second connection. */
  async withMigratorClient<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    // A lost connection already fails the running query; unheard, its socket error would also end the process.
    let lost: Error | undefined;
    const onError = (error: Error) => {
      lost = error;
    };
    client.on('error', onError);
    try {
      return await fn(client);
    } finally {
      client.removeListener('error', onError);
      client.release(lost);
    }
  }

  async withTenant<T>(tenantId: string, fn: (tx: SqlExecutor) => Promise<T>, options?: TransactionOptions): Promise<T> {
    assertUuid(tenantId, 'tenantId');
    const open = openUnit.getStore();
    if (open) return this.withTenantInUnit(open, tenantId, fn, options);
    await this.registerBindKey();
    let keyRefused = false;
    const run = () =>
      this.transaction(
        this.runtimePool,
        async (tx) => {
          await tx.query(TENANT_PREAMBLE[0]);
          await tx.query(TENANT_PREAMBLE[1], [tenantId, this.bindKey]).catch((error: unknown) => {
            keyRefused = (error as { code?: string }).code === '42501';
            throw error;
          });
          return fn(tx);
        },
        options,
      );
    try {
      return await run();
    } catch (error) {
      // Nothing ran before the bind, so a key retention removed is registered again and the transaction retried once.
      if (!keyRefused) throw error;
      keyRefused = false;
      await this.registerBindKey(true);
      return run();
    }
  }

  asSystem<T>(fn: (tx: SqlExecutor) => Promise<T>, options?: TransactionOptions): Promise<T> {
    return this.transaction(this.pool, fn, options);
  }

  /**
   * Runs `fn` as one owner transaction. Owner statements and organisation (`withTenant`) statements made inside it share
   * that transaction, so they all commit or none do. Used where one request changes several things for one organisation.
   * A failure anywhere rolls the whole unit back. A unit cannot be nested in another; it joins the one already open.
   */
  unit<T>(fn: () => Promise<T>): Promise<T> {
    if (openUnit.getStore()) return fn();
    return this.transaction(this.pool, (tx) => openUnit.run({ db: this, tx: oneAtATime(tx) }, fn));
  }

  /** An organisation's statements inside a unit: bound once to the unit's transaction, and run there as the owner. */
  private async withTenantInUnit<T>(open: OpenUnit, tenantId: string, fn: (tx: SqlExecutor) => Promise<T>, options?: TransactionOptions): Promise<T> {
    if (open.db !== this) throw new Error('A unit belongs to another database connection.');
    if (options?.isolation || options?.readOnly) throw new Error('A unit keeps the isolation it was opened with.');
    if (!open.bound) {
      const ready = (async () => {
        await this.registerBindKey();
        // Binding seals the organisation for this transaction only. The owner runs the statements; each one is limited to this
        // organisation by app_tenant(), as the runtime role's row-level security is.
        await open.tx.query(TENANT_PREAMBLE[1], [tenantId, this.bindKey]);
      })();
      open.bound = { tenantId, ready };
    }
    if (open.bound.tenantId !== tenantId) throw new Error('A unit can work for one organisation only.');
    await open.bound.ready;
    return fn(open.tx);
  }

  async exec(sql: string, { lockTimeoutMs }: ExecOptions = {}): Promise<void> {
    if (lockTimeoutMs === undefined) {
      await this.one(this.pool, sql);
      return;
    }
    if (!Number.isInteger(lockTimeoutMs) || lockTimeoutMs < 0) throw new Error('Invalid lock timeout.');
    const client = await this.pool.connect();
    let broken: Error | undefined;
    try {
      await client.query(`set lock_timeout = ${lockTimeoutMs}`);
      await client.query(sql);
    } finally {
      // The setting stays with the connection; one that cannot drop it is closed rather than handed to the next caller.
      await client.query('reset lock_timeout').catch((error: Error) => {
        broken = error;
      });
      client.release(broken);
    }
  }

  async close(): Promise<void> {
    if (this.bindKeyRegistered) {
      await this.bindKeyRegistered
        .then(() => this.one(this.pool, 'select app_unregister_tenant_bind_key($1)', [this.bindKeyHash()]))
        .catch(() => undefined);
    }
    await this.pool.end();
    if (this.runtimePool !== this.pool) await this.runtimePool.end();
  }

  private bindKeyHash(): string {
    return createHash('sha256').update(this.bindKey, 'utf8').digest('hex');
  }

  /**
   * The control role registers this process's key without direct table access, and refreshes it while the process
   * serves, so retention can tell a live key from one a stopped process left (012_short_lived_data.sql).
   */
  private registerBindKey(force = false): Promise<void> {
    if (this.bindKeyRegistered && !force && performance.now() - this.bindKeyRefreshedAt < BIND_KEY_REFRESH_MS) return this.bindKeyRegistered;
    this.bindKeyRefreshedAt = performance.now();
    const registered: Promise<void> = this.one(this.pool, 'select app_refresh_tenant_bind_key($1)', [this.bindKeyHash()]).then(
      () => undefined,
      (error: unknown) => {
        if (this.bindKeyRegistered === registered) this.bindKeyRegistered = undefined;
        throw error;
      },
    );
    this.bindKeyRegistered = registered;
    return registered;
  }

  private one<R extends pg.QueryResultRow = pg.QueryResultRow>(pool: pg.Pool, sql: string, params: unknown[] = []): Promise<pg.QueryResult<R>> {
    return pool.query<R>(sql, params);
  }

  private async transaction<T>(pool: pg.Pool, fn: (tx: SqlExecutor) => Promise<T>, options?: TransactionOptions): Promise<T> {
    const open = openUnit.getStore();
    if (open && open.db === this && pool === this.pool) {
      // Inside a unit, owner statements join its transaction rather than opening another one.
      if (options?.isolation || options?.readOnly) throw new Error('A unit keeps the isolation it was opened with.');
      return fn(open.tx);
    }
    const begin = beginStatement(options);
    const client = await pool.connect();
    const run = async <R>(sql: string, params: unknown[] = []): Promise<SqlResult<R>> => {
      const result = await client.query(sql, params);
      const counted = COUNTED_COMMANDS.has(result.command) && result.rowCount !== null;
      return { rows: result.rows as R[], affectedRows: counted ? (result.rowCount as number) : undefined };
    };
    const tx: SqlExecutor = {
      async query<R>(sql: string, params?: unknown[]) {
        return (await run<R>(sql, params)).rows;
      },
      queryWithRowCount: run,
    };
    let broken: Error | undefined;
    try {
      await client.query(begin);
      const value = await fn(tx);
      await client.query('commit');
      return value;
    } catch (error) {
      // A connection that cannot roll back is destroyed, not reused; the caller still sees the first error.
      await client.query('rollback').catch((rollbackError: Error) => {
        broken = rollbackError;
      });
      throw error;
    } finally {
      client.release(broken);
    }
  }
}

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { typed } from '../../../packages/platform/src/infrastructure/postgres/kysely.js';
import { allowLongRunning, LONG_RUNNING } from '../../../packages/platform/src/infrastructure/postgres/long-running.js';
import { postgresPrivacyStore } from '../../../packages/platform/src/infrastructure/postgres/stores/privacy-store.js';
import { asTx } from '../../../packages/platform/src/infrastructure/postgres/tx.js';
import type { SqlExecutor } from '../../../packages/platform/src/infrastructure/postgres/db.js';
import { createWorld, type TestWorld } from '../../support/platform/helpers.js';

const limits = async (tx: SqlExecutor) => {
  const [row] = await tx.query<{ statement: string; idle: string }>(
    `select current_setting('statement_timeout') as statement, current_setting('idle_in_transaction_session_timeout') as idle`,
  );
  return row!;
};

describe('long-running system work', () => {
  let w: TestWorld;
  beforeAll(async () => {
    w = await createWorld({ autoRunJobs: false });
  });
  afterAll(async () => {
    await w.close();
  });

  it('raises both limits for the open transaction only', async () => {
    const before = await w.platform.db.asSystem(limits);
    expect(before).not.toEqual({ statement: '10min', idle: '10min' });
    const inside = await w.platform.db.asSystem(async (tx) => {
      // A short limit stands in for the serving login's; the raised one must win for the rest of the transaction.
      await tx.query(`select set_config('statement_timeout', '100', true)`);
      await allowLongRunning(typed(tx), LONG_RUNNING.export);
      await tx.query(`select pg_sleep(0.3)`);
      return limits(tx);
    }, { isolation: 'repeatable read', readOnly: true });
    expect(inside).toEqual({ statement: '10min', idle: '10min' });
    expect(await w.platform.db.asSystem(limits)).toEqual(before);
  });

  it('keeps the raised statement limit through the switch to the tenant role, and leaves the idle limit alone', async () => {
    const before = await w.platform.db.withTenant(w.ngoA, limits);
    const inside = await w.platform.db.withTenant(w.ngoA, async (tx) => {
      await postgresPrivacyStore().allowLongErasure(asTx(tx));
      return limits(tx);
    });
    expect(inside).toEqual({ statement: '10min', idle: before.idle });
    expect(await w.platform.db.withTenant(w.ngoA, limits)).toEqual(before);
  });

  it('reverts after a rollback too', async () => {
    const before = await w.platform.db.asSystem(limits);
    await expect(
      w.platform.db.asSystem(async (tx) => {
        await allowLongRunning(typed(tx), LONG_RUNNING.retention);
        expect((await limits(tx)).statement).toBe('5min');
        throw new Error('rolled back');
      }),
    ).rejects.toThrow('rolled back');
    expect(await w.platform.db.asSystem(limits)).toEqual(before);
  });

  it('refuses a limit that is not a positive whole number of milliseconds', async () => {
    await expect(w.platform.db.asSystem((tx) => allowLongRunning(typed(tx), { statementMs: 0 }))).rejects.toThrow('Invalid time limit.');
    await expect(w.platform.db.asSystem((tx) => allowLongRunning(typed(tx), { statementMs: 1000, idleMs: 1.5 }))).rejects.toThrow('Invalid time limit.');
  });
});

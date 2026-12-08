import { describe, expect, it } from 'vitest';
import { ReportSchedules } from '../../../packages/platform/src/application/reports/report-schedule.js';
import type { RecordTypeDef, ReportDef } from '../../../packages/platform/src/runtime/definitions/types.js';

/** A report that runs every Saturday at 04:00 UTC, for last month's dates. */
const report = (over: Partial<ReportDef> = {}): ReportDef => ({
  key: 'donationSummary',
  label: 'Donation summary',
  parameters: [
    { key: 'from', label: 'From', type: 'date', required: true },
    { key: 'to', label: 'To', type: 'date', required: true },
  ],
  datasets: [{ key: 'rows', source: 'query', recordType: 'donation', fields: ['amount'] }],
  outputs: { excel: { sheets: [{ dataset: 'rows' }] } },
  schedule: {
    cron: '0 4 * * 6',
    params: { from: "'2026-11-01'", to: "'2026-11-30'" },
    to: { roles: ['treasurer'] },
    template: 'reportReady',
  },
  ...over,
});

/** Record types the report reads: a donation that refers to a donor. */
const types: Record<string, RecordTypeDef> = {
  donation: {
    key: 'donation',
    label: 'Donation',
    fields: [
      { key: 'amount', label: 'Amount', type: 'money' },
      { key: 'donor', label: 'Donor', type: 'reference', referenceType: 'donor' },
    ],
  } as RecordTypeDef,
};

const SATURDAY_0500 = new Date('2026-12-05T05:00:00Z');

function harness(defs: ReportDef[], state = new Map<string, Date>(), failWith?: string) {
  const publishCalls: { tenantId: string; key: string; raw: unknown; actor: { id: string; roles: string[]; permissions: string[] } }[] = [];
  const notifications: { tenantId: string; input: Record<string, unknown> }[] = [];
  const audits: Record<string, unknown>[] = [];
  const tm = { withTenant: async (_id: string, run: (tx: never) => Promise<unknown>) => run({} as never) };
  const store = {
    state: async (_tx: never, key: string) =>
      state.has(key) ? { last_run_at: state.get(key)!, pending_due_at: null, cursor_created_at: null, cursor_id: null } : undefined,
    saveState: async (_tx: never, key: string, change: { lastRunAt?: Date }) => {
      if (change.lastRunAt) state.set(key, change.lastRunAt);
    },
  };
  const reports = {
    publish: async (ctx: { tenantId: string; actor: { id: string; roles: string[]; permissions: string[] } }, key: string, raw: unknown) => {
      publishCalls.push({ tenantId: ctx.tenantId, key, raw, actor: ctx.actor });
      if (failWith) throw new Error(failWith);
      return { id: 'p1', title: 'Donation summary, 2026-11-01 to 2026-11-30', format: 'excel' as const };
    },
  };
  const notify = {
    notify: async (tenantId: string, input: Record<string, unknown>) => {
      notifications.push({ tenantId, input });
      return 1;
    },
  };
  const audit = {
    audit: async (_tx: never, input: Record<string, unknown>) => {
      audits.push(input);
    },
    event: async () => undefined,
  };
  const defsReader = {
    list: async (_tenantId: string, kind: string) => (kind === 'report' ? defs.map((body) => ({ key: body.key, body })) : []),
    get: async (_tenantId: string, kind: string, key: string) => (kind === 'recordType' && types[key] ? { key, body: types[key] } : undefined),
  };
  const schedules = new ReportSchedules(
    tm as never,
    store as never,
    { activeIds: async () => ['t1'] },
    defsReader as never,
    reports as never,
    notify as never,
    audit as never,
    'https://ngo.example',
  );
  return { schedules, state, publishCalls, notifications, audits };
}

describe('report schedules', () => {
  it('starts the clock on first sighting and runs nothing', async () => {
    const h = harness([report()]);
    const result = await h.schedules.tick(SATURDAY_0500);
    expect(result).toEqual({ published: 0, failed: 0 });
    expect(h.publishCalls).toEqual([]);
    expect(h.state.get('report:donationSummary')).toEqual(SATURDAY_0500);
  });

  it('publishes and tells the recipients once a run falls due', async () => {
    const h = harness([report()], new Map([['report:donationSummary', new Date('2026-11-28T04:05:00Z')]]));
    const result = await h.schedules.tick(SATURDAY_0500);
    expect(result).toEqual({ published: 1, failed: 0 });
    expect(h.publishCalls).toHaveLength(1);
    expect(h.publishCalls[0]).toMatchObject({
      tenantId: 't1',
      key: 'donationSummary',
      raw: { params: { from: '2026-11-01', to: '2026-11-30' } },
    });
    expect(h.publishCalls[0]!.actor.id).toMatch(/^system:/);
    expect(h.notifications).toHaveLength(1);
    expect(h.notifications[0]).toMatchObject({
      tenantId: 't1',
      input: {
        template: 'reportReady',
        to: { roles: ['treasurer'] },
        scope: {
          report: {
            id: 'p1',
            title: 'Donation summary, 2026-11-01 to 2026-11-30',
            label: 'Donation summary',
            format: 'excel',
            generatedAt: SATURDAY_0500.toISOString(),
            link: 'https://ngo.example/reports/donationSummary?published=p1',
          },
        },
      },
    });
  });

  it('runs as the audience with its run permission and read access to the records it reads, and nothing more', async () => {
    const h = harness(
      [report({ audience: ['treasurer'], datasets: [{ key: 'rows', source: 'query', recordType: 'donation', fields: ['amount'], related: [{ field: 'donor', fields: ['name'] }] }] })],
      new Map([['report:donationSummary', new Date('2026-11-28T04:05:00Z')]]),
    );
    await h.schedules.tick(SATURDAY_0500);
    const actor = h.publishCalls[0]!.actor;
    expect(actor.roles).toEqual(['treasurer']);
    expect(actor.permissions).toEqual(['report:donationSummary:run', 'record:donation:read', 'record:donor:read']);
    expect(actor.permissions).not.toContain('*');
    expect(actor.permissions.some((p) => p.endsWith(':read:all') || p.includes('field'))).toBe(false);
  });

  it('reads no record types for a report over ledger balances alone', async () => {
    const h = harness(
      [report({ datasets: [{ key: 'cash', source: 'ledger', accounts: ['1000'] }] })],
      new Map([['report:donationSummary', new Date('2026-11-28T04:05:00Z')]]),
    );
    await h.schedules.tick(SATURDAY_0500);
    expect(h.publishCalls[0]!.actor.permissions).toEqual(['report:donationSummary:run']);
    expect(h.publishCalls[0]!.actor.roles).toEqual([]);
  });

  it('does not run again before the next due time', async () => {
    const h = harness([report()], new Map([['report:donationSummary', new Date('2026-12-05T04:30:00Z')]]));
    expect(await h.schedules.tick(SATURDAY_0500)).toEqual({ published: 0, failed: 0 });
    expect(h.publishCalls).toEqual([]);
  });

  it('runs once for each due time, however many ticks follow', async () => {
    const h = harness([report()], new Map([['report:donationSummary', new Date('2026-11-28T04:05:00Z')]]));
    await h.schedules.tick(SATURDAY_0500);
    await h.schedules.tick(new Date('2026-12-05T05:05:00Z'));
    await h.schedules.tick(new Date('2026-12-05T05:10:00Z'));
    expect(h.publishCalls).toHaveLength(1);
  });

  it('does not replay runs missed while the schedule was down', async () => {
    // Last ran on November 7. Runs were due on 14 November through 12 December; only the latest one runs.
    const h = harness([report()], new Map([['report:donationSummary', new Date('2026-11-07T04:05:00Z')]]));
    await h.schedules.tick(new Date('2026-12-12T05:00:00Z'));
    expect(h.publishCalls).toHaveLength(1);
  });

  it('audits a run the platform refuses, and does not retry it on the next tick', async () => {
    const h = harness([report()], new Map([['report:donationSummary', new Date('2026-11-28T04:05:00Z')]]), 'from must be a date');
    expect(await h.schedules.tick(SATURDAY_0500)).toEqual({ published: 0, failed: 1 });
    expect(h.notifications).toEqual([]);
    expect(h.audits).toEqual([
      expect.objectContaining({ action: 'reports.schedule.failed', entity: 'report:donationSummary', after: { reason: 'from must be a date' } }),
    ]);
    await h.schedules.tick(new Date('2026-12-05T05:05:00Z'));
    expect(h.publishCalls).toHaveLength(1);
  });

  it('ignores reports without a schedule', async () => {
    const h = harness([report({ schedule: undefined })]);
    expect(await h.schedules.tick(SATURDAY_0500)).toEqual({ published: 0, failed: 0 });
    expect(h.state.size).toBe(0);
  });
});

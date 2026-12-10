import type { AuditTrail } from '../../domain/ports/audit-trail.js';
import type { TenantContext } from '../../domain/ports/tenant-context.js';
import type { Actor } from '../../shared/actor.js';
import type { TransactionManager } from '../../domain/ports/transaction.js';
import { systemActor } from '../../domain/system-actor.js';
import type { AutomationStore } from '../../runtime/automation/ports/automation-store.js';
import type { NotifyInput } from '../../runtime/automation/ports/automation-collaborators.js';
import { parseCron } from '../../runtime/definitions/cron.js';
import type { DefinitionReader } from '../../runtime/definitions/ports/definition-reader.js';
import type { ReportDef, ReportSchedule } from '../../runtime/definitions/types.js';
import { compileExpression } from '../../runtime/expressions/expression.js';
import type { ReportService } from './report-service.js';

/**
 * The schedule's place in `automation_state`. Automation keys cannot hold a colon,
 * so a report's row never collides with an automation's.
 */
const stateKey = (reportKey: string) => `report:${reportKey}`;

export interface ReportScheduleResult {
  published: number;
  failed: number;
}

type Outcome = 'idle' | 'published' | 'failed';

/**
 * Publishes the reports whose schedules have fallen due, then tells their recipients.
 * Runs inside the scheduler tick. A run that fails is audited and not retried until
 * its next due time, so one broken report cannot repeat on every tick.
 */
export class ReportSchedules {
  constructor(
    private readonly tm: TransactionManager,
    private readonly store: Pick<AutomationStore, 'state' | 'saveState'>,
    private readonly tenants: { activeIds(): Promise<string[]> },
    private readonly defs: DefinitionReader,
    private readonly reports: Pick<ReportService, 'publish'>,
    private readonly notifications: { notify(tenantId: string, input: NotifyInput): Promise<unknown> },
    private readonly audit: AuditTrail,
    /** The public address the platform is served from, so the link in a message opens the file. */
    private readonly publicBase: string,
  ) {}

  async tick(now = new Date()): Promise<ReportScheduleResult> {
    const result: ReportScheduleResult = { published: 0, failed: 0 };
    for (const tenantId of await this.tenants.activeIds()) {
      for (const report of await this.defs.list(tenantId, 'report')) {
        if (!report.body.schedule) continue;
        const outcome = await this.tickOne(tenantId, report.body, now);
        if (outcome === 'published') result.published++;
        if (outcome === 'failed') result.failed++;
      }
    }
    return result;
  }

  private async tickOne(tenantId: string, def: ReportDef, now: Date): Promise<Outcome> {
    const schedule = def.schedule!;
    const key = stateKey(def.key);
    const state = await this.tm.withTenant(tenantId, (tx) => this.store.state(tx, key));
    if (!state) {
      // First sighting: the clock starts now, so a schedule published long ago does not replay its past runs.
      await this.save(tenantId, key, now);
      return 'idle';
    }
    const due = parseCron(schedule.cron).lastDueBetween(new Date(state.last_run_at ?? now), now);
    if (!due) return 'idle';
    // Saved before the run: a run that is slow or interrupted is not started twice.
    await this.save(tenantId, key, now);
    return this.run(tenantId, def, schedule, now);
  }

  private async run(tenantId: string, def: ReportDef, schedule: ReportSchedule, now: Date): Promise<Outcome> {
    const ctx: TenantContext = { tenantId, actor: await this.runnerOf(tenantId, def) };
    try {
      const params = Object.fromEntries(Object.entries(schedule.params ?? {}).map(([k, source]) => [k, compileExpression(source).evaluate({})]));
      const published = await this.reports.publish(ctx, def.key, { params });
      await this.notifications.notify(tenantId, {
        template: schedule.template,
        to: schedule.to,
        channels: schedule.channels,
        scope: {
          report: {
            id: published.id,
            title: published.title,
            label: def.label,
            format: published.format,
            generatedAt: now.toISOString(),
            link: `${this.publicBase}/reports/${encodeURIComponent(def.key)}?published=${published.id}`,
          },
        },
        creatorId: null,
      });
      return 'published';
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      await this.tm.withTenant(tenantId, (tx) =>
        this.audit.audit(tx, {
          actorId: ctx.actor.id,
          action: 'reports.schedule.failed',
          entity: `report:${def.key}`,
          after: { reason },
        }),
      );
      return 'failed';
    }
  }

  /**
   * The identity a scheduled run reads with: the report's audience roles, the report's run
   * permission and read access to each record type the report reads. It holds no wildcard
   * and no field permissions, so restricted records show only to the audience roles, and
   * sensitive fields are masked in the file, as they are for anyone without their permission.
   */
  private async runnerOf(tenantId: string, def: ReportDef): Promise<Actor> {
    const types = new Set<string>();
    for (const dataset of def.datasets) {
      if (dataset.source === 'ledger') continue;
      types.add(dataset.recordType);
      if (dataset.source !== 'query' || !dataset.related?.length) continue;
      const source = await this.defs.get(tenantId, 'recordType', dataset.recordType);
      for (const related of dataset.related) {
        const referenceType = source?.body.fields.find((f) => f.key === related.field)?.referenceType;
        if (referenceType) types.add(referenceType);
      }
    }
    return {
      id: systemActor(`report:${def.key}`).id,
      roles: [...(def.audience ?? [])],
      permissions: [`report:${def.key}:run`, ...[...types].map((t) => `record:${t}:read`)],
    };
  }

  private save(tenantId: string, key: string, at: Date): Promise<void> {
    return this.tm.withTenant(tenantId, (tx) => this.store.saveState(tx, key, { lastRunAt: at }));
  }
}

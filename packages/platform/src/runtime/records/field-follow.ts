import { conflict } from '@onengo/kernel/errors';
import type { TransactionManager, Tx } from '../../domain/ports/transaction.js';
import { systemActor } from '../../domain/system-actor.js';
import type { OutboxEvent } from '../automation/ports/automation-collaborators.js';
import { MAX_AUTOMATION_DEPTH } from '../automation/limits.js';
import type { DefinitionReader } from '../definitions/ports/definition-reader.js';
import { isPrimary } from '../definitions/workflows.js';
import { auditSnapshots } from './audit-snapshot.js';
import type { FieldDef, RecordTypeDef, WorkflowDef } from '../definitions/types.js';
import { same } from './person-fields.js';
import type { RecordRow, RecordStore } from './ports/record-store.js';
import { searchText } from './query.js';
import type { SensitiveFields } from './sensitive.js';

const ACTOR = systemActor('follow').id;

/**
 * A field kept equal to a field of the record it points at: a `follow` field,
 * or a copy with auto sync. A copy with auto sync stops once its record is in
 * a final state; a follow field keeps following.
 */
interface Link {
  field: FieldDef;
  via: string;
  source: string;
  stopsAtFinal: boolean;
}

/**
 * Writes a changed source value onto fields that follow it. The write is the
 * stored data, version, search text and audit: scripts and validation do not
 * run. A further `record.updated` carries a higher depth so a followed field
 * that is itself a source keeps propagating, and so automations see the value.
 */
export class FieldFollow {
  constructor(
    private readonly tm: TransactionManager,
    private readonly store: RecordStore,
    private readonly defs: DefinitionReader,
    private readonly sensitive: SensitiveFields,
  ) {}

  async onRecord(event: OutboxEvent): Promise<void> {
    const depth = depthOf(event);
    if (depth === undefined || depth >= MAX_AUTOMATION_DEPTH) return;
    const id = text(event.payload.id);
    const typeKey = text(event.payload.type);
    if (!id || !typeKey) return;
    const types = await this.types(event.tenantId);
    const sourceType = types.find((t) => t.key === typeKey);
    if (!sourceType) return;
    const workflows = await this.workflows(event.tenantId);
    await this.tm.withTenant(event.tenantId, async (tx) => {
      const row = await this.store.get(tx, id);
      if (!row || row.type_key !== typeKey) return;
      const plain = this.sensitive.open(sourceType, row.data);
      for (const type of types) {
        for (const link of linksOf(type)) {
          const via = type.fields.find((f) => f.key === link.via);
          if (!via || via.type !== 'reference' || via.referenceType !== sourceType.key) continue;
          if (!sourceType.fields.some((f) => f.key === link.source)) continue;
          await this.write(tx, type, link, id, plain[link.source], depth, workflows);
        }
      }
    });
  }

  async onUser(event: OutboxEvent): Promise<void> {
    const depth = depthOf(event);
    if (depth === undefined || depth >= MAX_AUTOMATION_DEPTH) return;
    const userId = text(event.payload.userId);
    if (!userId) return;
    const name = event.payload.name == null ? undefined : String(event.payload.name);
    const email = event.payload.email == null ? undefined : String(event.payload.email);
    const types = await this.types(event.tenantId);
    const workflows = await this.workflows(event.tenantId);
    await this.tm.withTenant(event.tenantId, async (tx) => {
      for (const type of types) {
        for (const link of linksOf(type)) {
          if (link.source !== 'name' && link.source !== 'email') continue;
          const via = type.fields.find((f) => f.key === link.via);
          if (!via || via.type !== 'person') continue;
          const value = link.source === 'name' ? name : email;
          if (value === undefined) continue;
          await this.write(tx, type, link, userId, value, depth, workflows);
        }
      }
    });
  }

  private async types(tenantId: string): Promise<RecordTypeDef[]> {
    return (await this.defs.list(tenantId, 'recordType')).map((t) => t.body);
  }

  private async workflows(tenantId: string): Promise<WorkflowDef[]> {
    return (await this.defs.list(tenantId, 'workflow')).map((w) => w.body);
  }

  private async write(tx: Tx, type: RecordTypeDef, link: Link, sourceId: string, value: unknown, depth: number, workflows: WorkflowDef[]): Promise<void> {
    const fieldKey = link.field.key;
    for (const row of await this.store.linked(tx, type.key, link.via, sourceId)) {
      if (link.stopsAtFinal && isFinal(workflows, type.key, row)) continue;
      const plain = this.sensitive.open(type, row.data);
      if (same(plain[fieldKey], value)) continue;
      const next = { ...plain };
      if (value === undefined || value === null || value === '') delete next[fieldKey];
      else next[fieldKey] = value;
      const stored = this.sensitive.seal(type, next);
      const updated = await this.store.update(tx, row.id, row.version, {
        data: stored.data,
        index: stored.index,
        status: row.status,
        schemaVersion: row.schema_version,
        states: row.workflow_state,
        searchText: searchText(type, row.number, next),
        actorId: ACTOR,
      });
      if (!updated) throw conflict('A followed record changed while it was being updated.');
      await this.store.audit(tx, {
        actorId: ACTOR,
        action: 'record.updated',
        entity: `record:${type.key}`,
        entityId: row.id,
        ...auditSnapshots(type, { data: plain, status: row.status }, { data: next, status: row.status }),
      });
      await this.store.enqueueEvent(tx, 'record.updated', {
        id: row.id,
        type: type.key,
        status: row.status,
        previousStatus: row.status,
        workflow: row.workflow_key,
        states: row.workflow_state,
        previousStates: row.workflow_state,
        transition: null,
        actorId: ACTOR,
        depth: depth + 1,
        causedBy: null,
      });
    }
  }
}

/** The follow and auto-synced copy fields of a record type, each with the field it reads. */
function linksOf(type: RecordTypeDef): Link[] {
  return type.fields.flatMap((field): Link[] => {
    if (field.follow) return [{ field, via: field.follow.via, source: field.follow.field, stopsAtFinal: false }];
    if (field.copyFrom?.autoSync) return [{ field, via: field.copyFrom.reference, source: field.copyFrom.field, stopsAtFinal: true }];
    return [];
  });
}

/** Whether the record is in a final state of its primary workflow. */
function isFinal(workflows: WorkflowDef[], typeKey: string, row: Pick<RecordRow, 'workflow_key' | 'status'>): boolean {
  const primaries = workflows.filter((w) => w.recordType === typeKey && isPrimary(w));
  const flow = primaries.find((w) => w.key === row.workflow_key) ?? primaries[0];
  return !!flow?.states.some((s) => s.key === row.status && s.final);
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function depthOf(event: OutboxEvent): number | undefined {
  const depth = Number(event.payload.depth ?? 0);
  return Number.isFinite(depth) ? depth : undefined;
}

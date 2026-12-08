import { describe, expect, it } from 'vitest';
import { SCHEMA_DIR } from '../../../packages/platform/src/platform.js';
import { checkCrossReferences, type DefinitionLookup } from '../../../packages/platform/src/runtime/definitions/cross-refs.js';
import { SchemaRegistry } from '../../../packages/platform/src/runtime/definitions/schema-registry.js';
import type { ReportDef } from '../../../packages/platform/src/runtime/definitions/types.js';

const schemas = new SchemaRegistry(SCHEMA_DIR);

const base = (): ReportDef => ({
  key: 'donationSummary',
  label: 'Donation summary',
  parameters: [
    { key: 'from', label: 'From', type: 'date', required: true },
    { key: 'to', label: 'To', type: 'date', required: false },
  ],
  datasets: [{ key: 'rows', source: 'query', recordType: 'donation', fields: ['amount'] }],
  outputs: { excel: { sheets: [{ dataset: 'rows' }] } },
  schedule: {
    cron: '0 4 * * 6',
    params: { from: 'startOfMonth(addDays(today(), -31))' },
    to: { roles: ['treasurer'] },
    template: 'reportReady',
  },
});

/** A lookup over one record type, one message template and one document template. */
function lookup(): DefinitionLookup {
  const templates: Record<string, unknown> = {
    reportReady: { key: 'reportReady', kind: 'message', subject: 'Report ready', body: 'Open {{ report.link }}' },
    statement: { key: 'statement', kind: 'document', html: '<p>Statement</p>' },
  };
  const types: Record<string, unknown> = {
    donation: { key: 'donation', label: 'Donation', fields: [{ key: 'amount', label: 'Amount', type: 'money' }] },
  };
  return {
    recordType: (key) => types[key] as never,
    template: (key) => templates[key] as never,
    definition: () => undefined as never,
    all: () => [] as never,
    workflowFor: () => undefined,
    workflowsFor: () => [],
    accountCodes: null,
    receiptSeries: null,
    roles: null,
    connectors: null,
    namedRecipients: null,
    rolePermissions: null,
  } as DefinitionLookup;
}

const issuesOf = (def: ReportDef) => checkCrossReferences('report', def, lookup()).map((i) => `${i.path} ${i.message}`);

describe('report schedule: schema', () => {
  it('accepts a schedule and a report without one', () => {
    expect(schemas.validate('report', base())).toEqual([]);
    expect(schemas.validate('report', { ...base(), schedule: undefined })).toEqual([]);
  });

  it('refuses a schedule with an unknown key, a missing template, or an SMS channel', () => {
    const extra = { ...base(), schedule: { ...base().schedule!, retries: 3 } };
    expect(schemas.validate('report', extra).length).toBeGreaterThan(0);
    const noTemplate = { ...base(), schedule: { cron: '0 4 * * 6', to: { roles: ['x'] } } };
    expect(schemas.validate('report', noTemplate).length).toBeGreaterThan(0);
    const sms = { ...base(), schedule: { ...base().schedule!, channels: ['sms'] } };
    expect(schemas.validate('report', sms).length).toBeGreaterThan(0);
  });
});

describe('report schedule: cross-references', () => {
  it('accepts a valid schedule', () => {
    expect(issuesOf(base())).toEqual([]);
  });

  it('refuses a cron that does not parse', () => {
    const def = { ...base(), schedule: { ...base().schedule!, cron: 'every saturday' } };
    expect(issuesOf(def).some((i) => i.startsWith('/schedule/cron '))).toBe(true);
  });

  it('needs someone to tell', () => {
    const def = { ...base(), schedule: { ...base().schedule!, to: {} } };
    expect(issuesOf(def)).toContain('/schedule/to choose at least one role or person to tell');
  });

  it('needs a published message template, not a document template', () => {
    const missing = { ...base(), schedule: { ...base().schedule!, template: 'nothing' } };
    expect(issuesOf(missing)).toContain("/schedule/template template 'nothing' is not published");
    const document = { ...base(), schedule: { ...base().schedule!, template: 'statement' } };
    expect(issuesOf(document)).toContain("/schedule/template 'statement' is not a message template");
  });

  it('refuses a shape script, which only runs as a background job', () => {
    const def = { ...base(), shape: { script: 'shapeIt' } };
    expect(issuesOf(def)).toContain('/schedule a scheduled report cannot use a report shape script');
  });

  it('needs a value for each required parameter, and only names real parameters', () => {
    const noFrom = { ...base(), schedule: { ...base().schedule!, params: {} } };
    expect(issuesOf(noFrom)).toContain("/schedule/params required parameter 'from' needs a value");
    const unknown = { ...base(), schedule: { ...base().schedule!, params: { from: "'2026-11-01'", since: "'2026-01-01'" } } };
    expect(issuesOf(unknown)).toContain("/schedule/params/since unknown parameter 'since'");
  });

  it('checks each parameter expression', () => {
    const def = { ...base(), schedule: { ...base().schedule!, params: { from: 'startOfMonth(' } } };
    expect(issuesOf(def).some((i) => i.startsWith('/schedule/params/from '))).toBe(true);
  });
});

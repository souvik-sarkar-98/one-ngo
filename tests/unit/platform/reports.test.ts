import { describe, expect, it } from 'vitest';
import { ReportService, formatOf, groupOf, reportRunsInline } from '../../../packages/platform/src/application/reports/report-service.js';
import { renderSheetsHtml, renderWorkbook } from '../../../packages/platform/src/application/reports/excel.js';
import { ReportProviders, type ReportModel } from '../../../packages/platform/src/application/reports/model.js';
import type { TenantContext } from '../../../packages/platform/src/domain/ports/tenant-context.js';
import { renderDocumentHtml, checkDocumentTemplate } from '../../../packages/platform/src/runtime/definitions/document-template.js';
import { sanitiseDocumentHtml } from '../../../packages/platform/src/shared/records/email-html.js';
import type { ReportDef } from '../../../packages/platform/src/runtime/definitions/types.js';
import type { JobRunner } from '../../../packages/platform/src/runtime/records/ports/job-runner.js';

const sample = (): ReportDef => ({
  key: 'sample',
  label: 'Sample',
  datasets: [{ key: 'rows', label: 'Rows', source: 'query', recordType: 'donation', fields: ['amount'] }],
  outputs: { excel: { sheets: [{ dataset: 'rows', columns: [{ field: 'amount', header: 'Amount', format: 'money', total: true }] }] } },
});

const model = (amount: unknown): ReportModel => ({
  org: { name: 'Riverbank' },
  params: { from: '2026-04-01' },
  datasets: { rows: { label: 'Rows', rows: [{ amount }], total: 1 } },
  calculations: { total: 10 },
  generatedAt: '2026-11-05T00:00:00.000Z',
  label: 'Management report',
  title: 'Sample',
  signatories: [],
});

describe('document templates', () => {
  it('fills each and if, includes a partial, and escapes values', () => {
    const html = renderDocumentHtml(
      '<h1>{{ title }}</h1>{{> letterhead}}{{#each rows as row}}<p>{{ row.name }}</p>{{/each}}{{#if show}}<p>Shown</p>{{else}}<p>Hidden</p>{{/if}}',
      { title: 'A & B', rows: [{ name: '<b>Ada</b>' }], show: true },
      (name) => (name === 'letterhead' ? '<p>Letterhead</p>' : undefined),
    );
    expect(html).toContain('A &amp; B');
    expect(html).toContain('Letterhead');
    expect(html).toContain('&lt;b&gt;Ada&lt;/b&gt;');
    expect(html).toContain('Shown');
    expect(html).not.toContain('Hidden');
    expect(checkDocumentTemplate('{{#each rows as row}}{{/each}}')).toEqual([]);
    expect(checkDocumentTemplate('{{#if}}{{/if}}').join(' ')).toMatch(/expression/);
  });

  it('drops scripts and remote images, and keeps a local image and page style', () => {
    const html = sanitiseDocumentHtml(
      '<style>@page { size: A4; margin: 14mm; } p { color: red; }</style><script>alert(1)</script><img src="https://example.com/a.png"><img src="/api/files/logo.png"><p>Hi</p>',
    );
    expect(html).not.toContain('script');
    expect(html).not.toContain('example.com');
    expect(html).toContain('src="/api/files/logo.png"');
    expect(html).toContain('@page { size: A4; margin: 14mm; }');
    expect(html).not.toContain('color');
    expect(html).toContain('<p>Hi</p>');
  });

  it('keeps the text inside a single-quoted style', () => {
    const html = sanitiseDocumentHtml("<h1 style='margin: 6px 0 0; font-size: 30px;'>Title</h1><table style='width: 100%;'><tr><td>BANK</td></tr></table>");
    expect(html).toContain('Title');
    expect(html).toContain('BANK');
    expect(html).toContain('font-size: 30px');
  });
});

describe('report workbooks', () => {
  it('writes a cover, a money total and a masked value as text', async () => {
    const bytes = await renderWorkbook(sample(), model('***'));
    const JSZip = (await import('jszip')).default;
    const zip = await JSZip.loadAsync(bytes);
    const shared = (await zip.file('xl/sharedStrings.xml')?.async('string')) ?? '';
    const sheet2 = (await zip.file('xl/worksheets/sheet2.xml')?.async('string')) ?? '';
    expect(shared).toContain('Management report');
    expect(shared).toContain('Riverbank');
    expect(shared).toContain('Amount');
    expect(shared).toContain('***');
    expect(sheet2).toContain('SUM(A2:A2)');
  });

  it('keeps sheet names unique, filters only the data rows and freezes the header', async () => {
    const column = [{ field: 'amount', header: 'Amount', format: 'money' as const, total: true }];
    const def: ReportDef = {
      ...sample(),
      datasets: [
        { key: 'a', label: 'Same', source: 'query', recordType: 'donation', fields: ['amount'] },
        { key: 'b', label: 'same', source: 'query', recordType: 'donation', fields: ['amount'] },
      ],
      outputs: { excel: { sheets: [{ dataset: 'a', columns: column }, { dataset: 'b', columns: column }] } },
    };
    const twoSets: ReportModel = {
      ...model(1),
      datasets: {
        a: { label: 'Same', rows: [{ amount: 1 }, { amount: 2 }], total: 3 },
        b: { label: 'same', rows: [{ amount: 5 }], total: 5 },
      },
    };
    const JSZip = (await import('jszip')).default;
    const zip = await JSZip.loadAsync(await renderWorkbook(def, twoSets));
    const workbook = (await zip.file('xl/workbook.xml')?.async('string')) ?? '';
    expect(workbook).toContain('name="Same"');
    expect(workbook).toContain('name="same (2)"');
    expect(workbook).toContain('Same!$A$1:$A$3');
    expect(workbook).toContain("'same (2)'!$A$1:$A$2");
    const first = (await zip.file('xl/worksheets/sheet2.xml')?.async('string')) ?? '';
    expect(first).toContain('<autoFilter ref="A1:A3"/>');
    expect(first).toContain('topLeftCell="A2"');
    expect(first).toContain('activePane="bottomLeft"');
    expect(first).toContain('<f>SUM(A2:A3)</f>');
  });

  it('writes a date column as its day serial, whatever the server time zone', async () => {
    const def: ReportDef = {
      ...sample(),
      outputs: { excel: { sheets: [{ dataset: 'rows', columns: [{ field: 'paid', header: 'Paid', format: 'date' }] }] } },
    };
    const dated: ReportModel = { ...model(1), datasets: { rows: { label: 'Rows', rows: [{ paid: '2026-04-01' }], total: 1 } } };
    const JSZip = (await import('jszip')).default;
    const zip = await JSZip.loadAsync(await renderWorkbook(def, dated));
    const sheet = (await zip.file('xl/worksheets/sheet2.xml')?.async('string')) ?? '';
    // 2026-04-01 is day 46113 in Excel's 1900 date system.
    expect(sheet).toMatch(/<c r="A2"[^>]*><v>46113<\/v><\/c>/);
  });
});

describe('report groups and formats', () => {
  it('puts a report in the earliest group', () => {
    expect(groupOf('donationSummary', [
      { key: 'later', label: 'Later', order: 20, reports: ['donationSummary'] },
      { key: 'fundraising', label: 'Fundraising', order: 10, reports: ['donationSummary'] },
    ])).toEqual({ key: 'fundraising', label: 'Fundraising', order: 10 });
    expect(groupOf('cashbook', [])).toBeNull();
  });

  it('makes one file: a PDF when the report has a PDF output, otherwise Excel', () => {
    expect(formatOf(sample())).toBe('excel');
    expect(formatOf({ ...sample(), outputs: { pdf: { template: 'statement' } } })).toBe('pdf');
    expect(formatOf({ ...sample(), outputs: undefined })).toBe('excel');
  });

  it('draws the Excel sheets as a page, escaping values', () => {
    const html = renderSheetsHtml(sample(), model('<b>10</b>'));
    expect(html).toContain('<div class="tab">Rows</div>');
    expect(html).toContain('<th>Amount</th>');
    expect(html).toContain('&lt;b&gt;10&lt;/b&gt;');
    expect(html).not.toContain('<b>10</b>');
  });
});

describe('report jobs', () => {
  const ctx = { tenantId: 't1', actor: { id: 'u1', roles: [], permissions: ['report:sample:run'] } } as TenantContext;

  function service(total: number, shape?: ReportDef['shape']) {
    const created: string[] = [];
    const jobs = {
      register: () => undefined,
      create: async () => {
        created.push('report');
        return { id: 'job-1' };
      },
    } as unknown as JobRunner;
    const def = { ...sample(), ...(shape ? { shape } : {}) };
    const reports = new ReportService(
      { withTenant: async (_id: string, run: (tx: never) => Promise<unknown>) => run({} as never) } as never,
      { get: async () => ({ key: 'sample', body: def }), list: async () => [] } as never,
      {
        query: async () => ({ items: [], total }),
        exportPage: async () => ({ type: { fields: [] }, items: [{ id: 'r1', number: '1', status: 'paid', data: { amount: 10 } }] }),
      } as never,
      {} as never,
      {} as never,
      jobs,
      { audit: async () => undefined } as never,
      {} as never,
      async () => 'Riverbank',
      new ReportProviders(),
    );
    return { reports, created };
  }

  it('answers a short report at once and queues a long one or a shape script', async () => {
    expect(reportRunsInline(5000, false)).toBe(true);
    expect(reportRunsInline(5001, false)).toBe(false);
    expect(reportRunsInline(1, true)).toBe(false);
    const small = service(1);
    const ready = await small.reports.run(ctx, 'sample', {});
    expect(small.created).toEqual([]);
    expect('bytes' in ready).toBe(true);
    const large = service(5001);
    await expect(large.reports.run(ctx, 'sample', {})).resolves.toEqual({ jobId: 'job-1' });
    expect(large.created).toEqual(['report']);
    const shaped = service(1, { script: 'shapeIt' });
    await expect(shaped.reports.run(ctx, 'sample', {})).resolves.toEqual({ jobId: 'job-1' });
  });
});

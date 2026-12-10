import { isPeopleMapping, targetsOf, type AttachmentQuery, type BooksInput, type MigrationAttachment, type MigrationGateway, type MigrationJob, type MigrationProfile, type SourceMapping } from '../admin/migration';

/** A data migration server in memory: files keep their header row, and a run finishes on the second read of its job. */
export function memoryMigrations(): MigrationGateway & { calls: string[]; jobReads: number; backgroundChecks: boolean } {
  const profiles = new Map<string, MigrationProfile>();
  let n = 0;
  let job: MigrationJob | null = null;
  let checkJob: MigrationJob | null = null;
  /** The check as the server states it once it is done: the rows, all ready. */
  const checkOf = (p: MigrationProfile) => {
    const rows = p.sources.reduce((k, s) => k + s.rowCount, 0);
    return { rows, ready: rows, invalid: 0, creates: rows, updates: 0, sources: [], problems: [], warnings: [], checkedAt: '2026-11-06', ...(checkJob ? { jobId: checkJob.id } : {}) };
  };
  const files = new Map<string, MigrationAttachment[]>();
  const held = (id: string) => files.get(id) ?? [];
  /** Totals and draft status after attachments change, as the server does (a change sends the profile back to draft). */
  const settleFiles = (id: string) => {
    const p = profiles.get(id)!;
    p.attachments = { count: held(id).length, bytes: held(id).reduce((k, a) => k + a.size, 0) };
    p.status = 'draft';
    p.check = null;
  };
  const out = {
    calls: [] as string[],
    jobReads: 0,
    /** When true, a check is answered as a background job: it stays pending until its job is read, which finishes it. */
    backgroundChecks: false,
    async list() {
      out.calls.push('list');
      return { items: [...profiles.values()].map((p) => ({ id: p.id, name: p.name, status: p.status, files: p.sources.length, purgedAt: p.purgedAt ?? null, createdAt: p.createdAt, updatedAt: p.updatedAt })) };
    },
    async rename(id: string, name: string) {
      out.calls.push(`rename ${id} ${name}`);
      const p = profiles.get(id);
      if (!p) throw Object.assign(new Error('Migration not found.'), { code: 'not_found' });
      if (p.status === 'running') throw Object.assign(new Error('This migration is running. Wait for it to finish or cancel it.'), { code: 'conflict' });
      if (p.status === 'done') throw Object.assign(new Error('A migration that is marked Done cannot be renamed.'), { code: 'conflict' });
      p.name = name;
      return structuredClone(p);
    },
    async clone(id: string) {
      out.calls.push(`clone ${id}`);
      const from = profiles.get(id);
      if (!from) throw Object.assign(new Error('Migration not found.'), { code: 'not_found' });
      if (from.status !== 'done') throw Object.assign(new Error('Only a migration that is marked Done can be cloned.'), { code: 'conflict' });
      if (from.purgedAt) throw Object.assign(new Error('Cannot clone this migration because its files have been deleted.'), { code: 'conflict' });
      const p: MigrationProfile = {
        ...structuredClone(from),
        id: `m${++n}`,
        name: `${from.name} (Copy)`,
        status: 'draft',
        check: null,
        jobId: null,
        books: {},
        booksAppliedAt: null,
        booksResult: null,
        purgedAt: null,
        createdAt: '2026-11-06',
        updatedAt: '2026-11-06',
        sources: from.sources.map((s) => ({ ...structuredClone(s), id: `s${++n}`, counts: null })),
      };
      files.set(p.id, held(id).map((a) => ({ ...a, id: `a${++n}` })));
      profiles.set(p.id, p);
      return structuredClone(p);
    },
    async create(name: string) {
      out.calls.push(`create ${name}`);
      const p: MigrationProfile = { id: `m${++n}`, name, status: 'draft', sources: [], books: {}, booksAppliedAt: null, booksResult: null, check: null, jobId: null, attachments: { count: 0, bytes: 0 }, purgedAt: null, createdAt: '2026-11-06', updatedAt: '2026-11-06' };
      profiles.set(p.id, p);
      return structuredClone(p);
    },
    async get(id: string) {
      const p = profiles.get(id);
      if (!p) throw Object.assign(new Error('Migration not found.'), { code: 'not_found' });
      return structuredClone(p);
    },
    async addSource(id: string, file: Blob, fileName: string) {
      out.calls.push(`add ${fileName}`);
      if (!fileName.endsWith('.csv')) throw Object.assign(new Error('Choose a CSV file (.csv).'), { code: 'validation_failed' });
      const p = profiles.get(id)!;
      const [head = '', ...rows] = (await file.text()).split('\n').filter(Boolean);
      p.sources.push({
        id: `s${++n}`,
        kind: 'records',
        fileName,
        columns: head.split(',').map((name, i) => ({ name, samples: rows.slice(0, 3).map((r) => r.split(',')[i] ?? '') })),
        rowCount: rows.length,
        position: p.sources.length,
        mapping: null,
        counts: null,
      });
      p.status = 'draft';
      return structuredClone(p);
    },
    async replaceSource(id: string, sourceId: string, file: Blob, fileName: string) {
      out.calls.push(`replace ${sourceId} ${fileName}`);
      if (!fileName.endsWith('.csv')) throw Object.assign(new Error('Choose a CSV file (.csv).'), { code: 'validation_failed' });
      const p = profiles.get(id)!;
      const source = p.sources.find((s) => s.id === sourceId)!;
      const [head = '', ...rows] = (await file.text()).split('\n').filter(Boolean);
      const names = head.split(',');
      const used = source.mapping ? targetsOf(source.mapping).flatMap((tg) => [tg.oldId, ...Object.values(tg.fields)]) : [];
      const missing = used.find((c) => !names.includes(c));
      if (missing) throw Object.assign(new Error(`The new file has no '${missing}', which this file's mapping uses.`), { code: 'validation_failed' });
      source.fileName = fileName;
      source.columns = names.map((name, i) => ({ name, samples: rows.slice(0, 3).map((r) => r.split(',')[i] ?? '') }));
      source.rowCount = rows.length;
      p.status = 'draft';
      p.check = null;
      return structuredClone(p);
    },
    async removeSource(id: string, sourceId: string) {
      const p = profiles.get(id)!;
      p.sources = p.sources.filter((s) => s.id !== sourceId);
      return structuredClone(p);
    },
    async setMapping(id: string, sourceId: string, mapping: SourceMapping) {
      out.calls.push(`map ${sourceId} ${isPeopleMapping(mapping) ? 'people' : targetsOf(mapping).map((t) => t.type).join('+')}`);
      const p = profiles.get(id)!;
      const source = p.sources.find((s) => s.id === sourceId)!;
      source.mapping = structuredClone(mapping);
      source.kind = isPeopleMapping(mapping) ? 'people' : 'records';
      // People load first, as the server orders them.
      p.sources.sort((a, b) => Number(b.kind === 'people') - Number(a.kind === 'people'));
      p.sources.forEach((s, position) => (s.position = position));
      p.status = 'draft';
      return structuredClone(p);
    },
    async setOrder(id: string, sourceIds: string[]) {
      out.calls.push(`order ${sourceIds.join(',')}`);
      const p = profiles.get(id)!;
      p.sources = sourceIds.map((sid, position) => ({ ...p.sources.find((s) => s.id === sid)!, position }));
      return structuredClone(p);
    },
    async setBooks(id: string, books: BooksInput) {
      const p = profiles.get(id)!;
      p.books = structuredClone(books);
      return structuredClone(p);
    },
    async applyBooks(id: string) {
      const p = profiles.get(id)!;
      p.booksAppliedAt = '2026-11-06T00:00:00.000Z';
      return structuredClone(p);
    },
    async check(id: string) {
      const p = profiles.get(id)!;
      if (out.backgroundChecks) {
        checkJob = { id: 'check1', status: 'running', progress: 0, total: p.sources.reduce((k, s) => k + s.rowCount, 0), error: null, cancelRequested: false };
        p.checkJobId = checkJob.id;
        p.check = null;
        p.status = 'draft';
        return structuredClone(p);
      }
      p.check = checkOf(p);
      p.status = 'checked';
      return structuredClone(p);
    },
    async run(id: string) {
      const p = profiles.get(id)!;
      p.status = 'running';
      p.jobId = 'job1';
      job = { id: 'job1', status: 'running', progress: 0, total: p.check?.rows ?? 0, error: null, cancelRequested: false };
      return structuredClone(p);
    },
    async cancel(id: string) {
      if (job) job.cancelRequested = true;
      return structuredClone(profiles.get(id)!);
    },
    async job(jobId: string) {
      if (checkJob && jobId === checkJob.id) {
        // The check ends on this read: its result is saved and the pending marker cleared.
        checkJob.status = 'done';
        checkJob.progress = checkJob.total ?? 0;
        checkJob.result = { live: { activity: 'Check finished', log: [{ at: '2026-11-06T10:00:00.000Z', message: 'Check finished.', level: 'info' }] } };
        for (const p of profiles.values()) {
          if (p.checkJobId !== checkJob.id) continue;
          p.checkJobId = null;
          p.check = checkOf(p);
          p.status = 'checked';
        }
        return { ...checkJob };
      }
      out.jobReads++;
      if (!job) throw new Error('no job');
      // While the run is going the profile lists a failed row so far; it is gone once the run is done.
      for (const p of profiles.values()) if (p.jobId === job.id) p.recentFailures = out.jobReads < 2 ? [{ fileName: p.sources[0]?.fileName ?? '', message: 'Name is required' }] : [];
      if (out.jobReads >= 2) {
        job.status = 'done';
        job.progress = job.total ?? 0;
        for (const p of profiles.values()) if (p.jobId === job.id) p.status = 'done';
      }
      // While it runs the server tells what it is doing now and keeps a log.
      const at = '2026-11-06T10:00:00.000Z';
      const live = job.status === 'done'
        ? { activity: 'Migration finished', log: [{ at, message: 'Migration finished.', level: 'info' as const }] }
        : { activity: 'Saving people.csv: row 1 of 2', log: [{ at, message: 'Starting people.csv: 2 rows (file 1 of 1).', level: 'info' as const }] };
      return job.status === 'running' ? { ...job, progress: 1, result: { live } } : { ...job, result: { live } };
    },
    async failedRows() {
      return { fileName: 'Failed rows.csv', body: new Blob(['a\n']) };
    },
    async problemsCsv(id: string, sourceId?: string) {
      out.calls.push(`problems ${id}${sourceId ? ` ${sourceId}` : ''}`);
      return { fileName: 'Problems.csv', body: new Blob(['File,Row,Column,Severity,Message\r\n']) };
    },
    async addAttachment(id: string, file: Blob, path: string) {
      out.calls.push(`attach ${path}`);
      if (profiles.get(id)?.status === 'running') throw Object.assign(new Error('The migration is running.'), { code: 'conflict' });
      const list = held(id);
      if (list.some((a) => a.path.toLowerCase() === path.toLowerCase())) throw Object.assign(new Error(`The attachment ${path} is already there.`), { code: 'conflict' });
      list.push({ id: `a${++n}`, path, size: file.size, mime: file.type || 'application/octet-stream', usedBy: 0 });
      files.set(id, list);
      settleFiles(id);
      return { ...profiles.get(id)!.attachments! };
    },
    async attachments(id: string, query: AttachmentQuery = {}) {
      const q = (query.q ?? '').toLowerCase();
      const all = held(id).filter((a) => a.path.toLowerCase().includes(q));
      return { items: structuredClone(all.slice(query.offset ?? 0, (query.offset ?? 0) + (query.limit ?? 50))), total: all.length };
    },
    async removeAttachment(id: string, attachmentId: string) {
      out.calls.push(`unattach ${attachmentId}`);
      files.set(id, held(id).filter((a) => a.id !== attachmentId));
      settleFiles(id);
    },
    async clearAttachments(id: string) {
      out.calls.push('clear attachments');
      files.set(id, []);
      settleFiles(id);
    },
    async purge(id: string) {
      out.calls.push('purge');
      const p = profiles.get(id)!;
      if (p.status === 'running') throw Object.assign(new Error('The migration is running.'), { code: 'conflict' });
      files.set(id, []);
      p.attachments = { count: 0, bytes: 0 };
      p.purgedAt = '2026-11-25T00:00:00.000Z';
      for (const s of p.sources) {
        s.purgedAt = p.purgedAt;
        s.columns = s.columns.map((c) => ({ name: c.name, samples: [] }));
      }
      return structuredClone(p);
    },
  };
  return out;
}

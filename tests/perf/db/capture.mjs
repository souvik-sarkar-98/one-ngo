#!/usr/bin/env node
/**
 * Database evidence for a performance run: what changed in PostgreSQL while the load ran.
 *
 *   PERF_DATABASE_URL=postgres://... node tests/perf/db/capture.mjs snapshot --out before.json
 *   PERF_DATABASE_URL=postgres://... node tests/perf/db/capture.mjs watch --out watch.jsonl --seconds 600 [--interval 5]
 *   node tests/perf/db/capture.mjs diff before.json after.json [--out report.md]
 *
 * snapshot  one JSON file with, for the schema (default: the connection's current schema, or --schema):
 *             V1 table activity, growth and dead rows            (review query V1)
 *             V2 indexes never scanned                           (V2)
 *             V3 table sizes, bytes per row, and the average width of each column of record (V3)
 *             V7 locks held or awaited on record, and index builds in progress (V7)
 *             the 25 statements with the most total time and the 25 with the highest mean, from pg_stat_statements
 *             connections by state, cache hit ratio, deadlocks, temp files, database size
 * watch     samples connection states, lock waits and the oldest running query every --interval seconds (default 5)
 *           until --seconds pass or the process is stopped, one JSON line per sample.
 * diff      Markdown comparing two snapshots: queries by time added during the run, table and index activity,
 *           growth, dead rows, cache hit ratio; plus the worst moments in a watch file when given with --watch.
 *
 * Read-only: the session is set read only and every statement is a SELECT. Nothing is reset, so counters carry on
 * from whatever they were before; "diff" subtracts the first snapshot from the second. Take "before" just before
 * the load starts and "after" just after it ends. Counters restart from zero after a server restart or a
 * pg_stat_statements_reset(), which the diff reports instead of showing negative numbers.
 *
 * Use a role that can read pg_stat_statements and pg_stat_activity (pg_read_all_stats). Query text is shortened to
 * 200 characters and contains placeholders, not values.
 */
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const QUERY_TEXT_LIMIT = 200;
const TOP = 25;

function loadPg() {
  for (const base of [import.meta.url, new URL('../../../package.json', import.meta.url).href]) {
    try {
      return createRequire(base)('pg');
    } catch {
      /* try the next place */
    }
  }
  throw new Error('The pg package is not installed. Run `npm ci` in tests/perf, or `npm ci` at the repository root.');
}

async function connect() {
  const connectionString = process.env.PERF_DATABASE_URL;
  if (!connectionString) throw new Error('Set PERF_DATABASE_URL to the connection string of the database under test.');
  const pg = loadPg();
  const client = new pg.Client({ connectionString, application_name: 'perf-capture', statement_timeout: 30_000 });
  await client.connect();
  await client.query('set default_transaction_read_only = on');
  return client;
}

/** The statements, kept in one place so it is easy to see that every one reads and none writes. */
const SQL = {
  schema: 'select coalesce($1::text, current_schema()) as schema',
  v1: `select relname, n_live_tup::bigint, n_dead_tup::bigint, seq_scan::bigint, idx_scan::bigint, n_tup_ins::bigint, n_tup_upd::bigint, n_tup_del::bigint,
              last_autovacuum, last_autoanalyze
         from pg_stat_user_tables where schemaname = $1 order by n_live_tup desc`,
  v2: `select s.relname, s.indexrelname, s.idx_scan::bigint, pg_relation_size(s.indexrelid)::bigint as bytes
         from pg_stat_user_indexes s join pg_index i on i.indexrelid = s.indexrelid
        where s.schemaname = $1 and s.idx_scan = 0 and not i.indisunique
        order by pg_relation_size(s.indexrelid) desc`,
  indexScans: `select s.relname, s.indexrelname, s.idx_scan::bigint from pg_stat_user_indexes s where s.schemaname = $1`,
  v3: `select c.relname, pg_total_relation_size(c.oid)::bigint as total_bytes, pg_relation_size(c.oid)::bigint as heap_bytes,
              c.reltuples::bigint as est_rows, (pg_relation_size(c.oid) / nullif(c.reltuples, 0))::int as bytes_per_row
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = $1 and c.relkind in ('r', 'p') order by pg_total_relation_size(c.oid) desc`,
  widths: `select attname, avg_width, null_frac from pg_stats where schemaname = $1 and tablename = 'record' order by avg_width desc`,
  v7: `select a.pid, l.mode, l.granted, a.query_start, left(a.query, 80) as query
         from pg_locks l join pg_stat_activity a using (pid)
        where l.relation = (quote_ident($1) || '.record')::regclass`,
  indexBuilds: 'select * from pg_stat_progress_create_index',
  extension: "select 1 from pg_extension where extname = 'pg_stat_statements'",
  statements: `select queryid::text, calls::bigint, total_exec_time, mean_exec_time, rows::bigint, shared_blks_hit::bigint, shared_blks_read::bigint,
                      left(regexp_replace(query, '\\s+', ' ', 'g'), ${QUERY_TEXT_LIMIT}) as query
                 from pg_stat_statements where dbid = (select oid from pg_database where datname = current_database())`,
  connections: 'select coalesce(state, $1::text) as state, count(*)::int from pg_stat_activity where datname = current_database() group by 1',
  database: `select blks_hit::bigint, blks_read::bigint, deadlocks::bigint, temp_files::bigint, temp_bytes::bigint, xact_commit::bigint, xact_rollback::bigint,
                    stats_reset, pg_database_size(current_database())::bigint as size_bytes
               from pg_stat_database where datname = current_database()`,
  version: 'select version(), now() as taken_at, pg_postmaster_start_time() as started_at',
};

async function snapshot(client, schemaOption) {
  const { schema } = (await client.query(SQL.schema, [schemaOption ?? null])).rows[0];
  const rows = async (sql, params = [schema]) => (await client.query(sql, params)).rows;
  const hasStatements = (await client.query(SQL.extension)).rowCount > 0;
  const out = {
    kind: 'perf-db-snapshot',
    version: 1,
    schema,
    server: (await rows(SQL.version, []))[0],
    database: (await rows(SQL.database, []))[0],
    connections: await rows(SQL.connections, ['no state']),
    v1_tables: await rows(SQL.v1),
    v2_unused_indexes: await rows(SQL.v2),
    index_scans: await rows(SQL.indexScans),
    v3_sizes: await rows(SQL.v3),
    v3_record_widths: await rows(SQL.widths),
    v7_record_locks: await rows(SQL.v7).catch(() => []),
    v7_index_builds: await rows(SQL.indexBuilds, []),
    statements: null,
    notes: [],
  };
  if (hasStatements) {
    const all = await rows(SQL.statements, []);
    out.statements = all;
  } else {
    out.notes.push('pg_stat_statements is not installed in this database, so there is no per-query evidence. Add it to shared_preload_libraries and run CREATE EXTENSION pg_stat_statements.');
  }
  return out;
}

async function watch(client, { out, seconds, interval }) {
  const end = seconds ? Date.now() + seconds * 1000 : Infinity;
  let stop = false;
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => (stop = true));
  writeFileSync(out, '');
  while (!stop && Date.now() < end) {
    const sample = {
      at: new Date().toISOString(),
      connections: (await client.query(SQL.connections, ['no state'])).rows,
      waiting: (
        await client.query(
          `select count(*)::int as waiting from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
        )
      ).rows[0].waiting,
      oldest_ms: (
        await client.query(
          `select coalesce(max(extract(epoch from now() - query_start) * 1000), 0)::int as ms
             from pg_stat_activity where datname = current_database() and state = 'active' and pid <> pg_backend_pid()`,
        )
      ).rows[0].ms,
    };
    appendFileSync(out, JSON.stringify(sample) + '\n');
    await new Promise((resolve) => setTimeout(resolve, interval * 1000));
  }
}

// ---- diff -----------------------------------------------------------------------------------------------------

const fmtBytes = (n) => {
  const abs = Math.abs(n);
  if (abs >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
  if (abs >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  if (abs >= 1024) return `${(n / 1024).toFixed(1)} kB`;
  return `${n} B`;
};
const fmtMs = (n) => (n >= 1000 ? `${(n / 1000).toFixed(2)} s` : `${n.toFixed(1)} ms`);
const md = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/`/g, "'");
const num = (v) => Number(v ?? 0);

export function diff(before, after, watchSamples = []) {
  const lines = ['### Database during the run', ''];
  const restarted = before.server?.started_at !== after.server?.started_at;
  const reset = before.database?.stats_reset !== after.database?.stats_reset;
  if (restarted) lines.push('**The server restarted between the two snapshots; counters start again from zero, so the differences below are not reliable.**', '');
  else if (reset) lines.push('**Statistics were reset between the two snapshots; counters start again from zero, so the differences below are not reliable.**', '');

  const db0 = before.database;
  const db1 = after.database;
  const hit = (d) => (num(d.blks_hit) + num(d.blks_read) > 0 ? (num(d.blks_hit) / (num(d.blks_hit) + num(d.blks_read))) * 100 : 100);
  const deltaHit = (() => {
    const hits = num(db1.blks_hit) - num(db0.blks_hit);
    const reads = num(db1.blks_read) - num(db0.blks_read);
    return hits + reads > 0 ? (hits / (hits + reads)) * 100 : 100;
  })();
  lines.push(
    '| Measure | Before | After | Change |',
    '| --- | ---: | ---: | ---: |',
    `| Database size | ${fmtBytes(num(db0.size_bytes))} | ${fmtBytes(num(db1.size_bytes))} | ${fmtBytes(num(db1.size_bytes) - num(db0.size_bytes))} |`,
    `| Cache hit ratio during the run | ${hit(db0).toFixed(2)}% overall | ${hit(db1).toFixed(2)}% overall | ${deltaHit.toFixed(2)}% in the run |`,
    `| Deadlocks | ${db0.deadlocks} | ${db1.deadlocks} | ${num(db1.deadlocks) - num(db0.deadlocks)} |`,
    `| Temp files written | ${db0.temp_files} | ${db1.temp_files} | ${num(db1.temp_files) - num(db0.temp_files)} (${fmtBytes(num(db1.temp_bytes) - num(db0.temp_bytes))}) |`,
    `| Transactions rolled back | ${db0.xact_rollback} | ${db1.xact_rollback} | ${num(db1.xact_rollback) - num(db0.xact_rollback)} |`,
    '',
  );

  // Statements: time added during the run.
  if (before.statements && after.statements) {
    const was = new Map(before.statements.map((s) => [s.queryid, s]));
    const added = after.statements
      .map((s) => {
        const b = was.get(s.queryid);
        const calls = num(s.calls) - num(b?.calls);
        const total = num(s.total_exec_time) - num(b?.total_exec_time);
        return { ...s, calls, total, mean: calls > 0 ? total / calls : 0, read: num(s.shared_blks_read) - num(b?.shared_blks_read) };
      })
      .filter((s) => s.calls > 0 && s.total >= 0)
      .sort((a, b) => b.total - a.total)
      .slice(0, 15);
    lines.push('**Statements that took the most time during the run**', '', '| Total | Calls | Mean | Blocks read from disk | Statement |', '| ---: | ---: | ---: | ---: | --- |');
    for (const s of added) lines.push(`| ${fmtMs(s.total)} | ${s.calls} | ${fmtMs(s.mean)} | ${s.read} | \`${md(s.query)}\` |`);
    lines.push('');
  } else {
    lines.push(`*No statement evidence: ${[...(before.notes ?? []), ...(after.notes ?? [])][0] ?? 'pg_stat_statements was not available.'}*`, '');
  }

  // Tables: scans, writes, dead rows, growth.
  const tables0 = new Map(before.v1_tables.map((t) => [t.relname, t]));
  const sizes0 = new Map(before.v3_sizes.map((t) => [t.relname, t]));
  const sizes1 = new Map(after.v3_sizes.map((t) => [t.relname, t]));
  const tableRows = after.v1_tables
    .map((t) => {
      const b = tables0.get(t.relname) ?? {};
      return {
        name: t.relname,
        seq: num(t.seq_scan) - num(b.seq_scan),
        idx: num(t.idx_scan) - num(b.idx_scan),
        ins: num(t.n_tup_ins) - num(b.n_tup_ins),
        upd: num(t.n_tup_upd) - num(b.n_tup_upd),
        del: num(t.n_tup_del) - num(b.n_tup_del),
        dead: num(t.n_dead_tup),
        grew: num(sizes1.get(t.relname)?.total_bytes) - num(sizes0.get(t.relname)?.total_bytes),
        rows: num(t.n_live_tup),
      };
    })
    .filter((t) => t.seq + t.idx + t.ins + t.upd + t.del > 0)
    .sort((a, b) => b.seq - a.seq || b.ins + b.upd - (a.ins + a.upd));
  lines.push('**Table activity during the run** (sequential scans first: a high count on a large table is a lead)', '', '| Table | Live rows | Seq scans | Index scans | Inserts | Updates | Deletes | Dead rows now | Size change |', '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const t of tableRows.slice(0, 20)) lines.push(`| ${md(t.name)} | ${t.rows} | ${t.seq} | ${t.idx} | ${t.ins} | ${t.upd} | ${t.del} | ${t.dead} | ${fmtBytes(t.grew)} |`);
  lines.push('');

  // Indexes: unused after the run, with size.
  const scans0 = new Map(before.index_scans.map((i) => [`${i.relname}.${i.indexrelname}`, num(i.idx_scan)]));
  const stillUnused = after.v2_unused_indexes.filter((i) => num(scans0.get(`${i.relname}.${i.indexrelname}`)) === 0);
  lines.push(`**Indexes never scanned, before and after the run** (${stillUnused.length}; a lead, not a list to drop: an index may back a rare report or a constraint)`, '');
  if (stillUnused.length) {
    lines.push('| Table | Index | Size |', '| --- | --- | ---: |');
    for (const i of stillUnused.slice(0, 15)) lines.push(`| ${md(i.relname)} | ${md(i.indexrelname)} | ${fmtBytes(num(i.bytes))} |`);
    lines.push('');
  }

  // Locks, from the end snapshot and the watch file.
  if (after.v7_index_builds?.length) lines.push(`${after.v7_index_builds.length} index build(s) were in progress when the second snapshot was taken.`, '');
  if (watchSamples.length) {
    const worstWait = watchSamples.reduce((m, s) => Math.max(m, s.waiting), 0);
    const worstQuery = watchSamples.reduce((m, s) => Math.max(m, s.oldest_ms), 0);
    const maxActive = watchSamples.reduce((m, s) => Math.max(m, s.connections.filter((c) => c.state === 'active').reduce((n, c) => n + c.count, 0)), 0);
    const maxTotal = watchSamples.reduce((m, s) => Math.max(m, s.connections.reduce((n, c) => n + c.count, 0)), 0);
    lines.push(
      `**While the load ran** (${watchSamples.length} samples): at most ${maxActive} active and ${maxTotal} open connections; at most ${worstWait} sessions waiting on a lock; the longest-running query had been going for ${fmtMs(worstQuery)}.`,
      '',
    );
  }
  return lines.join('\n') + '\n';
}

// ---- command line ---------------------------------------------------------------------------------------------

function options(argv) {
  const result = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      result._.push(a);
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) throw new Error(`${a} needs a value.`);
    result[a.slice(2)] = next;
    i += 1;
  }
  return result;
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const o = options(rest);
  if (command === 'snapshot') {
    if (!o.out) throw new Error('--out <file.json> is required.');
    const client = await connect();
    try {
      const data = await snapshot(client, o.schema);
      writeFileSync(o.out, JSON.stringify(data, null, 1));
      console.log(`Wrote ${o.out}: ${data.v1_tables.length} tables, ${data.statements?.length ?? 0} statements, database ${fmtBytes(num(data.database.size_bytes))}.`);
      for (const note of data.notes) console.log(`Note: ${note}`);
    } finally {
      await client.end();
    }
  } else if (command === 'watch') {
    if (!o.out) throw new Error('--out <file.jsonl> is required.');
    const seconds = o.seconds === undefined ? 0 : Number(o.seconds);
    const interval = o.interval === undefined ? 5 : Number(o.interval);
    if (!(interval >= 1) || !(seconds >= 0)) throw new Error('--interval must be 1 or more seconds and --seconds 0 or more.');
    const client = await connect();
    try {
      await watch(client, { out: o.out, seconds, interval });
      console.log(`Wrote ${o.out}`);
    } finally {
      await client.end();
    }
  } else if (command === 'diff') {
    const [beforeFile, afterFile] = o._;
    if (!beforeFile || !afterFile) throw new Error('Usage: diff before.json after.json [--watch watch.jsonl] [--out report.md]');
    const read = (f) => JSON.parse(readFileSync(f, 'utf8'));
    const samples = o.watch
      ? readFileSync(o.watch, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      : [];
    const report = diff(read(beforeFile), read(afterFile), samples);
    if (o.out) writeFileSync(o.out, report);
    else console.log(report);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
  } else {
    throw new Error('Usage: capture.mjs snapshot|watch|diff ... (see the header of this file)');
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

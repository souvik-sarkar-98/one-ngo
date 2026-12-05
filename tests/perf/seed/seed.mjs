#!/usr/bin/env node
/**
 * Volume data for performance tests: Small, Medium and Large.
 *
 *   PERF_SEED_DATABASE_URL=postgres://owner@localhost:5432/ngo_perf \
 *     node tests/perf/seed/seed.mjs --size medium --tenant riverbank
 *
 * The connection must be the table owner (the role that ran the migrations), which is how
 * utilities/seed/riverbank.sql writes. That role is not subject to row-level security, so this
 * script sets the tenant on every row itself.
 *
 * The organisation named by --tenant must already exist with the Donations module enabled and
 * a fiscal year open (utilities/seed/riverbank.sql does this, and so does `npm run measure -- serve`).
 * This script adds, for that organisation:
 *   donors and donations (60% paid, 30% raised, 10% cancelled),
 *   a balanced journal entry, a receipt and its issuer for every paid donation,
 *   manual journal entries up to the journal target, audit_event rows,
 * and, across the platform, platform_audit rows. It also adds filler organisations
 * ("perf-filler-NN", status active) holding records and audit rows only, so row-level security
 * and the planner see a realistic spread of organisations. Fillers have no definitions or members.
 *
 * Sizes (per the performance test plan, section 5):
 *                    small     medium     large
 *   records           1,000     50,000     500,000   (donors 20%, donations 80%)
 *   journal entries   2,000    100,000   1,000,000
 *   audit_event      10,000    500,000   5,000,000
 *   platform_audit    5,000    200,000   2,000,000
 *   filler orgs          19          4           0   (each holds 10% of the records and audit rows)
 *
 * --scale 0.01 multiplies every volume, for a quick check of this script.
 * Every row it writes carries a recognisable marker (numbers start PDON/ or PDNR/, actors and
 * operators are perf-seed or perf.operator@example.test), so it can be told apart from real data.
 *
 * Refuses to run when the tenant already holds rows from an earlier run: drop and recreate the
 * database instead. Refuses a database that is not on this machine unless --confirm-database
 * names it exactly. Never run this against production.
 */
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const pg = loadPg();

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

export const SIZES = {
  small: { records: 1_000, journals: 2_000, audit: 10_000, platformAudit: 5_000, fillers: 19 },
  medium: { records: 50_000, journals: 100_000, audit: 500_000, platformAudit: 200_000, fillers: 4 },
  large: { records: 500_000, journals: 1_000_000, audit: 5_000_000, platformAudit: 2_000_000, fillers: 0 },
};

const BATCH = 5_000;
const DONOR_SHARE = 0.2;
// Donation number i is paid when i % 100 is 0-59, raised when 60-89 and cancelled when 90-99.
const PAID_PERCENT = 60;
const RAISED_PERCENT_END = 90;

/** How many of donations 1..n are paid. The SQL below applies the same rule, so counts and receipt numbers agree. */
export function paidCount(n) {
  const q = Math.floor(n / 100);
  const r = n % 100;
  return q * PAID_PERCENT + Math.min(r + 1, PAID_PERCENT) - 1;
}
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1', '[::1]'];

/** Plan for one organisation and for the platform, after scaling. Pure, so it is easy to test. */
export function plan(size, scale = 1) {
  const base = SIZES[size];
  if (!base) throw new Error(`--size must be one of ${Object.keys(SIZES).join(', ')}.`);
  if (!(scale > 0 && scale <= 10)) throw new Error('--scale must be greater than 0 and at most 10.');
  const n = (value) => Math.max(1, Math.round(value * scale));
  const records = n(base.records);
  const donors = Math.max(1, Math.round(records * DONOR_SHARE));
  const donations = Math.max(1, records - donors);
  const paid = paidCount(donations);
  const journals = Math.max(n(base.journals), paid);
  return {
    donors,
    donations,
    paid,
    manualJournals: journals - paid,
    audit: n(base.audit),
    platformAudit: n(base.platformAudit),
    fillers: base.fillers,
    fillerRecords: Math.max(2, Math.round(records / 10)),
    fillerAudit: Math.max(1, Math.round(n(base.audit) / 10)),
  };
}

function parseArgs(argv) {
  const options = { size: undefined, tenant: undefined, scale: 1, confirmDatabase: undefined, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined || next.startsWith('--')) throw new Error(`${arg} needs a value.`);
      return next;
    };
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--size') options.size = value();
    else if (arg === '--tenant') options.tenant = value();
    else if (arg === '--scale') options.scale = Number(value());
    else if (arg === '--confirm-database') options.confirmDatabase = value();
    else throw new Error(`Unknown argument '${arg}'. Try --help.`);
  }
  return options;
}

const HELP = `Volume data for performance tests.

  PERF_SEED_DATABASE_URL=<owner connection string> node tests/perf/seed/seed.mjs --size small|medium|large --tenant <key>

  --size              small, medium or large (see the header of this file for the volumes)
  --tenant            key of an existing organisation with Donations enabled and a fiscal year open
  --scale <number>    multiply every volume (0 < n <= 10); 0.01 is a quick check
  --confirm-database  required when the database is not on this machine: its exact name

Connection: PERF_SEED_DATABASE_URL, else OWNER_DATABASE_URL.
`;

const log = (message) => console.log(`${new Date().toISOString().slice(11, 19)}  ${message}`);

async function timed(label, fn) {
  const started = Date.now();
  const result = await fn();
  log(`${label} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
  return result;
}

/** Runs one SQL file's worth of work in its own transaction. */
async function inTransaction(client, fn) {
  await client.query('begin');
  try {
    await fn();
    await client.query('commit');
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  }
}

const FIRST_NAMES = ['Asha', 'Ravi', 'Meera', 'Kiran', 'Latha', 'Imran', 'Priya', 'Arjun', 'Sunita', 'Farah', 'Dev', 'Nisha', 'Vikram', 'Anita', 'Rohan', 'Kavya', 'Hari', 'Zoya', 'Mohan', 'Tara'];
const LAST_NAMES = ['Menon', 'Kumar', 'Iyer', 'Rao', 'Shah', 'Khan', 'Nair', 'Das', 'Patel', 'Singh', 'Reddy', 'Bose', 'Joshi', 'Gupta', 'Pillai', 'Sen', 'Verma', 'Mehta', 'Roy', 'Naik'];
const CITIES = ['Bengaluru', 'Mysuru', 'Chennai', 'Pune', 'Kochi', 'Mumbai', 'Delhi', 'Hyderabad'];
const METHODS = ['cash', 'bank_transfer', 'upi', 'cheque', 'online'];

/** SQL fragments for a generated donor name, shared by donor and donation inserts. */
const NAME_SQL = (n) =>
  `(select (${sqlArray(FIRST_NAMES)})[1 + (${n}) % 20] || ' ' || (${sqlArray(LAST_NAMES)})[1 + ((${n}) / 20) % 20])`;
const sqlArray = (items) => `array[${items.map((item) => `'${item}'`).join(',')}]`;

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(HELP);
    return;
  }
  if (!options.size || !options.tenant) throw new Error('--size and --tenant are required. Try --help.');
  const p = plan(options.size, options.scale);
  const connectionString = process.env.PERF_SEED_DATABASE_URL || process.env.OWNER_DATABASE_URL;
  if (!connectionString) throw new Error('Set PERF_SEED_DATABASE_URL (or OWNER_DATABASE_URL) to the owner connection string.');

  const url = new URL(connectionString);
  const database = decodeURIComponent(url.pathname.replace(/^\//, ''));
  if (!LOCAL_HOSTS.includes(url.hostname) && options.confirmDatabase !== database) {
    throw new Error(`The database host is ${url.hostname}, not this machine. Re-run with --confirm-database ${database} if this is a performance-test database.`);
  }

  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    log(`Connected to ${url.hostname}/${database} as ${decodeURIComponent(url.username) || '(default)'}`);
    await client.query("set statement_timeout = 0; set synchronous_commit = off; set lock_timeout = '10s'");

    const found = await client.query('select id from tenant where key = $1', [options.tenant]);
    if (found.rowCount === 0) throw new Error(`Organisation '${options.tenant}' does not exist in ${database}.`);
    const tenantId = found.rows[0].id;

    const already = await client.query("select 1 from record where tenant_id = $1 and (number like 'PDON/%' or number like 'PDNR/%') limit 1", [tenantId]);
    if (already.rowCount > 0) throw new Error(`Organisation '${options.tenant}' already holds seeded rows. Drop and recreate the database to seed it again.`);

    const context = await loadContext(client, tenantId, options.tenant);
    log(`Plan (${options.size}${options.scale === 1 ? '' : ` x ${options.scale}`}): ${p.donors} donors, ${p.donations} donations (${p.paid} paid), ${p.paid + p.manualJournals} journal entries, ${p.audit} audit events, ${p.platformAudit} platform audit rows, ${p.fillers} filler organisations`);

    await timed('donors', () => seedDonors(client, tenantId, context, p));
    await timed('donations, journals and receipts', () => seedDonations(client, tenantId, context, p));
    if (p.manualJournals > 0) await timed('manual journal entries', () => seedManualJournals(client, tenantId, context, p));
    await timed('audit events', () => seedAudit(client, tenantId, p.audit, p.donations));
    const fillerIds = await timed('filler organisations', () => seedFillers(client, p, options.tenant));
    await timed('platform audit', () => seedPlatformAudit(client, [tenantId, ...fillerIds], p.platformAudit));
    await timed('counters', () => advanceCounters(client, tenantId, context, p));
    await timed('analyze', () =>
      client.query('analyze record, journal_entry, journal_line, receipt, receipt_issuer, audit_event, platform_audit, ledger_account, tenant'),
    );

    const totals = await client.query(
      `select (select count(*) from record where tenant_id = $1) as records,
              (select count(*) from journal_entry where tenant_id = $1) as journals,
              (select count(*) from audit_event where tenant_id = $1) as audit,
              (select count(*) from platform_audit) as platform_audit,
              (select count(*) from tenant) as tenants`,
      [tenantId],
    );
    log(`Done. ${options.tenant} now holds: ${JSON.stringify(totals.rows[0])}`);
  } finally {
    await client.end();
  }
}

/** Facts about the organisation that every insert needs. Fails early with a clear message. */
async function loadContext(client, tenantId, tenantKey) {
  const schema = await client.query(
    `select key, version from definition
      where tenant_id = $1 and kind = 'recordType' and key in ('donor', 'donation') and status = 'published'`,
    [tenantId],
  );
  const version = Object.fromEntries(schema.rows.map((row) => [row.key, row.version]));
  if (!version.donor || !version.donation) {
    throw new Error(`Organisation '${tenantKey}' has no published donor and donation record types. Enable the Donations module first.`);
  }
  const accounts = await client.query('select code, id from ledger_account where tenant_id = $1', [tenantId]);
  const account = Object.fromEntries(accounts.rows.map((row) => [row.code, row.id]));
  for (const code of ['BANK', 'CASH', 'DONATION_INCOME']) {
    if (!account[code]) throw new Error(`Organisation '${tenantKey}' has no ledger account ${code}.`);
  }
  const series = await client.query("select 1 from receipt_series where tenant_id = $1 and key = 'donation-receipt'", [tenantId]);
  if (series.rowCount === 0) throw new Error(`Organisation '${tenantKey}' has no 'donation-receipt' receipt series.`);

  const today = new Date().toISOString().slice(0, 10);
  const period = await client.query(
    `select id, key, starts_on::text as starts_on, ends_on::text as ends_on from fiscal_period
      where tenant_id = $1 and status = 'open' and starts_on <= $2::date and ends_on >= $2::date`,
    [tenantId, today],
  );
  if (period.rowCount === 0) throw new Error(`Organisation '${tenantKey}' has no open fiscal period that contains today (${today}).`);
  const row = period.rows[0];
  const days = Math.max(1, Math.round((Date.parse(today) - Date.parse(row.starts_on)) / 86_400_000) + 1);

  if (!account.PERF_EXPENSE) {
    const added = await client.query(
      "insert into ledger_account (tenant_id, code, name, type) values ($1, 'PERF_EXPENSE', 'Performance test expense', 'expense') on conflict (tenant_id, code) do nothing returning id",
      [tenantId],
    );
    account.PERF_EXPENSE = added.rows[0]?.id ?? (await client.query("select id from ledger_account where tenant_id = $1 and code = 'PERF_EXPENSE'", [tenantId])).rows[0].id;
  }
  const maxSeq = await client.query("select coalesce(max(seq), 0)::bigint as seq from receipt where tenant_id = $1 and series_key = 'donation-receipt' and period = $2", [tenantId, row.key]);
  const issuer = {
    displayName: 'Performance test organisation',
    legalName: null,
    contact: { email: null, phone: null, website: null },
    address: null,
    registrations: [],
    logo: null,
    signatory: null,
  };
  return {
    donorSchema: version.donor,
    donationSchema: version.donation,
    account,
    periodId: row.id,
    fy: row.key,
    fyStart: row.starts_on,
    days,
    receiptBase: Number(maxSeq.rows[0].seq),
    issuer,
    today,
  };
}

async function batches(total, fn) {
  for (let from = 1; from <= total; from += BATCH) {
    await fn(from, Math.min(total, from + BATCH - 1));
    if (total > BATCH * 4 && (from - 1) % (BATCH * 20) === 0 && from > 1) log(`  ${from - 1} / ${total}`);
  }
}

async function seedDonors(client, tenantId, ctx, p) {
  await batches(p.donors, (from, to) =>
    inTransaction(client, () =>
      client.query(
        `insert into record (id, tenant_id, type_key, schema_version, number, data, search_text, created_by, created_at, updated_at)
         select md5($1::text || ':donor:' || g.i)::uuid, $1::uuid, 'donor', $2::int, 'PDNR/' || lpad(g.i::text, 6, '0'),
                jsonb_build_object('name', n.name, 'email', 'donor' || g.i || '@perf.example.test', 'phone', '+91 9' || lpad((g.i % 100000000)::text, 9, '0'),
                                   'city', (${sqlArray(CITIES)})[1 + g.i % 8], 'notes', 'Performance test donor.', 'totalGiven', 0, 'donationCount', 0),
                lower('PDNR/' || lpad(g.i::text, 6, '0') || ' ' || n.name || ' donor' || g.i || '@perf.example.test'),
                'perf-seed', now() - (($3::int - g.i) * interval '20 seconds'), now() - (($3::int - g.i) * interval '20 seconds')
           from generate_series($4::int, $5::int) as g(i)
          cross join lateral (select ${NAME_SQL('g.i')} as name) n`,
        [tenantId, ctx.donorSchema, p.donors, from, to],
      ),
    ),
  );
}

async function seedDonations(client, tenantId, ctx, p) {
  await batches(p.donations, (from, to) =>
    inTransaction(client, async () => {
      // The temp table keeps the five inserts below on the same donation rows. It is dropped at commit.
      await client.query(
        `create temp table perf_batch on commit drop as
         select g.i,
                md5($1::text || ':donation:' || g.i)::uuid as id,
                md5($1::text || ':donor:' || g.di)::uuid as donor_id,
                'PDON/' || $5::text || '/' || lpad(g.i::text, 7, '0') as number,
                (100 + (g.i * 37) % 9900)::numeric(14, 2) as amount,
                case when g.i % 100 < ${PAID_PERCENT} then 'paid' when g.i % 100 < ${RAISED_PERCENT_END} then 'raised' else 'cancelled' end as status,
                (${sqlArray(METHODS)})[1 + g.i % ${METHODS.length}] as method,
                ($6::date + (g.i % $7::int)) as day,
                -- Donations before this one that are paid, so receipt numbers have no gaps.
                (g.i / 100) * ${PAID_PERCENT} + least(g.i % 100 + 1, ${PAID_PERCENT}) - 1 as paid_rank,
                n.name as donor_name
           from (select i, 1 + (i * 7919) % $4::int as di from generate_series($2::int, $3::int) as s(i)) g
          cross join lateral (select ${NAME_SQL('g.di')} as name) n`,
        [tenantId, from, to, p.donors, ctx.fy, ctx.fyStart, ctx.days],
      );
      await client.query(
        `insert into record (id, tenant_id, type_key, schema_version, number, status, data, workflow_key, search_text, created_by, created_at, updated_at)
         select b.id, $1::uuid, 'donation', $2::int, b.number, b.status,
                jsonb_build_object('donorName', b.donor_name, 'donor', b.donor_id, 'amount', b.amount, 'fee', 0, 'netAmount', b.amount)
                  || case when b.status = 'paid' then jsonb_build_object('method', b.method, 'paidOn', to_char(b.day, 'YYYY-MM-DD')) else '{}'::jsonb end,
                'donation', lower(b.number || ' ' || b.donor_name || ' ' || b.amount::text), 'perf-seed',
                b.day::timestamptz + interval '10 hours', b.day::timestamptz + interval '10 hours'
           from perf_batch b`,
        [tenantId, ctx.donationSchema],
      );
      await client.query(
        `insert into journal_entry (id, tenant_id, period_id, entry_date, memo, source_record_id, source_rule, created_by)
         select md5(b.id::text || ':je')::uuid, $1::uuid, $2::uuid, b.day, 'Donation ' || b.number || ' from ' || b.donor_name, b.id, 'donationPaid', 'perf-seed'
           from perf_batch b where b.status = 'paid'`,
        [tenantId, ctx.periodId],
      );
      await client.query(
        `insert into journal_line (tenant_id, entry_id, account_id, debit, credit)
         select $1::uuid, md5(b.id::text || ':je')::uuid, case when b.method = 'cash' then $3::uuid else $4::uuid end, b.amount, 0
           from perf_batch b where b.status = 'paid'
         union all
         select $1::uuid, md5(b.id::text || ':je')::uuid, $2::uuid, 0, b.amount
           from perf_batch b where b.status = 'paid'`,
        [tenantId, ctx.account.DONATION_INCOME, ctx.account.CASH, ctx.account.BANK],
      );
      await client.query(
        `insert into receipt (id, tenant_id, series_key, period, seq, number, record_id, amount, receipt_date, issued_by)
         select md5(b.id::text || ':receipt')::uuid, $1::uuid, 'donation-receipt', $2::text, $3::bigint + b.paid_rank,
                'RCPT/' || $2::text || '/' || case when $3::bigint + b.paid_rank < 100000 then lpad(($3::bigint + b.paid_rank)::text, 5, '0') else ($3::bigint + b.paid_rank)::text end,
                b.id, b.amount, b.day, 'perf-seed'
           from perf_batch b where b.status = 'paid'`,
        [tenantId, ctx.fy, ctx.receiptBase],
      );
      await client.query(
        `insert into receipt_issuer (receipt_id, tenant_id, issuer)
         select md5(b.id::text || ':receipt')::uuid, $1::uuid, $2::jsonb from perf_batch b where b.status = 'paid'`,
        [tenantId, JSON.stringify(ctx.issuer)],
      );
    }),
  );
}

async function seedManualJournals(client, tenantId, ctx, p) {
  await batches(p.manualJournals, (from, to) =>
    inTransaction(client, async () => {
      await client.query(
        `insert into journal_entry (id, tenant_id, period_id, entry_date, memo, created_by)
         select md5($1::text || ':manual:' || i)::uuid, $1::uuid, $2::uuid, $3::date + (i % $4::int), 'Performance test journal ' || i, 'perf-seed'
           from generate_series($5::int, $6::int) as g(i)`,
        [tenantId, ctx.periodId, ctx.fyStart, ctx.days, from, to],
      );
      await client.query(
        `insert into journal_line (tenant_id, entry_id, account_id, debit, credit)
         select $1::uuid, md5($1::text || ':manual:' || i)::uuid, $2::uuid, 10 + (i % 500), 0 from generate_series($4::int, $5::int) as g(i)
         union all
         select $1::uuid, md5($1::text || ':manual:' || i)::uuid, $3::uuid, 0, 10 + (i % 500) from generate_series($4::int, $5::int) as g(i)`,
        [tenantId, ctx.account.PERF_EXPENSE, ctx.account.BANK, from, to],
      );
    }),
  );
}

async function seedAudit(client, tenantId, total, donations) {
  await batches(total, (from, to) =>
    inTransaction(client, () =>
      client.query(
        `insert into audit_event (tenant_id, actor_id, action, entity, entity_id, before, after, at)
         select $1::uuid, 'perf-seed', (array['create', 'update', 'update', 'transition'])[1 + i % 4], 'record',
                md5($1::text || ':donation:' || (1 + (i * 31) % $2::int))::uuid::text,
                case when i % 4 = 0 then null else jsonb_build_object('status', 'raised', 'amount', 100 + i % 900) end,
                jsonb_build_object('status', (array['raised', 'paid', 'cancelled'])[1 + i % 3], 'amount', 100 + i % 900, 'note', 'Performance test audit row ' || i),
                now() - ((($3::int - i) % 180000) * interval '2 minutes')
           from generate_series($4::int, $5::int) as g(i)`,
        [tenantId, donations, total, from, to],
      ),
    ),
  );
}

async function seedFillers(client, p, mainKey) {
  const ids = [];
  for (let k = 1; k <= p.fillers; k++) {
    const key = `perf-filler-${String(k).padStart(2, '0')}`;
    const existing = await client.query('select id from tenant where key = $1', [key]);
    let id = existing.rows[0]?.id;
    if (!id) {
      const created = await client.query("insert into tenant (key, name, status) values ($1, $2, 'active') returning id", [key, `Performance filler ${String(k).padStart(2, '0')}`]);
      id = created.rows[0].id;
    }
    ids.push(id);
    const has = await client.query('select 1 from record where tenant_id = $1 limit 1', [id]);
    if (has.rowCount > 0) continue;
    await batches(p.fillerRecords, (from, to) =>
      inTransaction(client, () =>
        client.query(
          `insert into record (id, tenant_id, type_key, schema_version, number, status, data, search_text, created_by, created_at)
           select md5($1::text || ':r:' || i)::uuid, $1::uuid, case when i % 5 = 0 then 'donor' else 'donation' end, 1,
                  'PFIL/' || lpad(i::text, 7, '0'), case when i % 5 = 0 then null else 'raised' end,
                  jsonb_build_object('name', ${NAME_SQL('i')}, 'amount', 100 + i % 900),
                  lower('PFIL/' || lpad(i::text, 7, '0') || ' ' || ${NAME_SQL('i')}), 'perf-seed',
                  now() - (i * interval '1 minute')
             from generate_series($2::int, $3::int) as g(i)`,
          [id, from, to],
        ),
      ),
    );
    await batches(p.fillerAudit, (from, to) =>
      inTransaction(client, () =>
        client.query(
          `insert into audit_event (tenant_id, actor_id, action, entity, entity_id, after, at)
           select $1::uuid, 'perf-seed', 'create', 'record', md5($1::text || ':r:' || (1 + i % $4::int))::uuid::text,
                  jsonb_build_object('note', 'Performance test audit row ' || i), now() - (i * interval '3 minutes')
             from generate_series($2::int, $3::int) as g(i)`,
          [id, from, to, p.fillerRecords],
        ),
      ),
    );
  }
  if (p.fillers > 0) log(`  ${p.fillers} filler organisations beside ${mainKey}`);
  return ids;
}

async function seedPlatformAudit(client, tenantIds, total) {
  await batches(total, (from, to) =>
    inTransaction(client, () =>
      client.query(
        `insert into platform_audit (operator, action, tenant_id, request_id, detail, at)
         select 'perf.operator@example.test',
                (array['organisation.view', 'organisation.status', 'audit.export', 'sign_in.update', 'operator.list'])[1 + i % 5],
                ($1::uuid[])[1 + i % $2::int], 'perf-' || i,
                jsonb_build_object('note', 'Performance test platform audit row ' || i), now() - (($3::int - i) * interval '1 minute')
           from generate_series($4::int, $5::int) as g(i)`,
        [tenantIds, tenantIds.length, total, from, to],
      ),
    ),
  );
}

/** App-created records and receipts must not reuse a number this script took. */
async function advanceCounters(client, tenantId, ctx, p) {
  await client.query(
    `insert into sequence_counter (tenant_id, key, period, next_value) values ($1, 'receipt:donation-receipt', $2, $3)
     on conflict (tenant_id, key, period) do update set next_value = greatest(sequence_counter.next_value, excluded.next_value)`,
    [tenantId, ctx.fy, ctx.receiptBase + p.paid + 1],
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(`\n${error.message}`);
    process.exitCode = 1;
  });
}

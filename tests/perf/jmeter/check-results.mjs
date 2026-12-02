#!/usr/bin/env node
/**
 * Reads a JMeter results file (CSV .jtl), prints a table per request, and exits 1 when the run misses its targets.
 *
 *   node tests/perf/jmeter/check-results.mjs results.jtl [--thresholds thresholds.json] [--max-users 5] [--expect-users 5]
 *        [--title Console] [--signin-label AUTH-05] [--work-prefix OP-] [--report-only-p95] [--drift-pct 50] [--public]
 *
 * --public is for logs anyone can read: a failed request is described by its response code only, never by the
 * response or assertion message, which can quote what the server sent.
 *
 * Checks:
 *   - the highest number of active users in any sample is at most --max-users (default 5);
 *   - exactly --expect-users users signed in (successful samples of --signin-label, default AUTH-05), when given;
 *   - some request whose label starts with a --work-prefix (comma separated, default OP-) ran after sign-in;
 *   - the error rate over every non-informational request is at most errorRatePct;
 *   - each request's 95th percentile is within its limit (once it has minSamplesForP95 samples).
 * "SETUP-" requests (the cold start) are shown but never fail the run.
 * When GITHUB_STEP_SUMMARY is set, the table is added to the job summary as well.
 */
import { appendFileSync, readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const file = args[0]?.startsWith('--') ? undefined : args[0];
const option = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};
if (!file) {
  console.error('Usage: check-results.mjs results.jtl [--thresholds file.json] [--max-users 5] [--expect-users N]');
  process.exit(2);
}
const thresholdsFile = option('thresholds', new URL('./thresholds.json', import.meta.url));
const thresholds = JSON.parse(readFileSync(thresholdsFile, 'utf8'));
const title = option('title', 'Console');
const signinLabel = option('signin-label', 'AUTH-05');
const workPrefixes = option('work-prefix', 'OP-').split(',').map((p) => p.trim()).filter(Boolean);
// Stress and spike runs are meant to push past the targets, so p95 over a limit is shown and does not fail the run.
const reportOnlyP95 = args.includes('--report-only-p95');
// Soak runs: fail when a request's p95 in the last quarter is this many percent above its first quarter.
const driftPct = option('drift-pct') === undefined ? undefined : Number(option('drift-pct'));
const MIN_DRIFT_SAMPLES = 20;
const publicLog = args.includes('--public');
const maxUsers = Number(option('max-users', 5));
const expectUsers = option('expect-users') === undefined ? undefined : Number(option('expect-users'));

/** RFC 4180: quoted fields may hold commas, doubled quotes and line breaks. */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

let text;
try {
  text = readFileSync(file, 'utf8');
} catch (error) {
  console.error(`Cannot read the results file ${file}: ${error.code ?? error.message}. Did JMeter run?`);
  process.exit(2);
}
const [header, ...records] = parseCsv(text);
if (!header || !header.includes('label') || !header.includes('elapsed')) {
  console.error(`${file} does not look like a JMeter CSV results file (needs a header with label and elapsed).`);
  process.exit(2);
}
const col = (name) => header.indexOf(name);
const [cLabel, cElapsed, cSuccess, cCode, cAll, cMessage, cFailure, cTime] = ['label', 'elapsed', 'success', 'responseCode', 'allThreads', 'responseMessage', 'failureMessage', 'timeStamp'].map(col);
const samples = records.map((r) => ({
  label: r[cLabel],
  elapsed: Number(r[cElapsed]),
  time: cTime >= 0 ? Number(r[cTime]) : NaN,
  ok: r[cSuccess] === 'true',
  code: r[cCode],
  active: cAll >= 0 ? Number(r[cAll]) : 0,
  why: (publicLog ? [r[cCode]] : [r[cCode], r[cFailure] || r[cMessage]]).filter(Boolean).join(' ').replace(/[*\s]+/g, ' ').trim().slice(0, publicLog ? 80 : 160),
}));
if (!samples.length) {
  console.error('The results file has no samples.');
  process.exit(1);
}

const idOf = (label) => label.split(' ')[0];
const informational = (label) => thresholds.informationalPrefixes.some((p) => label.startsWith(p));
const limitFor = (label) => {
  const id = idOf(label);
  const key = Object.keys(thresholds.p95Ms).filter((k) => id.startsWith(k)).sort((a, b) => b.length - a.length)[0];
  return key ? thresholds.p95Ms[key] : thresholds.defaultP95Ms;
};
const percentile = (sorted, p) => sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)];

const byLabel = new Map();
for (const s of samples) {
  if (!byLabel.has(s.label)) byLabel.set(s.label, []);
  byLabel.get(s.label).push(s);
}

const failures = [];
const firstErrors = [];
const rows = [];
for (const [label, list] of [...byLabel].sort((a, b) => a[0].localeCompare(b[0]))) {
  const times = list.map((s) => s.elapsed).sort((a, b) => a - b);
  const errors = list.filter((s) => !s.ok).length;
  const p95 = percentile(times, 0.95);
  const info = informational(label);
  const limit = limitFor(label);
  const firstError = list.find((s) => !s.ok);
  if (firstError) firstErrors.push(`${label}: ${errors} of ${list.length} failed, first: ${firstError.why || 'no message'}`);
  let verdict = info ? 'info' : 'pass';
  if (!info && list.length >= thresholds.minSamplesForP95 && p95 > limit) {
    if (reportOnlyP95) verdict = 'over (report only)';
    else {
      verdict = 'FAIL';
      failures.push(`${label}: p95 ${p95} ms is over ${limit} ms.`);
    }
  } else if (!info && list.length < thresholds.minSamplesForP95) verdict = 'few samples';
  rows.push({
    label, count: list.length, errors,
    avg: Math.round(times.reduce((a, b) => a + b, 0) / times.length),
    p50: percentile(times, 0.5), p95, p99: percentile(times, 0.99), max: times.at(-1),
    limit: info ? '-' : limit, verdict,
  });
}

const counted = samples.filter((s) => !informational(s.label));
const errorCount = counted.filter((s) => !s.ok).length;
const errorPct = counted.length ? (errorCount / counted.length) * 100 : 100;
if (errorPct > thresholds.errorRatePct) failures.push(`Error rate ${errorPct.toFixed(2)}% is over ${thresholds.errorRatePct}%.`);

// reduce, not Math.max(...list): a long run has more samples than a function call can take as arguments.
const peak = samples.reduce((highest, s) => Math.max(highest, s.active), 0);
if (peak > maxUsers) failures.push(`${peak} users were active at once; the most allowed is ${maxUsers}.`);

const signedIn = samples.filter((s) => s.label.startsWith(signinLabel) && s.ok).length;
if (expectUsers !== undefined && signedIn !== expectUsers) failures.push(`${signedIn} users signed in; expected ${expectUsers}.`);

const work = counted.filter((s) => workPrefixes.some((p) => s.label.startsWith(p))).length;
if (work === 0) failures.push(`No requests labelled ${workPrefixes.join(' or ')} ran after sign-in.`);

// Soak: does a request get slower as the run goes on? Compares its p95 in the first and last quarter of the run.
// Needs enough samples in each quarter, and an increase of more than 100 ms, so noise does not fail a run.
const driftRows = [];
if (driftPct !== undefined) {
  const timed = counted.filter((s) => Number.isFinite(s.time));
  if (!timed.length) failures.push('The results file has no timeStamp column, so drift cannot be checked.');
  else {
    const start = timed.reduce((low, s) => Math.min(low, s.time), Infinity);
    const end = timed.reduce((high, s) => Math.max(high, s.time), -Infinity);
    const firstEnd = start + (end - start) * 0.25;
    const lastStart = start + (end - start) * 0.75;
    for (const [label, list] of [...byLabel].sort((a, b) => a[0].localeCompare(b[0]))) {
      if (informational(label)) continue;
      const first = list.filter((s) => s.time <= firstEnd).map((s) => s.elapsed).sort((a, b) => a - b);
      const last = list.filter((s) => s.time >= lastStart).map((s) => s.elapsed).sort((a, b) => a - b);
      if (first.length < MIN_DRIFT_SAMPLES || last.length < MIN_DRIFT_SAMPLES) continue;
      const before = percentile(first, 0.95);
      const after = percentile(last, 0.95);
      const worse = after > before * (1 + driftPct / 100) && after - before > 100;
      driftRows.push({ label, before, after, change: before ? Math.round(((after - before) / before) * 100) : 0, verdict: worse ? 'FAIL' : 'pass' });
      if (worse) failures.push(`${label}: p95 rose from ${before} ms in the first quarter to ${after} ms in the last (limit +${driftPct}%).`);
    }
    if (!driftRows.length) failures.push(`Drift could not be checked: no request had ${MIN_DRIFT_SAMPLES} samples in both the first and last quarter. Run longer.`);
  }
}

const lines = [
  `### ${title} performance results: ${failures.length ? 'FAILED' : 'passed'}`,
  '',
  `${counted.length} requests, ${errorCount} errors (${errorPct.toFixed(2)}%), peak ${peak} active users, ${signedIn} users signed in.`,
  '',
  '| Request | Count | Errors | Avg ms | p50 ms | p95 ms | p99 ms | Max ms | p95 limit | Result |',
  '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |',
  ...rows.map((r) => `| ${r.label} | ${r.count} | ${r.errors} | ${r.avg} | ${r.p50} | ${r.p95} | ${r.p99} | ${r.max} | ${r.limit} | ${r.verdict} |`),
  ...(driftRows.length
    ? [
        '',
        `**Drift** (p95 in the last quarter of the run against the first; fails above +${driftPct}% and +100 ms):`,
        '',
        '| Request | First quarter p95 ms | Last quarter p95 ms | Change | Result |',
        '| --- | ---: | ---: | ---: | --- |',
        ...driftRows.map((r) => `| ${r.label} | ${r.before} | ${r.after} | ${r.change > 0 ? '+' : ''}${r.change}% | ${r.verdict} |`),
      ]
    : []),
  '',
  ...(failures.length ? ['**Misses:**', ...failures.map((f) => `- ${f}`)] : ['All targets met.']),
  ...(firstErrors.length ? ['', '**Failed requests:**', ...firstErrors.map((f) => `- ${f}`)] : []),
  '',
  `Targets are the proposed ones in \`${String(thresholdsFile).split(/[\\/]/).pop()}\`.`,
];
const report = lines.join('\n');
console.log(report);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report + '\n');
process.exit(failures.length ? 1 : 0);

#!/usr/bin/env node
/**
 * Writes the JMeter plans from their definitions in this folder.
 *
 *   node tests/perf/jmeter/generator/generate.mjs            write every .jmx
 *   node tests/perf/jmeter/generator/generate.mjs --check    fail if a committed .jmx is not what the generator produces
 *
 * Edit the *-plan.mjs files, not the .jmx files. Run --check in a pull request to catch a hand edit.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { consolePlan } from './console-plan.mjs';
import { mainPlan } from './main-plan.mjs';

const folder = new URL('../', import.meta.url);
const plans = [
  { file: 'console-5-users.jmx', build: consolePlan },
  { file: 'main-app.jmx', build: mainPlan },
];

const check = process.argv.includes('--check');
let stale = 0;
for (const { file, build } of plans) {
  const path = fileURLToPath(new URL(file, folder));
  const xml = build();
  if (check) {
    let current = '';
    try {
      current = readFileSync(path, 'utf8');
    } catch {
      /* missing counts as stale */
    }
    if (current.replace(/\r\n/g, '\n') !== xml) {
      console.error(`${file} is not what the generator produces. Run node tests/perf/jmeter/generator/generate.mjs.`);
      stale += 1;
    } else {
      console.log(`${file} is up to date`);
    }
  } else {
    writeFileSync(path, xml);
    console.log(`wrote ${file} (${xml.split('\n').length - 1} lines)`);
  }
}
process.exitCode = stale ? 1 : 0;

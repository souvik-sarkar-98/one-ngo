/**
 * Continuous integration test and build gate.
 *
 *   npm run ci
 *   npm run ci -- --skip-integration-tests
 */
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const args = process.argv.slice(2).filter((arg) => arg !== '--');
const known = new Set(['--skip-integration-tests']);
const unknown = args.find((arg) => !known.has(arg));
if (unknown) {
  console.error(`Unknown option: ${unknown}. Supported flags: --skip-integration-tests`);
  process.exit(1);
}

const skipIntegration =
  args.includes('--skip-integration-tests') ||
  process.env.npm_config_skip_integration_tests === 'true';

// Clear the npm config variable so child npm invocations do not warn.
delete process.env.npm_config_skip_integration_tests;

function runNpm(npmArgs) {
  const npmCli = process.env.npm_execpath;
  const result = npmCli
    ? spawnSync(process.execPath, [npmCli, ...npmArgs], { cwd: root, stdio: 'inherit' })
    : spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', npmArgs, { cwd: root, stdio: 'inherit', shell: true });

  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

runNpm(['run', 'typecheck']);
runNpm(['run', 'build:server']);
runNpm(['run', 'web:build']);
runNpm(['run', 'operator:web:build']);
runNpm(['run', 'operator:server:build']);

if (skipIntegration) {
  runNpm(['test', '--', '--project', '!integration']);
} else {
  runNpm(['test']);
}

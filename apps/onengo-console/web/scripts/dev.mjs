/**
 * Starts the operator console Angular app on port 4400 and proxies /op to the console API on port 9090.
 * Pass --port or --api-port to use another port.
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const webDir = join(dirname(fileURLToPath(import.meta.url)), '..');

function fail(message) {
  console.error(message);
  process.exit(1);
}

function portValue(raw, flag) {
  if (!raw || !/^\d+$/.test(raw)) fail(`Use ${flag} <port>.`);
  const port = Number(raw);
  if (port < 1 || port > 65535) fail(`${flag} must be a port from 1 to 65535.`);
  return port;
}

function takePort(argv, flag) {
  const index = argv.indexOf(flag);
  if (index === -1) return undefined;
  const port = portValue(argv[index + 1], flag);
  argv.splice(index, 2);
  return port;
}

const argv = process.argv.slice(2);
const port = takePort(argv, '--port') ?? 4400;
const apiPort = takePort(argv, '--api-port') ?? 9090;
if (argv.length) fail(`Unknown option ${argv[0]}. Use --port and --api-port.`);

let ng;
try {
  ng = createRequire(import.meta.url).resolve('@angular/cli/bin/ng.js');
} catch {
  fail('Install dependencies at the repository root (npm install).');
}
const child = spawn(process.execPath, [ng, 'serve', '--port', String(port), '--host', '127.0.0.1'], {
  cwd: webDir,
  env: { ...process.env, CONSOLE_API_PORT: String(apiPort) },
  stdio: 'inherit',
});
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));

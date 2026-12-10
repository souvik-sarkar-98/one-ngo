// Packages both built servers into the bundle the public deploy repository
// downloads from this repository's Release. Run it after `npm run build:server`
// and `npm run operator:server:build`.
//
//   node .github/scripts/package-release.mjs <version> <out-dir>
//
// Writes <out-dir>/onengo-<version>.tgz and <out-dir>/onengo-<version>.tgz.sha256:
//
//   manifest.json        { version, commit, builtAt, node }
//   main/package.json    the server's dist/package.json, version set to this release
//   main/dist/           bundled server, bootstrap, deploy step, product/, web/
//   main/app.yaml        App Engine manifest, placeholders unfilled
//   main/cron.yaml
//   console/package.json
//   console/dist/
//   console/app.yaml
//
// The deploy repository is public, so the bundle must carry build output only:
// it stops on a source map, a TypeScript file, a src/ folder, or a manifest
// whose placeholders have been filled in.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join, relative } from 'node:path';

const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(-develop\.[0-9]+)?$/;

const servers = [
  { name: 'main', dir: 'apps/onengo/server', files: ['app.yaml', 'cron.yaml'], placeholder: 'REPLACE_WITH_SERVICE_ACCOUNT' },
  { name: 'console', dir: 'apps/onengo-console/server', files: ['app.yaml'], placeholder: 'REPLACE_WITH_CONSOLE_SERVICE_ACCOUNT' },
];

// Secret names may never appear in a manifest; their values live in Secret Manager.
// (OWNER|SYSTEM|RUNTIME)_DATABASE_URL also covers CONSOLE_SYSTEM_ and CONSOLE_RUNTIME_DATABASE_URL.
const SECRET_NAMES = /(OWNER|SYSTEM|RUNTIME)_DATABASE_URL|TOKEN_SECRET|ENCRYPTION_KEY|CLIENT_SECRET/;

const [version, outDir] = process.argv.slice(2);
if (!version || !outDir) {
  console.error('Usage: node .github/scripts/package-release.mjs <version> <out-dir>');
  process.exit(2);
}
if (!VERSION.test(version)) {
  console.error(`'${version}' is not a release version such as 1.2.0 or 1.2.0-develop.3.`);
  process.exit(2);
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

function run(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  if (result.status !== 0) fail(`${command} ${args.join(' ')} failed: ${(result.stderr || result.error?.message || '').trim()}`);
  return result.stdout.trim();
}

async function walk(dir) {
  const found = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(path, ...(await walk(path)));
    else found.push(path);
  }
  return found;
}

const commit = process.env.GITHUB_SHA || run('git', ['rev-parse', 'HEAD']);
if (!/^[0-9a-f]{40}$/.test(commit)) fail(`'${commit}' is not a commit SHA.`);

const staging = join(outDir, 'bundle');
await rm(staging, { recursive: true, force: true });
await mkdir(staging, { recursive: true });

for (const server of servers) {
  const dist = join(server.dir, 'dist');
  const builtPackage = join(dist, 'package.json');
  try {
    await stat(builtPackage);
  } catch {
    fail(`${builtPackage} is missing. Build the servers first.`);
  }
  const dest = join(staging, server.name);
  await cp(dist, join(dest, 'dist'), { recursive: true });
  const pkg = JSON.parse(await readFile(builtPackage, 'utf8'));
  pkg.version = version;
  await writeFile(join(dest, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
  for (const file of server.files) {
    const text = await readFile(join(server.dir, file), 'utf8');
    if (file === 'app.yaml') {
      if (!text.includes(server.placeholder)) fail(`${server.dir}/app.yaml has no ${server.placeholder}: it looks filled in.`);
      if (SECRET_NAMES.test(text)) fail(`${server.dir}/app.yaml names a secret. Secrets belong in Secret Manager.`);
    }
    await writeFile(join(dest, file), text);
  }
}

// dist/web/ is what browsers download anyway; its stylesheets keep their src/ paths.
const browserAsset = (path) => /^[^/]+\/dist\/web\//.test(path) && /\.(css|woff2?|png|svg|ico)$|\/src(\/[^.]*)?$/.test(path);
const forbidden = (await walk(staging))
  .map((path) => relative(staging, path).replaceAll('\\', '/'))
  .filter((path) => /\.map$|\.tsx?$|(^|\/)src(\/|$)|(^|\/)node_modules(\/|$)|(^|\/)\.env/.test(path) && !browserAsset(path));
if (forbidden.length > 0) fail(`The bundle may hold build output only. Found:\n  ${forbidden.slice(0, 20).join('\n  ')}`);

await writeFile(join(staging, 'manifest.json'), `${JSON.stringify({
  version,
  commit,
  builtAt: new Date().toISOString(),
  node: '22',
}, null, 2)}\n`);

const archive = join(outDir, `onengo-${version}.tgz`);
await rm(archive, { force: true });
run('tar', ['-czf', archive, '-C', staging, '.']);
await rm(staging, { recursive: true, force: true });

const hash = createHash('sha256').update(await readFile(archive)).digest('hex');
await writeFile(`${archive}.sha256`, `${hash}  ${basename(archive)}\n`);

const { size } = await stat(archive);
console.log(`Packaged ${version} (${commit.slice(0, 10)}) as ${archive}, ${(size / 1024 / 1024).toFixed(1)} MB, sha256 ${hash}`);

/**
 * Copies the user guide and the files it loads into `generated/guide`. The web
 * build and `ng serve` publish that folder at the site root, so the guide opens
 * at /user-guide (the server and the dev proxy map that address to user-guide.html).
 * Runs before every build and before the dev server starts.
 */
import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const webDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const repo = join(webDir, '..', '..', '..');
const out = join(webDir, 'generated', 'guide');

/**
 * [source in the repository, path under the published root]. The docs pages link to each other and to these
 * assets with relative paths, so they are published together at the site root. index.html is not copied: the
 * web app owns the root address.
 */
const files = [
  ['docs/user-guide.html', 'user-guide.html'],
  ['docs/developer.html', 'developer.html'],
  ['docs/service-sandbox.html', 'service-sandbox.html'],
  ['docs/documents.html', 'documents.html'],
  ['docs/assets/docs.css', 'assets/docs.css'],
  ['docs/assets/docs.js', 'assets/docs.js'],
  ['packages/web-kit/src/styles/base.css', 'packages/web-kit/src/styles/base.css'],
  ['packages/web-kit/src/styles/tokens.css', 'packages/web-kit/src/styles/tokens.css'],
];

rmSync(out, { recursive: true, force: true });
for (const [from, to] of files) {
  const target = join(out, to);
  mkdirSync(dirname(target), { recursive: true });
  cpSync(join(repo, from), target);
}
console.log(`Copied the user guide to ${out}.`);

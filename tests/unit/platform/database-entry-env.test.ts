import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDeployDatabase, openOperatorDatabase, openServerDatabase } from '../../../packages/platform/src/composition/entry.js';
import { REPO_ROOT } from '../../support/paths.js';

const legacyOnly = { DATABASE_URL: 'postgres://owner:secret@localhost/ngo' };
const root = REPO_ROOT;

describe('process database credential cutover', () => {
  it('does not let the owner or legacy URL satisfy the main serving process', () => {
    expect(() => openServerDatabase(legacyOnly)).toThrow('Set SYSTEM_DATABASE_URL');
    expect(() => openServerDatabase({ ...legacyOnly, SYSTEM_DATABASE_URL: legacyOnly.DATABASE_URL })).toThrow('Set RUNTIME_DATABASE_URL');
  });

  it('requires the owner URL only for the deploy process', async () => {
    await expect(openDeployDatabase(legacyOnly)).rejects.toThrow('Set OWNER_DATABASE_URL');
  });

  it('does not let the owner or legacy URL satisfy the operator serving process', () => {
    expect(() => openOperatorDatabase(legacyOnly)).toThrow('Set CONSOLE_SYSTEM_DATABASE_URL');
    expect(() => openOperatorDatabase({ ...legacyOnly, CONSOLE_SYSTEM_DATABASE_URL: legacyOnly.DATABASE_URL })).toThrow('Set CONSOLE_RUNTIME_DATABASE_URL');
  });

  it('keeps owner credentials and migration entry points out of serving artifacts', () => {
    for (const app of ['onengo', 'onengo-console']) {
      const manifest = readFileSync(join(root, 'apps', app, 'server/app.yaml'), 'utf8');
      const main = readFileSync(join(root, 'apps', app, 'server/src/main.ts'), 'utf8');
      expect(manifest).not.toContain('OWNER_DATABASE_URL');
      expect(main).not.toMatch(/openDeployDatabase|prepareDeployment|migrat|withMigratorClient/);
    }
    const roles = readFileSync(join(root, 'packages/platform/migrations/001_core.sql'), 'utf8');
    expect(roles).toContain('nologin nosuperuser nocreatedb nocreaterole noinherit nobypassrls');
    expect(roles).not.toMatch(/grant\s+(create|all).*ngo_(?:main|operator)/i);
  });
});

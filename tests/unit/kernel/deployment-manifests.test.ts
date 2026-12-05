import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from '../../support/paths.js';

const ROOT = REPO_ROOT;
const source = (path: string) => readFileSync(path, 'utf8');

/** Deploy manifests and entry-point text: owner credentials and the console access model, checked in the YAML and bootstrap files. Not source-code boundaries. */
describe('deployment credential boundaries', () => {
  const text = (path: string) => source(join(ROOT, path));

  it('keeps owner credentials out of both serving manifests and entry points', () => {
    const mainManifest = text('apps/onengo/server/app.yaml');
    const operatorManifest = text('apps/onengo-console/server/app.yaml');
    expect(mainManifest).toMatch(/service:\s*default/);
    expect(mainManifest).toMatch(/service_account:\s*REPLACE_WITH_SERVICE_ACCOUNT/);
    expect(operatorManifest).toMatch(/service:\s*console/);
    expect(operatorManifest).toMatch(/service_account:\s*REPLACE_WITH_CONSOLE_SERVICE_ACCOUNT/);
    expect(operatorManifest).not.toMatch(/ingress_settings/);
    // Secret values live in Secret Manager. The bootstrap reads them at start-up, so the manifests carry no secret names.
    // (OWNER|SYSTEM|RUNTIME)_DATABASE_URL also covers CONSOLE_SYSTEM_ and CONSOLE_RUNTIME_DATABASE_URL. Keep in step with .github/scripts/package-release.mjs.
    const secretNames = /(OWNER|SYSTEM|RUNTIME)_DATABASE_URL|TOKEN_SECRET|ENCRYPTION_KEY|CLIENT_SECRET/;
    for (const manifest of [mainManifest, operatorManifest]) {
      expect(manifest).toMatch(/entrypoint:\s*node --enable-source-maps dist\/bootstrap\.js/);
      expect(manifest).not.toMatch(secretNames);
    }
    for (const serving of [mainManifest, operatorManifest, text('apps/onengo/server/src/main.ts'), text('apps/onengo-console/server/src/main.ts'), text('apps/onengo/server/src/bootstrap.ts'), text('apps/onengo-console/server/src/bootstrap.ts')]) {
      expect(serving).not.toContain('OWNER_DATABASE_URL');
      expect(serving).not.toMatch(/(?:^|\s)DATABASE_URL\s*[:=]/);
    }
    expect(text('apps/onengo/server/src/deploy.ts')).toContain('openDeployDatabase(process.env)');
    expect(text('packages/platform/src/composition/entry.ts')).toContain("requiredDatabaseUrl(env, 'OWNER_DATABASE_URL')");
  });

  it('checks in the main cron and the public console service', () => {
    expect(text('apps/onengo/server/cron.yaml')).toMatch(/target:\s*default/);
    expect(text('apps/onengo/server/cron.yaml')).toMatch(/url:\s*\/internal\/tick\s+target:\s*console/);
    expect(text('apps/onengo-console/server/app.yaml')).toMatch(/service:\s*console/);
  });

  it('fails only the scheduled managed-index run on a failed build, never the deploy', () => {
    const deploy = text('apps/onengo/server/src/deploy.ts');
    expect(deploy).toContain('if (options.managedIndexesOnly) process.exitCode = managedIndexExitCode(run);');
    expect(deploy.match(/process\.exitCode = /g)).toHaveLength(2);
  });
});

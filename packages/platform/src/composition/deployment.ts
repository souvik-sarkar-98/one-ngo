import { join } from 'node:path';
import { transactions } from '../infrastructure/postgres/tx.js';
import { pgAuditTrail } from '../infrastructure/audit/audit-trail.js';
import { SecretKeys } from '@onengo/kernel/crypto';
import { reencryptStoredSecrets } from '../infrastructure/crypto/secret-rotation.js';
import type { Database } from '../infrastructure/postgres/db.js';
import { migrate, migrationStatus } from '../infrastructure/postgres/migrate.js';
import { assertNoIncompatibleNewerSchema, readSchemaCompatibility } from '../infrastructure/postgres/schema-compatibility.js';
import { PgDefinitionStore } from '../infrastructure/postgres/stores/definition-store.js';
import { ownerCapabilities } from '../infrastructure/postgres/tenant-directory.js';
import type { Logger } from '@onengo/kernel/ports';
import { DefinitionService } from '../runtime/definitions/definition-service.js';
import { IndexManager } from '../runtime/definitions/index-manager.js';
import { loadModulePackage, publishModulePackage, type ModulePackage } from '../runtime/definitions/package-loader.js';
import { SchemaRegistry } from '../runtime/definitions/schema-registry.js';
import type { Paths } from './infrastructure.js';

export type { ModulePackage };

export interface DeploymentOptions {
  /** Folders under `modules/` to publish to the base layer. */
  shippedModules: string[];
}

export interface DeploymentResult {
  /** Migration files applied by this run. */
  migrations: string[];
  modules: ModulePackage[];
  /** Organisations whose retired module options could not be moved over (an open draft, say); tried again next run. */
  optionsKept: { tenantId: string; reason: string }[];
}

/**
 * The work of a new version that runs once against the database, before the
 * version starts: migrations, then the shipped modules. A second run finds
 * nothing to do and stores no new definition versions.
 */
export async function runDeploymentSteps(db: Database, options: DeploymentOptions, paths: Paths): Promise<DeploymentResult> {
  const before = await migrationStatus(db, paths.migrations);
  assertNoIncompatibleNewerSchema(await readSchemaCompatibility(db, before.unknown));
  const migrations = await migrate(db, paths.migrations, before.unknown);
  const schemas = new SchemaRegistry(paths.schemas);
  const owner = ownerCapabilities(db);
  const definitions = new DefinitionService(transactions(db), new PgDefinitionStore(), schemas, owner.definitionBase, pgAuditTrail);
  const modules: ModulePackage[] = [];
  for (const key of options.shippedModules) {
    const pkg = await loadModulePackage(join(paths.modules, key), schemas);
    await publishModulePackage(definitions, pkg);
    modules.push(pkg);
  }
  const optionsKept: DeploymentResult['optionsKept'] = [];
  const manifests = modules.map((m) => m.manifest);
  for (const tenantId of await owner.tenants.activeIds()) {
    try {
      await definitions.retireModuleOptions(tenantId, manifests);
    } catch (e) {
      optionsKept.push({ tenantId, reason: e instanceof Error ? e.message : String(e) });
    }
  }
  return { migrations, modules, optionsKept };
}

export interface ManagedIndexRun {
  built: string[];
  failed: string[];
  /** Indexes no longer needed, and those from before 011 whose replacements are ready. */
  dropped: string[];
}

/**
 * The owner run of the managed indexes, which only the owner can build: builds every pending or failed index
 * concurrently, then drops the unneeded ones. A second run finds nothing to build. A failed build is logged and
 * marked failed, and the next run tries it again.
 */
export async function runManagedIndexes(db: Database, paths: Paths, logger: Logger): Promise<ManagedIndexRun> {
  const owner = ownerCapabilities(db);
  const definitions = new DefinitionService(transactions(db), new PgDefinitionStore(), new SchemaRegistry(paths.schemas), owner.definitionBase, pgAuditTrail);
  const indexes = new IndexManager(owner.indexes, owner.tenants, definitions, logger);
  if (!(await indexes.canBuild())) throw new Error('The managed indexes are built by the owner of record; this login does not own it.');
  const { built, failed } = await indexes.buildEverywhere();
  const { dropped } = await indexes.maintain();
  return { built, failed, dropped };
}

/** Rewrites stored two-step, connector and gateway secrets under the current key. */
export function rewriteStoredSecrets(db: Database, keys: { encryptionKey: Buffer; previousEncryptionKeys?: Buffer[] }): Promise<{ twoStep: number; connectors: number }> {
  return reencryptStoredSecrets(db, new SecretKeys(keys.encryptionKey, keys.previousEncryptionKeys));
}

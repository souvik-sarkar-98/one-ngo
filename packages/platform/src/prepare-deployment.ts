import { randomBytes } from 'node:crypto';
import { ALERT } from '@onengo/kernel/observability';
import { rewriteStoredSecrets, runDeploymentSteps, runManagedIndexes, type DeploymentResult, type ManagedIndexRun } from './composition/deployment.js';
import { isDatabaseUnreachable, type Database, type Logger } from './composition/entry.js';
import { createPlatform, PATHS } from './platform.js';
import type { Paths } from './composition/infrastructure.js';

/** No module ships unless the deployer names it (`SHIPPED_MODULES`). Nothing is enabled for any organisation by default either. */
export const DEFAULT_SHIPPED_MODULES: string[] = [];

export interface DeploymentOptions {
  /** Folders under `modules/` to publish to the base layer. Default none; an organisation enables a module by hand. */
  shippedModules?: string[];
  /** Explicit product assets used by deployment. */
  paths?: Paths;
}

export type { DeploymentResult, ManagedIndexRun };

/**
 * The work of a new version that runs once against the database, before the
 * version starts: migrations and the shipped modules. A second run finds
 * nothing to do and stores no new definition versions.
 */
export function prepareDeployment(db: Database, options: DeploymentOptions = {}): Promise<DeploymentResult> {
  return runDeploymentSteps(db, { shippedModules: options.shippedModules ?? DEFAULT_SHIPPED_MODULES }, options.paths ?? PATHS);
}

export const REENCRYPT_OPTION = '--reencrypt-sensitive-fields';
export const MANAGED_INDEXES_OPTION = '--managed-indexes-only';

export interface DeployStepOptions {
  /** Also queue the one-time re-encryption of stored sensitive values. */
  reencryptSensitiveFields: boolean;
  /** Only the owner run of the managed indexes: no migrations or modules, for the run between deploys. */
  managedIndexesOnly: boolean;
}

/** Command-line options of the deploy step; an unknown option is refused, so a typo never deploys silently. */
export function deployStepOptions(argv: readonly string[]): DeployStepOptions {
  const options = [REENCRYPT_OPTION, MANAGED_INDEXES_OPTION];
  const unknown = argv.filter((a) => !options.includes(a));
  if (unknown.length) throw new Error(`Unknown deploy step option: ${unknown.join(' ')}. The options are ${options.join(' and ')}.`);
  return { reencryptSensitiveFields: argv.includes(REENCRYPT_OPTION), managedIndexesOnly: argv.includes(MANAGED_INDEXES_OPTION) };
}

/**
 * The owner run of the managed indexes, after the migrations and between deploys. A build that fails, or the run
 * itself, is logged with an alert and left for the next run, so it never fails the deploy; an unreachable database
 * is thrown.
 */
export async function buildManagedIndexes(db: Database, logger: Logger, paths: Paths = PATHS): Promise<ManagedIndexRun | undefined> {
  try {
    const run = await runManagedIndexes(db, paths, logger);
    const fields = { built: run.built.length, dropped: run.dropped.length };
    if (run.failed.length) logger.log('ERROR', 'Some managed indexes could not be built', { alert: ALERT.managedIndexFailed, ...fields, failed: run.failed.join(', ') });
    else logger.log('INFO', 'managed indexes built', fields);
    return run;
  } catch (error) {
    if (isDatabaseUnreachable(error)) throw error;
    logger.log('ERROR', 'The managed index run failed', { alert: ALERT.managedIndexFailed }, error);
    return undefined;
  }
}

/** Exit code of a run with `--managed-indexes-only` when an index, or the run itself, failed: it fails the deploy repository's Managed indexes run, which is the alert. */
export const MANAGED_INDEX_FAILED_EXIT = 3;

/** 0 when every index built or there was nothing to do. A deploy ignores it, so a failed build never fails the deploy. */
export function managedIndexExitCode(run: ManagedIndexRun | undefined): number {
  return run && !run.failed.length ? 0 : MANAGED_INDEX_FAILED_EXIT;
}

export interface ReencryptionKeys {
  encryptionKey: Buffer;
  previousEncryptionKeys?: Buffer[];
}

export interface ReencryptionQueued {
  organisations: number;
  recordTypes: number;
  /** Stored secrets rewritten under the current key by this run. */
  twoStepSecrets: number;
  connectorSecrets: number;
}

/**
 * Rewrites stored secrets (two-step, connector and gateway credentials) under
 * the current key, then queues a fields.reencrypt job for every record type
 * with stored sensitive values, on a prepared database. The serving instances
 * run the jobs on their ticks; this process only queues them. A job already
 * queued for a type is not queued again.
 */
export async function queueSensitiveFieldReencryption(db: Database, keys: ReencryptionKeys, logger: Logger, paths: Paths = PATHS): Promise<ReencryptionQueued> {
  const platform = await createPlatform(db, {
    // Nothing here signs access tokens.
    tokenSecret: randomBytes(32).toString('hex'),
    ...keys,
    logger,
    autoRunJobs: false,
    paths,
  });
  const secrets = await rewriteStoredSecrets(db, keys);
  const jobs = await platform.reencryptSensitiveFields();
  return {
    organisations: new Set(jobs.map((j) => j.tenantId)).size,
    recordTypes: jobs.length,
    twoStepSecrets: secrets.twoStep,
    connectorSecrets: secrets.connectors,
  };
}

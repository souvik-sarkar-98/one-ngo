export {
  DEFAULT_SHIPPED_MODULES,
  MANAGED_INDEX_FAILED_EXIT,
  MANAGED_INDEXES_OPTION,
  REENCRYPT_OPTION,
  buildManagedIndexes,
  deployStepOptions,
  managedIndexExitCode,
  prepareDeployment,
  queueSensitiveFieldReencryption,
  type DeploymentOptions,
  type DeploymentResult,
  type DeployStepOptions,
  type ManagedIndexRun,
  type ReencryptionKeys,
  type ReencryptionQueued,
} from '../prepare-deployment.js';
export type { Paths } from '../composition/infrastructure.js';
export {
  createLogger,
  databaseFailureFields,
  encryptionKeysFromEnvironment,
  openDeployDatabase,
  type Database,
} from '../composition/entry.js';
export { PATHS } from '../platform.js';

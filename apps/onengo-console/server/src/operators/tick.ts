import {
  applyOperatorRetention, type Database, type OperatorControlPlane, type OperatorRetentionPolicy, type OperatorRetentionResult,
} from '@onengo/platform/operator';
import type { OrganisationDesk } from './desk.js';

export interface ConsoleTickResult {
  /** Scheduled suspends and reactivations that came due and ran (or failed and were recorded). */
  schedules: number;
  retention: OperatorRetentionResult;
}

/**
 * One run of the console's scheduled work: the changes that came due, then the console's retention. Safe beside
 * another run and beside the in-process schedule check, because runDue claims each change with a row lock.
 */
export async function runConsoleTick(deps: {
  desk: OrganisationDesk; control: OperatorControlPlane; db: Database; retention?: OperatorRetentionPolicy;
}): Promise<ConsoleTickResult> {
  const schedules = await deps.desk.runDue(deps.control);
  const retention = await applyOperatorRetention(deps.db, deps.retention);
  return { schedules, retention };
}

import type { MfaPolicy } from './operators/provider.js';

/** Settings the console refuses to start without. The operator identity provider is one of them. */
export const REQUIRED_SETTINGS = [
  'CONSOLE_PUBLIC_BASE_URL',
  'CONSOLE_SYSTEM_DATABASE_URL',
  'CONSOLE_RUNTIME_DATABASE_URL',
  'CONSOLE_ENCRYPTION_KEY',
  'ENCRYPTION_KEY',
  'CONSOLE_INTERNAL_TOKEN_SECRET',
  'CONSOLE_OIDC_ISSUER',
  'CONSOLE_OIDC_CLIENT_ID',
  'CONSOLE_OIDC_AUDIENCE',
] as const;

export const MFA_REQUIRED_IN_PRODUCTION =
  'Set CONSOLE_OIDC_MFA_AMR or CONSOLE_OIDC_MFA_ACR to the amr or acr values the operator identity provider reports for a multi-factor sign-in (for example CONSOLE_OIDC_MFA_AMR=mfa). In production the console does not start without a second factor unless CONSOLE_MFA_ENABLED=false.';

/**
 * Whether operator MFA and step-up verification are enabled. Defaults to true; set CONSOLE_MFA_ENABLED=false (or off)
 * to turn off both the OIDC second-factor policy and per-action step-up re-authentication.
 */
export function consoleMfaEnabled(env: NodeJS.ProcessEnv): boolean {
  const raw = env.CONSOLE_MFA_ENABLED?.trim().toLowerCase();
  if (!raw) return true;
  if (raw === 'false' || raw === 'off' || raw === '0' || raw === 'no') return false;
  if (raw === 'true' || raw === 'on' || raw === '1' || raw === 'yes') return true;
  throw new Error('CONSOLE_MFA_ENABLED must be true or false.');
}

/** Names every missing required setting in one error, so a deploy is fixed in one pass. */
export function assertConsoleSettings(env: NodeJS.ProcessEnv): void {
  const missing = REQUIRED_SETTINGS.filter((name) => !env[name]?.trim());
  const problems = missing.length ? [`Set ${missing.join(', ')}.`] : [];
  let mfaEnabled = true;
  try {
    mfaEnabled = consoleMfaEnabled(env);
  } catch (error) {
    problems.push((error as Error).message);
  }
  if (env.NODE_ENV === 'production' && mfaEnabled && !consoleMfaPolicy(env)) problems.push(MFA_REQUIRED_IN_PRODUCTION);
  if (problems.length) throw new Error(problems.join(' '));
}

/**
 * The second factor operator sign-in and step-up must show, from comma-separated CONSOLE_OIDC_MFA_AMR and
 * CONSOLE_OIDC_MFA_ACR. Neither set means no second factor is required, which only a console outside production allows.
 * Returns undefined whenever CONSOLE_MFA_ENABLED is false.
 */
export function consoleMfaPolicy(env: NodeJS.ProcessEnv): MfaPolicy | undefined {
  if (!consoleMfaEnabled(env)) return undefined;
  const list = (name: string) => (env[name] ?? '').split(',').map((value) => value.trim()).filter(Boolean);
  const amr = list('CONSOLE_OIDC_MFA_AMR');
  const acr = list('CONSOLE_OIDC_MFA_ACR');
  return amr.length || acr.length ? { amr, acr } : undefined;
}
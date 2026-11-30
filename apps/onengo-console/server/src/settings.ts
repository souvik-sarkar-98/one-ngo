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

/** Names every missing required setting in one error, so a deploy is fixed in one pass. */
export function assertConsoleSettings(env: NodeJS.ProcessEnv): void {
  const missing = REQUIRED_SETTINGS.filter((name) => !env[name]?.trim());
  if (missing.length) throw new Error(`Set ${missing.join(', ')}.`);
}
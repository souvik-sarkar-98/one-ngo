/** Shared with the operator console, which limits its sign-in routes the same way. */
export { clientAddressKey } from '@onengo/kernel/http';

/** Fastify's `trustProxy`, never `true` (which would believe every X-Forwarded-For entry). */
export function proxyTrust(trust: number | string[] | undefined): ((address: string, hop: number) => boolean) | string[] | false {
  if (trust === undefined) return false;
  if (typeof trust === 'number') {
    if (!Number.isInteger(trust) || trust < 0 || trust > 10) throw new Error('trustProxy must be a hop count from 0 to 10.');
    return trust > 0 ? (_address, hop) => hop < trust : false;
  }
  return trust.length ? trust : false;
}

/**
 * `TRUST_PROXY`: a hop count or comma-separated proxy addresses / CIDR ranges.
 * Unset means 1 on App Engine (its front end appends the client address) and none elsewhere.
 */
export function trustProxyFromEnv(env: NodeJS.ProcessEnv = process.env): number | string[] | undefined {
  const raw = env.TRUST_PROXY?.trim();
  if (!raw) return env.GAE_SERVICE ? 1 : undefined;
  if (/^\d+$/.test(raw)) {
    const hops = Number(raw);
    proxyTrust(hops);
    return hops;
  }
  const entries = raw.split(',').map((s) => s.trim()).filter(Boolean);
  for (const e of entries) {
    if (!/^[0-9a-f:.]+(\/\d{1,3})?$/i.test(e)) throw new Error(`TRUST_PROXY entry must be a hop count, an address or a CIDR range: ${e}`);
  }
  return entries;
}

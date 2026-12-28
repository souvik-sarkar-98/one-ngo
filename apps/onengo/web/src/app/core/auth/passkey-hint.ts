/**
 * What this browser remembers about passkeys, per organisation: that one was
 * saved or used here, so the sign-in page can offer it straight away. It is
 * only a hint. Nothing secret is kept, and the server decides every sign-in.
 */

const HINT = (tenant: string): string => `ngo.passkey.${tenant}`;
/** Set when the person signs out, so the next sign-in page does not sign them straight back in. */
const SKIP_AUTO = 'ngo.passkey.skipAuto';

/** The two stores the hint lives in; the browser's local and session storage. */
export interface PasskeyHintStores {
  local: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  session: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
}

function browserStores(): PasskeyHintStores | null {
  try {
    return typeof localStorage === 'undefined' ? null : { local: localStorage, session: sessionStorage };
  } catch {
    // Storage can be blocked entirely; the sign-in page then simply never auto-starts.
    return null;
  }
}

/** Whether a passkey was saved or used on this device for the organisation. */
export function hasPasskeyHint(tenant: string, stores: PasskeyHintStores | null = browserStores()): boolean {
  if (!tenant) return false;
  try {
    return stores?.local.getItem(HINT(tenant)) === '1';
  } catch {
    return false;
  }
}

/** Remembers that a passkey works on this device for the organisation. */
export function rememberPasskey(tenant: string, stores: PasskeyHintStores | null = browserStores()): void {
  if (!tenant) return;
  try {
    stores?.local.setItem(HINT(tenant), '1');
  } catch {
    // A full or blocked store only means the hint is not kept.
  }
}

/** Forgets the hint, for example once the passkey was refused or removed. */
export function forgetPasskey(tenant: string, stores: PasskeyHintStores | null = browserStores()): void {
  if (!tenant) return;
  try {
    stores?.local.removeItem(HINT(tenant));
  } catch {
    // Nothing to forget.
  }
}

/** Marks a sign-out, so the sign-in page it lands on waits for the person instead of starting a passkey. */
export function skipNextAutoPasskey(stores: PasskeyHintStores | null = browserStores()): void {
  try {
    stores?.session.setItem(SKIP_AUTO, '1');
  } catch {
    // Nothing to mark.
  }
}

/** True once after a sign-out: reads the mark and clears it. */
export function takeSkipAutoPasskey(stores: PasskeyHintStores | null = browserStores()): boolean {
  try {
    if (stores?.session.getItem(SKIP_AUTO) !== '1') return false;
    stores.session.removeItem(SKIP_AUTO);
    return true;
  } catch {
    return false;
  }
}

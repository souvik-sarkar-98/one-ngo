import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearDraft, DRAFT_KEY, readDraft, saveDraft } from '../../../../apps/onengo-console/web/src/app/services/onboard-draft';
import { OperatorApi } from '../../../../apps/onengo-console/web/src/app/services/operator-api';

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => void values.delete(key),
    setItem: (key, value) => void values.set(key, String(value)),
  };
}

describe('onboarding draft', () => {
  let session: Storage;
  let local: Storage;

  beforeEach(() => {
    session = memoryStorage();
    local = memoryStorage();
    vi.stubGlobal('sessionStorage', session);
    vi.stubGlobal('localStorage', local);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('is kept for this tab only', () => {
    saveDraft({ adminEmail: 'asha@example.org' });
    expect(session.getItem(DRAFT_KEY)).toBe('{"adminEmail":"asha@example.org"}');
    expect(local.getItem(DRAFT_KEY)).toBeNull();
    expect(readDraft()).toBe('{"adminEmail":"asha@example.org"}');
  });

  it('drops a draft an earlier console left in localStorage', () => {
    local.setItem(DRAFT_KEY, '{"adminEmail":"old@example.org"}');
    expect(readDraft()).toBeNull();
    expect(local.getItem(DRAFT_KEY)).toBeNull();
  });

  it('is removed from both stores', () => {
    session.setItem(DRAFT_KEY, '{}');
    local.setItem(DRAFT_KEY, '{}');
    clearDraft();
    expect(session.getItem(DRAFT_KEY)).toBeNull();
    expect(local.getItem(DRAFT_KEY)).toBeNull();
  });

  it('costs only the draft when storage is blocked', () => {
    const blocked = { ...memoryStorage(), getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
    vi.stubGlobal('sessionStorage', blocked);
    expect(() => saveDraft({})).not.toThrow();
    expect(readDraft()).toBeNull();
    expect(() => clearDraft()).not.toThrow();
  });

  it('is removed at sign-out', async () => {
    session.setItem(DRAFT_KEY, '{"adminEmail":"asha@example.org"}');
    local.setItem(DRAFT_KEY, '{"adminEmail":"old@example.org"}');
    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    const assign = vi.fn();
    vi.stubGlobal('fetch', fetch);
    vi.stubGlobal('location', { assign, pathname: '/' });
    await new OperatorApi().logout();
    expect(fetch).toHaveBeenCalledWith('/op/auth/logout', expect.objectContaining({ method: 'POST' }));
    expect(session.getItem(DRAFT_KEY)).toBeNull();
    expect(local.getItem(DRAFT_KEY)).toBeNull();
    expect(assign).toHaveBeenCalledWith('/sign-in');
  });
});

import { describe, expect, it } from 'vitest';
import {
  forgetPasskey,
  hasPasskeyHint,
  rememberPasskey,
  skipNextAutoPasskey,
  takeSkipAutoPasskey,
  type PasskeyHintStores,
} from '../../../../../../apps/onengo/web/src/app/core/auth/passkey-hint';

const memory = (): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> => {
  const data = new Map<string, string>();
  return {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
};
const stores = (): PasskeyHintStores => ({ local: memory(), session: memory() });

describe('passkey hint', () => {
  it('starts empty and is kept per organisation', () => {
    const s = stores();
    expect(hasPasskeyHint('asha', s)).toBe(false);
    rememberPasskey('asha', s);
    expect(hasPasskeyHint('asha', s)).toBe(true);
    expect(hasPasskeyHint('other', s)).toBe(false);
  });

  it('is forgotten on request', () => {
    const s = stores();
    rememberPasskey('asha', s);
    forgetPasskey('asha', s);
    expect(hasPasskeyHint('asha', s)).toBe(false);
  });

  it('ignores an empty organisation', () => {
    const s = stores();
    rememberPasskey('', s);
    expect(hasPasskeyHint('', s)).toBe(false);
  });

  it('marks a sign-out once and then clears the mark', () => {
    const s = stores();
    expect(takeSkipAutoPasskey(s)).toBe(false);
    skipNextAutoPasskey(s);
    expect(takeSkipAutoPasskey(s)).toBe(true);
    expect(takeSkipAutoPasskey(s)).toBe(false);
  });

  it('does nothing and never throws when storage is missing or blocked', () => {
    expect(hasPasskeyHint('asha', null)).toBe(false);
    expect(() => rememberPasskey('asha', null)).not.toThrow();
    const blocked = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
      removeItem: () => {
        throw new Error('blocked');
      },
    };
    const s: PasskeyHintStores = { local: blocked, session: blocked };
    expect(hasPasskeyHint('asha', s)).toBe(false);
    expect(() => rememberPasskey('asha', s)).not.toThrow();
    expect(() => forgetPasskey('asha', s)).not.toThrow();
    expect(() => skipNextAutoPasskey(s)).not.toThrow();
    expect(takeSkipAutoPasskey(s)).toBe(false);
  });
});

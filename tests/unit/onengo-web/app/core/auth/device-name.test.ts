import { describe, expect, it } from 'vitest';
import { deviceName } from '../../../../../../apps/onengo/web/src/app/core/auth/device-name';

const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const IPAD = 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const IPADOS_DESKTOP_MODE = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';
const ANDROID_PHONE = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';
const ANDROID_TABLET = 'Mozilla/5.0 (Linux; Android 14; SM-X700) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const CHROMEBOOK = 'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const LINUX = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

describe('the device name a passkey is saved under', () => {
  it('names the usual devices from the browser, so nobody types one', () => {
    expect(deviceName(WINDOWS)).toBe('Windows PC');
    expect(deviceName(MAC)).toBe('Mac');
    expect(deviceName(IPHONE)).toBe('iPhone');
    expect(deviceName(IPAD)).toBe('iPad');
    expect(deviceName(ANDROID_PHONE)).toBe('Android phone');
    expect(deviceName(ANDROID_TABLET)).toBe('Android tablet');
    expect(deviceName(CHROMEBOOK)).toBe('Chromebook');
    expect(deviceName(LINUX)).toBe('Linux computer');
  });

  it('tells an iPad in desktop mode apart from a Mac by its touch screen', () => {
    expect(deviceName(IPADOS_DESKTOP_MODE, 5)).toBe('iPad');
    expect(deviceName(IPADOS_DESKTOP_MODE, 0)).toBe('Mac');
  });

  it('falls back to a plain name for anything unknown', () => {
    expect(deviceName('')).toBe('This device');
    expect(deviceName('SomeBot/1.0')).toBe('This device');
  });
});

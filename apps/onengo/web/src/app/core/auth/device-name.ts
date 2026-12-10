/**
 * A name for a passkey from the device it is saved on, so the person is never
 * asked to type one. Order matters: iPhone and Android user agents also say
 * "Mac OS X" or "Linux", so they are checked first.
 */
export function deviceName(userAgent: string, touchPoints = 0): string {
  if (/iPhone/.test(userAgent)) return 'iPhone';
  if (/iPad/.test(userAgent) || (/Macintosh/.test(userAgent) && touchPoints > 1)) return 'iPad';
  if (/Android/.test(userAgent)) return /Mobile/.test(userAgent) ? 'Android phone' : 'Android tablet';
  if (/Windows/.test(userAgent)) return 'Windows PC';
  if (/Macintosh|Mac OS X/.test(userAgent)) return 'Mac';
  if (/CrOS/.test(userAgent)) return 'Chromebook';
  if (/Linux/.test(userAgent)) return 'Linux computer';
  return 'This device';
}

/** The name of the device this browser is running on. Never throws. */
export function currentDeviceName(): string {
  if (typeof navigator === 'undefined') return 'This device';
  return deviceName(navigator.userAgent ?? '', navigator.maxTouchPoints ?? 0);
}

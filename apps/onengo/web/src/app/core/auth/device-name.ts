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

/** The part of the User-Agent Client Hints API this file reads. Chromium only; other browsers lack it. */
interface ClientHints {
  platform?: string;
  model?: string;
}

interface NavigatorWithHints {
  userAgentData?: {
    getHighEntropyValues?: (hints: string[]) => Promise<ClientHints>;
  };
}

/**
 * The exact model when the browser reports it. Only Android Chrome does, for
 * example "Pixel 8"; iPhone, Mac and Windows never expose a model to a web page.
 */
export function modelName(hints: ClientHints): string | undefined {
  const model = hints.model?.trim();
  return hints.platform === 'Android' && model ? model : undefined;
}

/**
 * The name of the device this browser is running on: the exact model where the
 * browser reports it, otherwise the general name from the User-Agent. Never throws.
 */
export async function currentDeviceName(): Promise<string> {
  if (typeof navigator === 'undefined') return 'This device';
  const general = deviceName(navigator.userAgent ?? '', navigator.maxTouchPoints ?? 0);
  try {
    const data = (navigator as Navigator & NavigatorWithHints).userAgentData;
    if (!data?.getHighEntropyValues) return general;
    return modelName(await data.getHighEntropyValues(['model', 'platform'])) ?? general;
  } catch {
    return general;
  }
}

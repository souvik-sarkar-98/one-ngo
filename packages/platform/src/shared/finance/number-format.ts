export { DEFAULT_FY_START_MONTH, FY_START_SETTING, fiscalYearBounds, fiscalYearKey, isFiscalYearKey, numberingPeriod } from './fiscal-year.js';

const DIGITS = '0123456789';
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** `n` random characters drawn from `alphabet`, from the platform's secure random source (browser and server alike). */
function randomChars(alphabet: string, n: number): string {
  const draws = new Uint32Array(n);
  globalThis.crypto.getRandomValues(draws);
  let out = '';
  for (const d of draws) out += alphabet[d % alphabet.length];
  return out;
}

/**
 * Formats `DON/{fy}/{seq:5}` style patterns. Besides the running number ({seq}), the financial year ({fy}) and the
 * period, a pattern may carry random characters: {rand:N} for N digits and {alpha:N} for N capital letters (A to Z).
 * The width defaults to 1. A number built with random characters still ends in {seq}, which keeps it unique.
 */
export function formatNumber(pattern: string, values: { seq: number; fy: string; period: string }): string {
  return pattern.replace(/\{(seq|fy|period|rand|alpha)(?::(\d+))?\}/g, (_m, name: string, width?: string) => {
    if (name === 'rand') return randomChars(DIGITS, Number(width ?? 1));
    if (name === 'alpha') return randomChars(LETTERS, Number(width ?? 1));
    const raw = name === 'seq' ? String(values.seq) : name === 'fy' ? values.fy : values.period;
    return width ? raw.padStart(Number(width), '0') : raw;
  });
}

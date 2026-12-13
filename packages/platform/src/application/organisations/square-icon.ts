import { createRequire } from 'node:module';
import { crc32, deflateSync, inflateSync } from 'node:zlib';
import sharp from 'sharp';

const decodeJpeg = createRequire(import.meta.url)('jpeg-js').decode as (
  jpegData: Buffer,
  opts?: { useTArray?: boolean; formatAsRGBA?: boolean; maxResolutionInMP?: number },
) => { width: number; height: number; data: Uint8Array };

/** Sizes the install manifest asks for. Each file is a square PNG of that many pixels. */
export const INSTALL_ICON_SIZES = [180, 192, 256, 384, 512] as const;

export type InstallIconSize = (typeof INSTALL_ICON_SIZES)[number];

/**
 * `any` fits the logo into the middle 80% of a white square. `maskable` fills the
 * whole square and keeps the logo inside the 56% that no icon mask can cut: the
 * mask is a circle of 40% radius, and a square of that side fits inside it.
 */
export type InstallIconPurpose = 'any' | 'maskable';

const ANY_FILL = 0.8;
const MASKABLE_FILL = 0.56;

export function isInstallIconPurpose(value: unknown): value is InstallIconPurpose {
  return value === 'any' || value === 'maskable';
}

const WHITE: readonly [number, number, number] = [0xff, 0xff, 0xff];

// A browser fetches the manifest and every icon together, and fetches them again when it installs.
// Drawing a logo is expensive, so the PNG for one logo, size and purpose is kept.
const RENDERED_MAX = 32;
const rendered = new Map<string, Buffer>();

// Largest image this process will decode. The upload limit is 1 MB, so this is generous.
const MAX_LOGO_PIXELS = 16_000_000;

export function isInstallIconSize(value: number): value is InstallIconSize {
  return (INSTALL_ICON_SIZES as readonly number[]).includes(value);
}

interface Rgba {
  width: number;
  height: number;
  pixels: Uint8Array;
}

/**
 * A square PNG the browser can install. The logo is fitted whole inside the
 * square, on white, so a wide or tall mark is not cropped into a letter.
 * Returns null when there is no logo, or the logo cannot be drawn: the install
 * icon then does not exist, and the caller answers 404. There is no drawn fallback.
 */
export async function squareInstallIcon(body: Buffer, mime: string, size: InstallIconSize, purpose: InstallIconPurpose = 'any'): Promise<Buffer | null> {
  if (body.length === 0) return null;
  const key = `${purpose}:${size}:${mime.trim().toLowerCase()}:${body.length}:${crc32(body)}`;
  const kept = rendered.get(key);
  if (kept) return kept;
  const logo = await decodeLogo(body, mime);
  if (!logo) return null;
  const png = encodePng(contain(logo, size, purpose === 'maskable' ? MASKABLE_FILL : ANY_FILL));
  rendered.delete(key);
  rendered.set(key, png);
  if (rendered.size > RENDERED_MAX) {
    const oldest = rendered.keys().next().value;
    if (oldest !== undefined) rendered.delete(oldest);
  }
  return png;
}

async function decodeLogo(body: Buffer, mime: string): Promise<Rgba | null> {
  try {
    const type = mime.trim().toLowerCase();
    if (type === 'image/png' || (body.length >= 8 && body[0] === 0x89 && body[1] === 0x50)) return decodePng(body);
    if (type === 'image/jpeg' || type === 'image/jpg' || (body.length >= 2 && body[0] === 0xff && body[1] === 0xd8)) {
      const raw = decodeJpeg(body, { useTArray: true, formatAsRGBA: true, maxResolutionInMP: 16 });
      if (!raw.width || !raw.height) return null;
      return { width: raw.width, height: raw.height, pixels: raw.data };
    }
    if (isWebp(body)) return await decodeWebp(body);
    return null;
  } catch {
    return null;
  }
}

function isWebp(body: Buffer): boolean {
  return body.length >= 12 && body.toString('ascii', 0, 4) === 'RIFF' && body.toString('ascii', 8, 12) === 'WEBP';
}

/** WebP is decoded by sharp (libvips); the output is raw RGBA, so no further decoding is needed. */
async function decodeWebp(body: Buffer): Promise<Rgba | null> {
  const { data, info } = await sharp(body, { limitInputPixels: MAX_LOGO_PIXELS })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (!info.width || !info.height || info.channels !== 4) return null;
  return { width: info.width, height: info.height, pixels: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) };
}

/** Fits the whole logo in the middle `fill` of a white square. */
function contain(logo: Rgba, size: number, fill: number): Rgba {
  const inner = Math.max(1, Math.round(size * fill));
  const scale = Math.min(inner / logo.width, inner / logo.height);
  const dw = Math.max(1, Math.round(logo.width * scale));
  const dh = Math.max(1, Math.round(logo.height * scale));
  const ox = Math.floor((size - dw) / 2);
  const oy = Math.floor((size - dh) / 2);
  const pixels = new Uint8Array(size * size * 4);
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = WHITE[0];
    pixels[i + 1] = WHITE[1];
    pixels[i + 2] = WHITE[2];
    pixels[i + 3] = 255;
  }
  for (let y = 0; y < dh; y++) {
    const sy = Math.min(logo.height - 1, Math.floor(((y + 0.5) * logo.height) / dh));
    for (let x = 0; x < dw; x++) {
      const sx = Math.min(logo.width - 1, Math.floor(((x + 0.5) * logo.width) / dw));
      const from = (sy * logo.width + sx) * 4;
      const alpha = (logo.pixels[from + 3] ?? 255) / 255;
      const to = ((oy + y) * size + ox + x) * 4;
      pixels[to] = Math.round((logo.pixels[from] ?? 0) * alpha + WHITE[0] * (1 - alpha));
      pixels[to + 1] = Math.round((logo.pixels[from + 1] ?? 0) * alpha + WHITE[1] * (1 - alpha));
      pixels[to + 2] = Math.round((logo.pixels[from + 2] ?? 0) * alpha + WHITE[2] * (1 - alpha));
      pixels[to + 3] = 255;
    }
  }
  return { width: size, height: size, pixels };
}

function decodePng(buf: Buffer): Rgba | null {
  if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47) return null;
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat: Buffer[] = [];
  let palette: Uint8Array | null = null;
  let transparency: Uint8Array | null = null;
  while (pos + 12 <= buf.length) {
    const length = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const end = pos + 8 + length;
    if (end + 4 > buf.length) return null;
    const data = buf.subarray(pos + 8, end);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8] ?? 0;
      colorType = data[9] ?? 0;
      interlace = data[12] ?? 0;
    } else if (type === 'PLTE') palette = new Uint8Array(data);
    else if (type === 'tRNS') transparency = new Uint8Array(data);
    else if (type === 'IDAT') idat.push(Buffer.from(data));
    else if (type === 'IEND') break;
    pos = end + 4;
  }
  if (!width || !height || width > 4096 || height > 4096 || bitDepth !== 8 || interlace !== 0 || idat.length === 0) return null;
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
  const stride = width * channels;
  const raw = inflateSync(Buffer.concat(idat));
  if (raw.length < height * (stride + 1)) return null;
  const rows = unfilter(raw, height, stride, channels);
  const pixels = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const row = rows[y];
    if (!row) return null;
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * 4;
      const i = x * channels;
      if (colorType === 6) {
        pixels.set(row.subarray(i, i + 4), at);
      } else if (colorType === 2) {
        pixels.set(row.subarray(i, i + 3), at);
        pixels[at + 3] = 255;
      } else if (colorType === 4) {
        const v = row[i] ?? 0;
        pixels[at] = pixels[at + 1] = pixels[at + 2] = v;
        pixels[at + 3] = row[i + 1] ?? 255;
      } else if (colorType === 0) {
        const v = row[i] ?? 0;
        pixels[at] = pixels[at + 1] = pixels[at + 2] = v;
        pixels[at + 3] = 255;
      } else if (colorType === 3 && palette) {
        const index = row[i] ?? 0;
        const p = index * 3;
        pixels[at] = palette[p] ?? 0;
        pixels[at + 1] = palette[p + 1] ?? 0;
        pixels[at + 2] = palette[p + 2] ?? 0;
        pixels[at + 3] = transparency ? (transparency[index] ?? 255) : 255;
      } else return null;
    }
  }
  return { width, height, pixels };
}

function unfilter(raw: Buffer, height: number, stride: number, channels: number): Uint8Array[] {
  const rows: Uint8Array[] = [];
  let offset = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[offset];
    offset += 1;
    const row = new Uint8Array(raw.subarray(offset, offset + stride));
    offset += stride;
    const prev = rows[y - 1];
    if (filter === 1 || filter === 3 || filter === 4) {
      for (let i = 0; i < stride; i++) {
        const left = i >= channels ? (row[i - channels] ?? 0) : 0;
        const up = prev ? (prev[i] ?? 0) : 0;
        const ul = prev && i >= channels ? (prev[i - channels] ?? 0) : 0;
        const cur = row[i] ?? 0;
        if (filter === 1) row[i] = (cur + left) & 255;
        else if (filter === 3) row[i] = (cur + Math.floor((left + up) / 2)) & 255;
        else row[i] = (cur + paeth(left, up, ul)) & 255;
      }
    } else if (filter === 2 && prev) {
      for (let i = 0; i < stride; i++) row[i] = ((row[i] ?? 0) + (prev[i] ?? 0)) & 255;
    }
    rows.push(row);
  }
  return rows;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function encodePng(image: Rgba): Buffer {
  const stride = image.width * 4;
  const raw = Buffer.alloc(image.height * (stride + 1));
  for (let y = 0; y < image.height; y++) {
    raw[y * (stride + 1)] = 0;
    Buffer.from(image.pixels.buffer, image.pixels.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(image.width, 0);
  header.writeUInt32BE(image.height, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
  return Buffer.concat([head, data, crc]);
}

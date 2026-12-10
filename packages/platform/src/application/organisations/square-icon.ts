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
// The mark drawn for a logo this process cannot read is expensive, so the PNG for one logo, size and purpose is kept.
const RENDERED_MAX = 32;
const rendered = new Map<string, Buffer>();

// The OneNGO mark (web/public/brand/onengo-mark.svg), drawn on its 512-unit grid.
const MARK_GRID = 512;
const MARK_TOP: readonly [number, number, number] = [0x2a, 0x74, 0xa6];
const MARK_BOTTOM: readonly [number, number, number] = [0x17, 0x4b, 0x6e];
const MARK_DOT: readonly [number, number, number] = [0xf6, 0xb6, 0x4e];
const RING = { radius: 150, halfStroke: 29, dotRadius: 36, rotate: 20, arc: 50, period: 90, corner: 116 } as const;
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
 * A logo this process cannot read becomes the OneNGO mark. Windows Chrome
 * still installs a letter instead of this image; that is a known bug
 * (docs/documents.html#ui-design, Installable and store app).
 */
export async function squareInstallIcon(body: Buffer, mime: string, size: InstallIconSize, purpose: InstallIconPurpose = 'any'): Promise<Buffer> {
  const key = `${purpose}:${size}:${mime.trim().toLowerCase()}:${body.length}:${crc32(body)}`;
  const kept = rendered.get(key);
  if (kept) return kept;
  const logo = await decodeLogo(body, mime);
  const image =
    purpose === 'maskable'
      ? logo
        ? contain(logo, size, MASKABLE_FILL)
        : oneNgoMark(size, true)
      : logo
        ? contain(logo, size, ANY_FILL)
        : oneNgoMark(size, false);
  const png = encodePng(image);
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

/**
 * The OneNGO mark, for an organisation that has no logo the browser can draw:
 * a diagonal brand gradient, four round-ended ring segments and a warm centre dot.
 * The 180 icon stays square because iOS applies its own corners, and so does
 * a maskable icon, which the platform masks itself.
 */
function oneNgoMark(size: number, square: boolean): Rgba {
  const pixels = new Uint8Array(size * size * 4);
  const samples = 4;
  const k = size / MARK_GRID;
  const corner = square || size === 180 ? 0 : RING.corner * k;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let covered = 0;
      const rgb: [number, number, number] = [0, 0, 0];
      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const x = px + (sx + 0.5) / samples;
          const y = py + (sy + 0.5) / samples;
          if (!insideRounded(x, y, size, corner)) continue;
          const dx = x - size / 2;
          const dy = y - size / 2;
          let colour: readonly [number, number, number];
          if (Math.hypot(dx, dy) <= RING.dotRadius * k) colour = MARK_DOT;
          else if (onRing(dx, dy, k)) colour = WHITE;
          else colour = mix(MARK_TOP, MARK_BOTTOM, (x + y) / (2 * size));
          covered++;
          rgb[0] += colour[0];
          rgb[1] += colour[1];
          rgb[2] += colour[2];
        }
      }
      const at = (py * size + px) * 4;
      const n = samples * samples;
      pixels[at] = covered ? Math.round(rgb[0] / covered) : 0;
      pixels[at + 1] = covered ? Math.round(rgb[1] / covered) : 0;
      pixels[at + 2] = covered ? Math.round(rgb[2] / covered) : 0;
      pixels[at + 3] = Math.round((covered / n) * 255);
    }
  }
  return { width: size, height: size, pixels };
}

/** Inside a square of the given size whose corners are rounded by `r` pixels. */
function insideRounded(x: number, y: number, size: number, r: number): boolean {
  const c = size / 2;
  const dx = Math.max(Math.abs(x - c) - (c - r), 0);
  const dy = Math.max(Math.abs(y - c) - (c - r), 0);
  return dx * dx + dy * dy <= r * r;
}

/**
 * Inside one of the four round-ended ring segments. Each segment is an arc of
 * `RING.arc` degrees with a round cap at both ends, so a point is covered when
 * its distance from the arc is within half the stroke.
 */
function onRing(dx: number, dy: number, k: number): boolean {
  const radius = RING.radius * k;
  const half = RING.halfStroke * k;
  const distance = Math.hypot(dx, dy);
  const angle = (((Math.atan2(dy, dx) * 180) / Math.PI) % 360 + 360) % 360;
  for (let j = 0; j < 4; j++) {
    const start = RING.rotate + j * RING.period;
    const from = (((angle - start) % 360) + 360) % 360;
    let gap: number;
    if (from <= RING.arc) gap = Math.abs(distance - radius);
    else {
      const past = Math.min(from - RING.arc, 360 - from) * (Math.PI / 180);
      gap = Math.sqrt(distance * distance + radius * radius - 2 * distance * radius * Math.cos(past));
    }
    if (gap <= half) return true;
  }
  return false;
}

function mix(a: readonly [number, number, number], b: readonly [number, number, number], t: number): [number, number, number] {
  const u = Math.min(1, Math.max(0, t));
  return [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u, a[2] + (b[2] - a[2]) * u];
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

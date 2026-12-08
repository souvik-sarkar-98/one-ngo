// Draws the installable app's icons into web/public/icons: the OneNGO mark, the
// same design as web/public/brand/onengo-mark.svg, as PNGs written with node:zlib
// alone (no downloads, no packages).
//   node web/scripts/make-app-icons.mjs
// "any" icons are a rounded square; the maskable and Apple icons fill the square
// edge to edge, as the platform cuts its own shape, with the mark kept inside the
// maskable safe zone (the middle 80%).
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';

// The mark is drawn on a 512-unit grid, as in the SVG.
const GRID = 512;
const TOP = [0x2a, 0x74, 0xa6];
const BOTTOM = [0x17, 0x4b, 0x6e];
const DOT = [0xf6, 0xb6, 0x4e];
const WHITE = [0xff, 0xff, 0xff];
const RING = { radius: 150, halfStroke: 29, dotRadius: 36, rotate: 20, arc: 50, period: 90 };
const CORNER = 116;
const SAMPLES = 4;

const ICONS = [
  { file: 'icon-192.png', size: 192, corner: CORNER, scale: 1 },
  { file: 'icon-512.png', size: 512, corner: CORNER, scale: 1 },
  { file: 'icon-maskable-512.png', size: 512, corner: 0, scale: 0.8 },
  { file: 'apple-touch-icon.png', size: 180, corner: 0, scale: 1 },
];

/** Inside a square of side `size` whose corners are rounded by `r`, in the same units. */
function insideRounded(x, y, size, r) {
  const c = size / 2;
  const dx = Math.max(Math.abs(x - c) - (c - r), 0);
  const dy = Math.max(Math.abs(y - c) - (c - r), 0);
  return dx * dx + dy * dy <= r * r;
}

/** Inside one of the four round-ended ring segments, relative to the centre. */
function onRing(dx, dy) {
  const distance = Math.hypot(dx, dy);
  const angle = (((Math.atan2(dy, dx) * 180) / Math.PI) % 360 + 360) % 360;
  for (let j = 0; j < 4; j++) {
    const start = RING.rotate + j * RING.period;
    const from = (((angle - start) % 360) + 360) % 360;
    let gap;
    if (from <= RING.arc) gap = Math.abs(distance - RING.radius);
    else {
      const past = Math.min(from - RING.arc, 360 - from) * (Math.PI / 180);
      gap = Math.sqrt(distance * distance + RING.radius ** 2 - 2 * distance * RING.radius * Math.cos(past));
    }
    if (gap <= RING.halfStroke) return true;
  }
  return false;
}

function mix(a, b, t) {
  const u = Math.min(1, Math.max(0, t));
  return a.map((v, i) => v + (b[i] - v) * u);
}

function pixels({ size, corner, scale }) {
  const out = Buffer.alloc(size * (size * 4 + 1));
  for (let py = 0; py < size; py++) {
    const row = py * (size * 4 + 1);
    for (let px = 0; px < size; px++) {
      let a = 0;
      const rgb = [0, 0, 0];
      for (let sy = 0; sy < SAMPLES; sy++) {
        for (let sx = 0; sx < SAMPLES; sx++) {
          const gx = ((px + (sx + 0.5) / SAMPLES) / size) * GRID;
          const gy = ((py + (sy + 0.5) / SAMPLES) / size) * GRID;
          if (!insideRounded(gx, gy, GRID, corner)) continue;
          const dx = (gx - GRID / 2) / scale;
          const dy = (gy - GRID / 2) / scale;
          let c;
          if (Math.hypot(dx, dy) <= RING.dotRadius) c = DOT;
          else if (onRing(dx, dy)) c = WHITE;
          else c = mix(TOP, BOTTOM, (gx + gy) / (2 * GRID));
          a++;
          for (let i = 0; i < 3; i++) rgb[i] += c[i];
        }
      }
      const at = row + 1 + px * 4;
      for (let i = 0; i < 3; i++) out[at + i] = a ? Math.round(rgb[i] / a) : 0;
      out[at + 3] = Math.round((a / (SAMPLES * SAMPLES)) * 255);
    }
  }
  return out;
}

function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
  return Buffer.concat([head, data, crc]);
}

function png(icon) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(icon.size, 0);
  header.writeUInt32BE(icon.size, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels(icon), { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const dir = join(dirname(fileURLToPath(import.meta.url)), '../public/icons');
mkdirSync(dir, { recursive: true });
for (const icon of ICONS) writeFileSync(join(dir, icon.file), png(icon));
console.log(`wrote ${ICONS.map((i) => i.file).join(', ')} to ${dir}`);

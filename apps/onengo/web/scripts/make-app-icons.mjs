// Draws the installable app's icons into web/public/icons: the OneNGO monogram, the
// same design as web/public/brand/onengo-mark.svg, as PNGs written with node:zlib
// alone (no downloads, no packages).
//   node web/scripts/make-app-icons.mjs
// "any" icons are a rounded square; the maskable and Apple icons fill the square
// edge to edge, as the platform cuts its own shape, with the monogram kept inside the
// maskable safe zone (the middle 80%).
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';

// The monogram is drawn on a 512-unit grid, as in the SVG.
const GRID = 512;
const TOP = [0x2a, 0x74, 0xa6];
const BOTTOM = [0x17, 0x4b, 0x6e];
const GOLD = [0xf6, 0xb6, 0x4e];
const WHITE = [0xff, 0xff, 0xff];
// Stroke width 40 with round ends and joins: a point is covered when it lies within 20 of a segment.
const HALF_STROKE = 20;
// The digit 1 (white) and the N (gold), as line segments [x1, y1, x2, y2] on the grid.
const DIGIT_ONE = [
  [141, 176, 195, 146],
  [195, 146, 195, 366],
  [153, 366, 227, 366],
];
const LETTER_N = [
  [287, 366, 287, 146],
  [287, 146, 371, 366],
  [371, 366, 371, 146],
];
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

/** Distance from a point to a line segment. */
function distanceToSegment(x, y, [x1, y1, x2, y2]) {
  const vx = x2 - x1;
  const vy = y2 - y1;
  const t = Math.min(1, Math.max(0, ((x - x1) * vx + (y - y1) * vy) / (vx * vx + vy * vy)));
  return Math.hypot(x - (x1 + t * vx), y - (y1 + t * vy));
}

/** Inside a stroked path made of these segments (round caps and joins come from the distance). */
function onStroke(x, y, segments) {
  return segments.some((segment) => distanceToSegment(x, y, segment) <= HALF_STROKE);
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
          // The monogram is scaled about the centre; the background gradient is not.
          const mx = (gx - GRID / 2) / scale + GRID / 2;
          const my = (gy - GRID / 2) / scale + GRID / 2;
          let c;
          if (onStroke(mx, my, DIGIT_ONE)) c = WHITE;
          else if (onStroke(mx, my, LETTER_N)) c = GOLD;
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

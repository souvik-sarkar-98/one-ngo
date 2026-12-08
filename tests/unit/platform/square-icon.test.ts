import { crc32, deflateSync } from 'node:zlib';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { INSTALL_ICON_SIZES, squareInstallIcon } from '../../../packages/platform/src/application/organisations/square-icon.js';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** A wide 4×2 red PNG. The install icon must come back square. */
function widePng(): Buffer {
  const raw = Buffer.alloc(2 * (1 + 4 * 4));
  for (let y = 0; y < 2; y++) {
    const row = y * (1 + 16);
    raw[row] = 0;
    for (let x = 0; x < 4; x++) {
      const at = row + 1 + x * 4;
      raw[at] = 200;
      raw[at + 1] = 20;
      raw[at + 2] = 20;
      raw[at + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(4, 0);
  ihdr.writeUInt32BE(2, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
    return Buffer.concat([head, data, crc]);
  };
  return Buffer.concat([PNG_SIGNATURE, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** Reads a PNG back as raw RGBA, so the test can check what was drawn. */
async function rgba(png: Buffer): Promise<{ width: number; height: number; data: Buffer }> {
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { width: info.width, height: info.height, data };
}

function pixelAt(image: { width: number; data: Buffer }, x: number, y: number): number[] {
  const at = (y * image.width + x) * 4;
  return [...image.data.subarray(at, at + 4)];
}

describe('install icon', () => {
  it('fits a wide logo into a square PNG', async () => {
    const icon = await squareInstallIcon(widePng(), 'image/png', 192);
    expect(icon.subarray(0, 8)).toEqual(PNG_SIGNATURE);
    const image = await rgba(icon);
    expect({ width: image.width, height: image.height }).toEqual({ width: 192, height: 192 });
  });

  it('draws a WebP logo, not the fallback mark', async () => {
    const webp = await sharp({ create: { width: 4, height: 2, channels: 3, background: { r: 200, g: 20, b: 20 } } })
      .webp({ lossless: true })
      .toBuffer();
    const icon = await squareInstallIcon(webp, 'image/webp', 180);
    const image = await rgba(icon);
    expect({ width: image.width, height: image.height }).toEqual({ width: 180, height: 180 });
    // The logo is fitted into the middle of the square, on white. Its centre is red.
    const [r, g, b] = pixelAt(image, 90, 90);
    expect(r).toBeGreaterThan(180);
    expect(g).toBeLessThan(80);
    expect(b).toBeLessThan(80);
  });

  it('draws the OneNGO mark when the logo cannot be drawn', async () => {
    const icon = await squareInstallIcon(Buffer.from('not an image'), 'image/png', 180);
    const image = await rgba(icon);
    expect({ width: image.width, height: image.height }).toEqual({ width: 180, height: 180 });
    // The centre dot is the warm amber of the mark, and the corners of the 180 icon are square and brand-coloured.
    const [r, g, b, a] = pixelAt(image, 90, 90);
    expect(r).toBeGreaterThan(220);
    expect(g).toBeGreaterThan(160);
    expect(b).toBeLessThan(120);
    expect(a).toBe(255);
    expect(pixelAt(image, 0, 0)[3]).toBe(255);
  });

  it('draws every size the manifest asks for as a square of that size', async () => {
    for (const size of INSTALL_ICON_SIZES) {
      const image = await rgba(await squareInstallIcon(widePng(), 'image/png', size));
      expect({ width: image.width, height: image.height }, String(size)).toEqual({ width: size, height: size });
    }
    expect([...INSTALL_ICON_SIZES]).toEqual([180, 192, 256, 384, 512]);
  });

  it('keeps a maskable logo inside the part no mask can cut, and fills the rest', async () => {
    // A square red logo: the any icon fills 80% of the square; the maskable one only 56%.
    const red = await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 200, g: 20, b: 20 } } }).png().toBuffer();
    const any = await rgba(await squareInstallIcon(red, 'image/png', 512, 'any'));
    const maskable = await rgba(await squareInstallIcon(red, 'image/png', 512, 'maskable'));
    // 40% from the centre is inside the any logo (80% / 2) but outside the maskable one (56% / 2).
    const [r1] = pixelAt(any, 256 + 180, 256);
    const [r2, g2, b2] = pixelAt(maskable, 256 + 180, 256);
    expect(r1).toBeGreaterThan(180);
    expect([r2, g2, b2]).toEqual([255, 255, 255]);
    // The centre is the logo in both, and no corner is cut away in the maskable icon.
    expect(pixelAt(maskable, 256, 256)[0]).toBeGreaterThan(180);
    expect(pixelAt(maskable, 0, 0)[3]).toBe(255);
  });

  it('fills the whole square with the mark when a maskable icon has no logo', async () => {
    const image = await rgba(await squareInstallIcon(Buffer.alloc(0), '', 192, 'maskable'));
    expect(pixelAt(image, 0, 0)[3]).toBe(255);
    expect(pixelAt(image, 191, 191)[3]).toBe(255);
  });

  it('rounds the corners of the 192 mark, as the design does', async () => {
    const icon = await squareInstallIcon(Buffer.from('not an image'), 'image/png', 192);
    const image = await rgba(icon);
    expect(pixelAt(image, 0, 0)[3]).toBe(0);
    expect(pixelAt(image, 96, 96)[3]).toBe(255);
  });
});

import { describe, expect, it } from 'vitest';
import { organisationManifest } from '../../../packages/platform/src/application/organisations/install-manifest.js';
import { signInTheme } from '../../../packages/platform/src/application/organisations/organisation-service.js';

describe('organisation install manifest', () => {
  it('opens the organisation sign-in page and keeps each organisation a separate app', () => {
    const manifest = organisationManifest({
      code: 'asha',
      displayName: 'Asha Trust',
      theme: { brand: '#112233', background: '#fafafa' },
    });
    expect(manifest).toMatchObject({
      name: 'Asha Trust',
      short_name: 'Asha Trust',
      id: '/o/asha/',
      start_url: '/o/asha/sign-in',
      scope: '/',
      theme_color: '#112233',
      background_color: '#fafafa',
    });
    const icons = manifest['icons'] as { src: string }[];
    expect(icons.every((icon) => icon.src.startsWith('/icons/'))).toBe(true);
  });

  it('uses the organisation logo as the home-screen icon', () => {
    const logoUrl = '/api/auth/organisations/asha/logo?v=3';
    const manifest = organisationManifest({
      code: 'asha',
      displayName: 'Asha Trust',
      theme: null,
      logoUrl,
      logoMime: 'image/png',
    });
    const icons = manifest['icons'] as { src: string; type: string; purpose?: string }[];
    expect(icons.map((icon) => icon.src)).toEqual([
      '/api/auth/organisations/asha/icon/192?v=3&i=5',
      '/api/auth/organisations/asha/icon/256?v=3&i=5',
      '/api/auth/organisations/asha/icon/384?v=3&i=5',
      '/api/auth/organisations/asha/icon/512?v=3&i=5',
      '/api/auth/organisations/asha/icon/512?v=3&i=5&p=maskable',
      '/api/auth/organisations/asha/icon/180?v=3&i=5',
    ]);
    expect(icons.every((icon) => icon.type === 'image/png')).toBe(true);
    expect(icons.map((icon) => icon.purpose)).toEqual(['any', 'any', 'any', 'any', 'maskable', undefined]);
    // The maskable icon is a different image, so it never shares an address with an any icon.
    const maskable = icons.filter((icon) => icon.purpose === 'maskable').map((icon) => icon.src);
    expect(icons.filter((icon) => icon.purpose !== 'maskable').some((icon) => maskable.includes(icon.src))).toBe(false);
  });

  it('describes the app, and asks for a standalone window', () => {
    const manifest = organisationManifest({ code: 'asha', displayName: 'Asha Trust', theme: null });
    expect(manifest).toMatchObject({ description: 'Asha Trust on OneNGO', lang: 'en', display: 'standalone', display_override: ['standalone'] });
  });

  it('gives a new logo version a new icon address, so an installed app picks up the change', () => {
    const srcs = (version: number) =>
      (organisationManifest({ code: 'asha', displayName: 'Asha Trust', theme: null, logoUrl: `/api/auth/organisations/asha/logo?v=${version}`, logoMime: 'image/png' })['icons'] as { src: string }[]).map(
        (icon) => icon.src,
      );
    const before = srcs(3);
    const after = srcs(4);
    expect(after).toHaveLength(before.length);
    for (let i = 0; i < before.length; i++) expect(after[i]).not.toBe(before[i]);
    expect(after.every((src) => src.includes('v=4'))).toBe(true);
  });

  it('uses the product icons when the logo is missing or not one this app serves', () => {
    const iconsFor = (logoUrl: string | null, logoMime: string | null) =>
      (organisationManifest({ code: 'asha', displayName: 'Asha Trust', theme: null, logoUrl, logoMime })['icons'] as { src: string }[]).map((icon) => icon.src);
    const mark = ['/icons/icon-192.png', '/icons/icon-512.png', '/icons/icon-maskable-512.png', '/icons/apple-touch-icon.png'];
    expect(iconsFor(null, null)).toEqual(mark);
    expect(iconsFor('/api/organisation/logo?v=1', 'image/png')).toEqual(mark);
    expect(iconsFor('https://cdn.example/logo.png', 'image/png')).toEqual(mark);
    expect(iconsFor('/api/auth/organisations/asha/logo?v=1', 'image/svg+xml')).toEqual(mark);
  });

  it('serves a WebP logo through the same square icons as PNG and JPEG', () => {
    const icons = (organisationManifest({ code: 'asha', displayName: 'Asha Trust', theme: null, logoUrl: '/api/auth/organisations/asha/logo?v=2', logoMime: 'image/webp' })['icons'] as { src: string }[]).map((icon) => icon.src);
    expect(icons[0]).toBe('/api/auth/organisations/asha/icon/192?v=2&i=5');
  });

  it('keeps the organisation name as the home-screen label even when it is long, never the code', () => {
    const manifest = organisationManifest({
      code: 'asha',
      displayName: 'Asha Charitable Foundation',
      theme: null,
    });
    expect(manifest['name']).toBe('Asha Charitable Foundation');
    expect(manifest['short_name']).toBe('Asha Charitable Foundation');
    expect(manifest['theme_color']).toBe('#1f5f8b');
  });

  it('ignores a colour token that could not be a colour', () => {
    const manifest = organisationManifest({
      code: 'asha',
      displayName: 'Asha Trust',
      theme: { brand: 'red; background: url(https://evil.example)' },
    });
    expect(manifest['theme_color']).toBe('#1f5f8b');
  });
});

describe('public theme colours', () => {
  it('keeps colour tokens and drops names and blank values', () => {
    expect(
      signInTheme({
        brand: '#112233',
        brandForeground: '#ffffff',
        background: '  ',
        label: 'Secret label',
        legalName: 'Asha Foundation Trust',
      }),
    ).toEqual({ brand: '#112233', brandForeground: '#ffffff' });
    expect(signInTheme(null)).toBeNull();
    expect(signInTheme({ label: 'Only a name' })).toBeNull();
  });
});

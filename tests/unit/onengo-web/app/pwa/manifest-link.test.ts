import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { manifestHref, pointManifest } from '../../../../../apps/onengo/web/src/app/pwa/install';

/** The few parts of a link element and the head that `pointManifest` touches. */
class FakeLink {
  rel = '';
  private value = '';
  removed = false;
  set href(next: string) {
    this.value = next;
  }
  get href(): string {
    return this.value;
  }
  getAttribute(name: string): string | null {
    return name === 'href' ? this.value : null;
  }
  remove(): void {
    this.removed = true;
    links.splice(links.indexOf(this), 1);
  }
}

let links: FakeLink[] = [];

beforeEach(() => {
  links = [];
  vi.stubGlobal('document', {
    createElement: () => new FakeLink(),
    querySelector: (selector: string) => (selector === 'link[rel="manifest"]' ? (links.find((l) => l.rel === 'manifest') ?? null) : null),
    head: { append: (link: FakeLink) => links.push(link) },
  });
});

afterEach(() => vi.unstubAllGlobals());

describe('manifest address', () => {
  it('is the signed-in organisation, lower-cased', () => {
    expect(manifestHref('asha')).toBe('/api/auth/organisations/asha/manifest.webmanifest');
    expect(manifestHref(' Asha ')).toBe('/api/auth/organisations/asha/manifest.webmanifest');
  });

  it('is nothing for a value that is not a sign-in code', () => {
    for (const bad of [null, undefined, '', '  ', '../x', 'a b', 'a'.repeat(41), '-asha']) expect(manifestHref(bad)).toBeNull();
  });
});

describe('manifest link', () => {
  it('is added for the signed-in organisation when the page has none', () => {
    pointManifest('asha');
    expect(links).toHaveLength(1);
    expect(links[0]?.rel).toBe('manifest');
    expect(links[0]?.href).toBe('/api/auth/organisations/asha/manifest.webmanifest');
  });

  it('follows a change of organisation without adding a second link', () => {
    pointManifest('asha');
    pointManifest('riverbank');
    expect(links).toHaveLength(1);
    expect(links[0]?.href).toBe('/api/auth/organisations/riverbank/manifest.webmanifest');
  });

  it('is left alone when it already points at the organisation', () => {
    pointManifest('asha');
    const first = links[0];
    pointManifest('asha');
    expect(links[0]).toBe(first);
    expect(links).toHaveLength(1);
  });

  it('is removed when there is no organisation, so Settings cannot install the wrong one', () => {
    pointManifest('asha');
    pointManifest(null);
    expect(links).toHaveLength(0);
  });
});

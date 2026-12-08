import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { ReceiptLinkService } from '../../../packages/platform/src/application/actions/receipt-link.js';

describe('link for an automation', () => {
  function service(existing: { tokenEnc: string; revoked: boolean } | undefined) {
    const saved: unknown[] = [];
    const audited: unknown[] = [];
    const store = {
      link: async () => existing,
      saveLink: async (_tx: unknown, link: unknown) => void saved.push(link),
    };
    const crypto = {
      sha256: (s: string) => `h:${s}`,
      randomToken: () => 'new-token',
      encryptSecret: (s: string) => `enc:${s}`,
      decryptSecret: (s: string) => s.replace(/^enc:/, ''),
    };
    const audit = { audit: async (_tx: unknown, entry: unknown) => void audited.push(entry) };
    const links = new ReceiptLinkService({} as never, store as never, {} as never, {} as never, {} as never, {} as never, crypto as never, audit as never);
    return { links, saved, audited };
  }

  it('creates a link and audits it under the automation', async () => {
    const { links, saved, audited } = service(undefined);
    expect(await links.forAutomation({} as never, 'r1', 'system:automation:thanks')).toBe('/r/new-token');
    expect(saved).toEqual([{ receiptId: 'r1', exists: false, tokenHash: 'h:new-token', tokenEnc: 'enc:new-token', actorId: 'system:automation:thanks' }]);
    expect(audited).toEqual([{ actorId: 'system:automation:thanks', action: 'receipt.link.created', entity: 'receipt', entityId: 'r1' }]);
  });

  it('returns the live link without creating another', async () => {
    const { links, saved, audited } = service({ tokenEnc: 'enc:kept', revoked: false });
    expect(await links.forAutomation({} as never, 'r1', 'system:automation:thanks')).toBe('/r/kept');
    expect(saved).toEqual([]);
    expect(audited).toEqual([]);
  });

  it('replaces a revoked link with a new address', async () => {
    const { links, saved } = service({ tokenEnc: 'enc:old', revoked: true });
    expect(await links.forAutomation({} as never, 'r1', 'system:automation:thanks')).toBe('/r/new-token');
    expect(saved).toMatchObject([{ exists: true, tokenEnc: 'enc:new-token' }]);
  });
});

describe('public receipt images', () => {
  function service(file: { name: string; mime: string; size: number; storageKey: string; storeRef: string } | undefined) {
    let open = 0;
    const reads: { open: number; ref: unknown }[] = [];
    const definitionReads: number[] = [];
    const transactions = {
      withTenant: async (_id: string, run: (tx: never) => Promise<unknown>) => {
        open += 1;
        try {
          return await run({} as never);
        } finally {
          open -= 1;
        }
      },
    };
    const store = {
      findLive: async () => ({ tenantId: 't1', receiptId: 'r1' }),
      file: async () => file,
      record: async () => ({ typeKey: 'donation', number: 'D-1', data: { donorName: 'Public Donor' } }),
    };
    const defs = {
      get: async () => {
        definitionReads.push(open);
        return { body: { label: 'Donation', titleField: 'donorName', fields: [{ key: 'donorName', label: 'Donor name', type: 'text' }] } };
      },
    };
    const receipts = {
      get: async () => ({ id: 'r1', recordId: 'rec1', number: 'R-1', date: '2026-11-05', amount: '10', status: 'issued', voidReason: null, seriesKey: 'donation' }),
      issuer: async () => ({ logo: { fileId: 'f1', version: 1 }, signatories: [{ name: 'Meera Shah', designation: null, file: { fileId: 'f2' } }] }),
      series: async () => undefined,
      content: async () => undefined,
    };
    const files = {
      read: async (_tenantId: string, ref: unknown) => {
        reads.push({ open, ref });
        return Readable.from([Buffer.from('png')]);
      },
    };
    const links = new ReceiptLinkService(
      transactions as never,
      store as never,
      defs as never,
      {} as never,
      receipts as never,
      files as never,
      { sha256: (s: string) => `h:${s}` } as never,
      {} as never,
    );
    return { links, reads, definitionReads };
  }

  it('reads the record type definition after the receipt transaction ends', async () => {
    const { links, definitionReads } = service(undefined);
    const view = await links.view('a'.repeat(32));
    expect(view).toMatchObject({ donor: { label: 'Donor name', value: 'Public Donor' }, recordTypeLabel: 'Donation', recordNumber: 'D-1' });
    expect(definitionReads).toEqual([0]);
  });

  it('reads the stored image after the receipt transaction ends', async () => {
    const { links, reads } = service({ name: 'logo.png', mime: 'image/png', size: 3, storageKey: 't1/logo', storeRef: 'default' });
    const image = await links.image('a'.repeat(32), 'logo');
    expect(image.file).toEqual({ name: 'logo.png', mime: 'image/png', size: 3 });
    expect(reads).toEqual([{ open: 0, ref: { storage_key: 't1/logo', store_ref: 'default' } }]);
  });

  it('does not read the store when the file is gone', async () => {
    const { links, reads } = service(undefined);
    await expect(links.image('a'.repeat(32), 'signature')).rejects.toThrow('Receipt not found.');
    expect(reads).toEqual([]);
  });
});

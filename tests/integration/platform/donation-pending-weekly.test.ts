import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prepareDeployment } from '../../../packages/platform/src/prepare-deployment.js';
import { createWorld, expectCode, type TestWorld } from '../../support/platform/helpers.js';
import { PRODUCT_ROOT } from '../../support/paths.js';

const folders = readdirSync(join(PRODUCT_ROOT, 'modules'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();

let w: TestWorld;
beforeAll(async () => {
  w = await createWorld({ donations: false });
  const deployed = await prepareDeployment(w.platform.db, { shippedModules: folders });
  const ctx = w.as(w.ngoA);
  for (const key of ['members', 'donations']) await w.platform.definitions.enableModule(ctx, deployed.modules.find((m) => m.manifest.key === key)!.manifest);
}, 120_000);
afterAll(() => w.close());

const ctx = () => w.as(w.ngoA);

/** A member donor, created the way the product creates one: a member record, then the donor copy from the outbox. */
async function memberDonor(email: string, displayName: string) {
  const { userId } = await w.platform.people.add(ctx(), { email, displayName, roles: [] });
  const member = await w.platform.records.create(ctx(), 'member', { login: userId, phone: '+91 98000 10000', addressLine1: '5 Park Road', city: 'Mysuru' });
  await w.platform.dispatcher.runOnce();
  const found = (await w.platform.records.list(ctx(), 'donor')).find((d) => d.data.member === member.record.id);
  return found!.id;
}

const individualDonor = async (name: string, email: string) =>
  (await w.platform.records.create(ctx(), 'donor', { donorType: 'individual', name, email })).record.id;

const give = (donorId: string, amount: number) =>
  w.platform.records.create(ctx(), 'donation', { donor: donorId, amount, donationType: 'onetime' });
const summaries = () => w.mail.sent.filter((m) => /Your pending donations/.test(m.subject));
const runOutbox = async () => {
  for (let i = 0; i < 4; i++) await w.platform.dispatcher.runOnce();
};

describe('a new donation', () => {
  it('starts as pending', async () => {
    const { record } = await give(await memberDonor('starts@example.org', 'Starts Pending'), 100);
    expect(record.status).toBe('pending');
  });
});

describe('the weekly summary of pending donations', () => {
  it('emails each member donor one message that totals their pending donations, on the Saturday', async () => {
    const asha = await memberDonor('asha.summary@example.org', 'Asha Summary');
    const ravi = await memberDonor('ravi.summary@example.org', 'Ravi Summary');
    await memberDonor('nopending.summary@example.org', 'No Pending Summary');
    await give(asha, 300);
    await give(asha, 200);
    await give(ravi, 150);

    const found = (await w.platform.records.list(ctx(), 'donor', { limit: 100 })).find((d) => d.id === asha)!;
    expect(found.data).toMatchObject({ pendingCount: 2, pendingAmount: 500 });

    // The first tick only starts the clock; the Saturday tick is the first one due.
    await w.platform.automations.tick(new Date('2026-12-02T00:00:00Z'));
    w.mail.sent.length = 0;
    await w.platform.automations.tick(new Date('2026-12-05T04:30:00Z'));
    await runOutbox();

    const to = (email: string) => summaries().filter((m) => m.to === email);
    expect(to('asha.summary@example.org')).toHaveLength(1);
    expect(to('asha.summary@example.org')[0]!.text).toContain('Pending donations: 2');
    expect(to('asha.summary@example.org')[0]!.text).toContain('500');
    expect(to('ravi.summary@example.org')).toHaveLength(1);
    expect(to('nopending.summary@example.org')).toHaveLength(0);

    // The same Saturday is not sent twice.
    w.mail.sent.length = 0;
    await w.platform.automations.tick(new Date('2026-12-05T05:30:00Z'));
    await runOutbox();
    expect(summaries()).toHaveLength(0);
  });

  it('does not email individual or organisation donors, even with a pending donation and an email', async () => {
    const individual = await individualDonor('Individual Summary', 'individual.summary@example.org');
    await give(individual, 400);
    await w.platform.automations.tick(new Date('2026-12-12T00:00:00Z'));
    w.mail.sent.length = 0;
    await w.platform.automations.tick(new Date('2026-12-12T04:30:00Z'));
    await runOutbox();
    expect(summaries().filter((m) => m.to === 'individual.summary@example.org')).toHaveLength(0);
  });

  it('stops once the donations are paid or cancelled', async () => {
    const meera = await memberDonor('meera.summary@example.org', 'Meera Summary');
    const { record } = await give(meera, 250);
    await w.platform.records.transition(ctx(), record.id, 'cancel', { expectedVersion: record.version });
    await w.platform.automations.tick(new Date('2026-12-19T00:00:00Z'));
    w.mail.sent.length = 0;
    await w.platform.automations.tick(new Date('2026-12-19T04:30:00Z'));
    await runOutbox();
    expect(summaries().filter((m) => m.to === 'meera.summary@example.org')).toHaveLength(0);
  });
});

describe('the Send reminder action', () => {
  it('is refused for an individual donor and runs for a member donor', async () => {
    const individual = await individualDonor('Action Individual', 'action.individual@example.org');
    const { record: individualGift } = await give(individual, 100);
    await expectCode(w.platform.actions.run(ctx(), 'donation', individualGift.id, 'sendReminder', {}), 'rule_violation');

    const member = await memberDonor('action.member@example.org', 'Action Member');
    const { record: memberGift } = await give(member, 100);
    await expect(w.platform.actions.run(ctx(), 'donation', memberGift.id, 'sendReminder', {})).resolves.toBeDefined();
  });
});

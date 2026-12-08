import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prepareDeployment } from '../../../packages/platform/src/prepare-deployment.js';
import { createWorld, type TestWorld } from '../../support/platform/helpers.js';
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

async function memberDonor(email: string, displayName: string) {
  const { userId } = await w.platform.people.add(ctx(), { email, displayName, roles: [] });
  const member = await w.platform.records.create(ctx(), 'member', { login: userId, phone: '+91 98000 10000', addressLine1: '5 Park Road', city: 'Mysuru' });
  await w.platform.dispatcher.runOnce();
  const found = (await w.platform.records.list(ctx(), 'donor')).find((d) => d.data.member === member.record.id);
  return found!.id;
}

const individualDonor = async (name: string) =>
  (await w.platform.records.create(ctx(), 'donor', { donorType: 'individual', name })).record.id;

const give = (donor: string, data: Record<string, unknown>) => w.platform.records.create(ctx(), 'donation', { donor, amount: 100, ...data });
const regular = (donor: string, startDate: string, endDate: string) => give(donor, { donationType: 'regular', startDate, endDate });
const overlapMessage = /covers part of these months/;

describe('choosing the donor', () => {
  it('needs an existing donor and does not accept a typed name', async () => {
    await expect(w.platform.records.create(ctx(), 'donation', { amount: 100 })).rejects.toMatchObject({
      issues: expect.arrayContaining([expect.objectContaining({ path: '/donor' })]),
    });
    const donor = await individualDonor('Kavya Rao');
    const { record } = await give(donor, {});
    expect(record.data).toMatchObject({ donorName: 'Kavya Rao', donorType: 'individual' });
    await expect(give(donor, { donorName: 'Someone Else' })).rejects.toMatchObject({
      issues: expect.arrayContaining([expect.objectContaining({ path: '/donorName' })]),
    });
  });
});

describe('the donation type follows the donor type', () => {
  it('gives an individual or organisation a one-time donation by default and refuses Regular', async () => {
    for (const donorType of ['individual', 'organisation']) {
      const donor = (await w.platform.records.create(ctx(), 'donor', { donorType, name: `${donorType} donor` })).record.id;
      expect((await give(donor, {})).record.data.donationType).toBe('onetime');
      await expect(regular(donor, '2026-05-01', '2026-05-31')).rejects.toMatchObject({
        issues: expect.arrayContaining([expect.objectContaining({ path: '/donationType' })]),
      });
    }
  });
  it('lets a member pick Regular or One-time, and asks which', async () => {
    const donor = await memberDonor('type.member@example.org', 'Type Member');
    await expect(give(donor, {})).rejects.toMatchObject({
      issues: expect.arrayContaining([expect.objectContaining({ path: '/donationType' })]),
    });
    expect((await give(donor, { donationType: 'onetime' })).record.data.donationType).toBe('onetime');
    expect((await regular(donor, '2026-05-01', '2026-05-31')).record.data.donationType).toBe('regular');
  });
});

describe('the dates of a Regular donation', () => {
  it('keeps the dates chosen and lists the months they cover', async () => {
    const donor = await memberDonor('dates.member@example.org', 'Dates Member');
    const { record } = await regular(donor, '2026-05-01', '2026-07-31');
    expect(record.data).toMatchObject({ startDate: '2026-05-01', endDate: '2026-07-31', monthsCovered: 'May 2026, June 2026, July 2026' });
    const crossing = (await regular(donor, '2026-11-15', '2027-02-03')).record;
    expect(crossing.data.monthsCovered).toBe('November 2026, December 2026, January 2027, February 2027');
  });

  it('needs a start date and an end date', async () => {
    const donor = await memberDonor('rules.member@example.org', 'Rules Member');
    await expect(give(donor, { donationType: 'regular', endDate: '2026-05-31' })).rejects.toMatchObject({
      issues: expect.arrayContaining([expect.objectContaining({ path: '/startDate' })]),
    });
    await expect(give(donor, { donationType: 'regular', startDate: '2026-05-01' })).rejects.toMatchObject({
      issues: expect.arrayContaining([expect.objectContaining({ path: '/endDate' })]),
    });
  });

  it('refuses an end date before the start date', async () => {
    const donor = await memberDonor('order.member@example.org', 'Order Member');
    await expect(regular(donor, '2026-06-01', '2026-05-30')).rejects.toMatchObject({
      issues: expect.arrayContaining([expect.objectContaining({ path: '/endDate' })]),
    });
  });

  it('leaves a one-time donation without dates or months', async () => {
    const donor = await individualDonor('One Time');
    const { record } = await give(donor, {});
    expect(record.data.startDate ?? null).toBeNull();
    expect(record.data.endDate ?? null).toBeNull();
    expect(record.data.monthsCovered ?? null).toBeNull();
  });
});

describe('the amount of a member donation', () => {
  async function monthlyDonor(email: string, name: string, monthly: number) {
    const id = await memberDonor(email, name);
    const donor = (await w.platform.records.list(ctx(), 'donor')).find((d) => d.id === id)!;
    await w.platform.records.update(ctx(), id, { expectedVersion: donor.version, data: { monthlyDonation: monthly } });
    return id;
  }
  const raise = (donor: string, data: Record<string, unknown>) => w.platform.records.create(ctx(), 'donation', { donor, ...data });

  it('starts from the monthly donation times the months a Regular donation covers', async () => {
    const donor = await monthlyDonor('amount.member@example.org', 'Amount Member', 500);
    const { record } = await raise(donor, { donationType: 'regular', startDate: '2026-05-10', endDate: '2026-07-20' });
    expect(record.data).toMatchObject({ donorMonthlyDonation: 500, amount: 1500 });
  });

  it('starts a one-time member donation from the monthly donation, and keeps an amount that was typed', async () => {
    const donor = await monthlyDonor('onetime.amount@example.org', 'One Time Amount', 500);
    expect((await raise(donor, { donationType: 'onetime' })).record.data.amount).toBe(500);
    const typed = await raise(donor, { donationType: 'regular', startDate: '2026-05-01', endDate: '2026-07-31', amount: 750 });
    expect(typed.record.data.amount).toBe(750);
  });

  it('follows the dates until the amount is changed by hand', async () => {
    const donor = await monthlyDonor('follow.amount@example.org', 'Follow Amount', 500);
    const first = (await raise(donor, { donationType: 'regular', startDate: '2026-05-01', endDate: '2026-07-31' })).record;
    expect(first.data.amount).toBe(1500);
    const longer = await w.platform.records.update(ctx(), first.id, { expectedVersion: first.version, data: { endDate: '2026-08-31' } });
    expect(longer.record.data.amount).toBe(2000);
    const typed = await w.platform.records.update(ctx(), first.id, { expectedVersion: longer.record.version, data: { amount: 900 } });
    const longest = await w.platform.records.update(ctx(), first.id, { expectedVersion: typed.record.version, data: { endDate: '2026-09-30' } });
    expect(longest.record.data.amount).toBe(900);
  });

  it('asks for an amount when the donor has no monthly donation', async () => {
    const donor = await memberDonor('none.amount@example.org', 'None Amount');
    await expect(raise(donor, { donationType: 'onetime' })).rejects.toMatchObject({
      issues: expect.arrayContaining([expect.objectContaining({ path: '/amount' })]),
    });
  });
});

describe("a member donor's donations need an active member", () => {
  // The donor copy follows the member through the outbox, so run it before reading the donor.
  const profileOf = async (donor: string) => {
    for (let i = 0; i < 4; i++) await w.platform.dispatcher.runOnce();
    return (await w.platform.records.list(ctx(), 'donor')).find((d) => d.id === donor)!.data.profileStatus;
  };

  async function setMemberStatus(donor: string, transition: 'deactivate' | 'reactivate' | 'resign', data?: Record<string, unknown>) {
    const found = (await w.platform.records.list(ctx(), 'donor')).find((d) => d.id === donor)!;
    const member = (await w.platform.records.list(ctx(), 'member')).find((m) => m.id === found.data.member)!;
    const result = await w.platform.records.transition(ctx(), member.id, transition, { expectedVersion: member.version, ...(data ? { data } : {}) });
    // Automations that follow the change (the donor profile) run from the outbox; let them finish before the next step.
    for (let i = 0; i < 4; i++) await w.platform.dispatcher.runOnce();
    return result;
  }

  it('refuses a new donation while the member is not active, and accepts it once reactivated', async () => {
    const donor = await memberDonor('status.member@example.org', 'Status Member');
    await setMemberStatus(donor, 'deactivate', { continueDonations: 'no' });
    await expect(give(donor, { donationType: 'onetime' })).rejects.toThrow(/not active/);
    await setMemberStatus(donor, 'reactivate');
    expect((await give(donor, { donationType: 'onetime' })).record.data.donorMember).toBeTruthy();
  });

  it('refuses edits to a pending donation, but still lets it be cancelled', async () => {
    const donor = await memberDonor('edit.status.member@example.org', 'Edit Status Member');
    const donation = (await give(donor, { donationType: 'onetime' })).record;
    await setMemberStatus(donor, 'deactivate', { continueDonations: 'no' });
    await expect(
      w.platform.records.update(ctx(), donation.id, { expectedVersion: donation.version, data: { notes: 'Changed' } }),
    ).rejects.toThrow(/not active/);
    const cancelled = await w.platform.records.transition(ctx(), donation.id, 'cancel', { expectedVersion: donation.version });
    expect(cancelled.record.status).toBe('cancelled');
  });

  it('asks whether to continue donations when a member is marked inactive', async () => {
    const donor = await memberDonor('ask.status.member@example.org', 'Ask Status Member');
    await expect(setMemberStatus(donor, 'deactivate')).rejects.toMatchObject({
      issues: expect.arrayContaining([expect.objectContaining({ path: '/continueDonations' })]),
    });
  });

  it('keeps the donor profile active and donations going when the member chose to continue', async () => {
    const donor = await memberDonor('continue.status.member@example.org', 'Continue Status Member');
    await setMemberStatus(donor, 'deactivate', { continueDonations: 'yes' });
    expect(await profileOf(donor)).toBe('active');
    expect((await give(donor, { donationType: 'onetime' })).record.data.donorMember).toBeTruthy();
  });

  it('makes the donor profile inactive when the member chose to stop, and back to active on reactivation', async () => {
    const donor = await memberDonor('stop.status.member@example.org', 'Stop Status Member');
    await setMemberStatus(donor, 'deactivate', { continueDonations: 'no' });
    expect(await profileOf(donor)).toBe('inactive');
    await setMemberStatus(donor, 'reactivate');
    expect(await profileOf(donor)).toBe('active');
  });

  it('makes the donor profile inactive when a member resigns, even after choosing to continue', async () => {
    const donor = await memberDonor('resign.status.member@example.org', 'Resign Status Member');
    await setMemberStatus(donor, 'deactivate', { continueDonations: 'yes' });
    await setMemberStatus(donor, 'resign', { notes: 'Moved away' });
    expect(await profileOf(donor)).toBe('inactive');
    await expect(give(donor, { donationType: 'onetime' })).rejects.toThrow(/not active/);
  });

  it('does not check an individual donor', async () => {
    const donor = await individualDonor('Not A Member');
    expect((await give(donor, {})).record.data.donorMember ?? null).toBeNull();
  });
});

describe('Regular donations of one donor do not overlap in a month', () => {
  it('refuses a donation that shares a month with another, even on different days', async () => {
    const donor = await memberDonor('overlap.member@example.org', 'Overlap Member');
    await regular(donor, '2026-06-01', '2026-08-31');
    await expect(regular(donor, '2026-05-20', '2026-06-05')).rejects.toThrow(overlapMessage);
    await expect(regular(donor, '2026-06-20', '2026-06-25')).rejects.toThrow(overlapMessage);
    await expect(regular(donor, '2026-08-15', '2026-09-10')).rejects.toThrow(overlapMessage);
    await expect(regular(donor, '2026-05-01', '2026-09-30')).rejects.toThrow(overlapMessage);
  });

  it('accepts the months next to it, another donor, and a one-time donation in the same month', async () => {
    const donor = await memberDonor('adjacent.member@example.org', 'Adjacent Member');
    const other = await memberDonor('other.member@example.org', 'Other Member');
    await regular(donor, '2026-06-01', '2026-08-31');
    await regular(donor, '2026-05-01', '2026-05-31');
    await regular(donor, '2026-09-01', '2026-09-30');
    await regular(other, '2026-06-01', '2026-08-31');
    await give(donor, { donationType: 'onetime' });
  });

  it('ignores a cancelled donation, and does not count a donation against itself when it is edited', async () => {
    const donor = await memberDonor('cancel.member@example.org', 'Cancel Member');
    const first = (await regular(donor, '2026-07-01', '2026-08-31')).record;
    const cancelled = await w.platform.records.transition(ctx(), first.id, 'cancel', { expectedVersion: first.version });
    expect(cancelled.record.status).toBe('cancelled');
    const second = (await regular(donor, '2026-08-01', '2026-08-31')).record;

    const longer = await w.platform.records.update(ctx(), second.id, { expectedVersion: second.version, data: { endDate: '2026-10-31' } });
    expect(longer.record.data).toMatchObject({ startDate: '2026-08-01', endDate: '2026-10-31', monthsCovered: 'August 2026, September 2026, October 2026' });
    const edited = await w.platform.records.update(ctx(), second.id, { expectedVersion: longer.record.version, data: { notes: 'Changed' } });
    expect(edited.record.data.notes).toBe('Changed');
  });

  it('refuses to move a donation onto months another covers', async () => {
    const donor = await memberDonor('move.member@example.org', 'Move Member');
    await regular(donor, '2026-01-01', '2026-02-28');
    const later = (await regular(donor, '2026-05-01', '2026-05-31')).record;
    await expect(
      w.platform.records.update(ctx(), later.id, { expectedVersion: later.version, data: { startDate: '2026-02-10', endDate: '2026-02-20' } }),
    ).rejects.toThrow(overlapMessage);
  });
});

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prepareDeployment } from '../../../packages/platform/src/prepare-deployment.js';
import { createWorld, type TestWorld } from '../../support/platform/helpers.js';
import { PRODUCT_ROOT } from '../../support/paths.js';

const MODULES_DIR = join(PRODUCT_ROOT, 'modules');
const folders = readdirSync(MODULES_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();

let w: TestWorld;

beforeAll(async () => {
  w = await createWorld({ donations: false });
  const deployed = await prepareDeployment(w.platform.db, { shippedModules: folders });
  const ctx = w.as(w.ngoA);
  for (const key of ['members', 'donations']) await w.platform.definitions.enableModule(ctx, deployed.modules.find((m) => m.manifest.key === key)!.manifest);
}, 120_000);
afterAll(() => w.close());

const ctx = () => w.as(w.ngoA);

async function newMember(email: string, displayName: string, extra: Record<string, unknown> = {}) {
  const { userId } = await w.platform.people.add(ctx(), { email, displayName, roles: [] });
  const member = await w.platform.records.create(ctx(), 'member', {
    login: userId,
    phone: '+91 98000 10000',
    addressLine1: '5 Park Road',
    city: 'Mysuru',
    ...extra,
  });
  await w.platform.dispatcher.runOnce();
  return member.record;
}

const donorOf = async (memberId: string) => {
  const found = (await w.platform.records.list(ctx(), 'donor')).find((d) => d.data.member === memberId);
  return found ? w.platform.records.get(ctx(), found.id) : undefined;
};

describe('the donor module depends on members', () => {
  it('needs the members module, and members works without donations', () => {
    const manifest = (key: string) => JSON.parse(readFileSync(join(MODULES_DIR, key, 'module.json'), 'utf8')) as { dependsOn?: string[] };
    expect(manifest('donations').dependsOn).toEqual(['members']);
    expect(manifest('members').dependsOn ?? []).toEqual([]);
  });
});

describe('creating a donor', () => {
  it('asks for the donor type first, and for what that type needs', async () => {
    await expect(w.platform.records.create(ctx(), 'donor', { name: 'No Type' })).rejects.toMatchObject({
      issues: expect.arrayContaining([expect.objectContaining({ path: '/donorType' })]),
    });
    await expect(w.platform.records.create(ctx(), 'donor', { donorType: 'individual' })).rejects.toMatchObject({
      issues: expect.arrayContaining([expect.objectContaining({ path: '/name' })]),
    });
    await expect(w.platform.records.create(ctx(), 'donor', { donorType: 'member' })).rejects.toMatchObject({
      issues: expect.arrayContaining([expect.objectContaining({ path: '/member' })]),
    });
    const person = await w.platform.records.create(ctx(), 'donor', {
      donorType: 'individual',
      title: 'dr',
      name: 'Anita Sharma',
      gender: 'female',
      dateOfBirth: '1985-03-02',
      email: 'anita.sharma@example.org',
      phone: '+91 98111 22233',
      addressLine1: '9 Hill Street',
      city: 'Pune',
      pincode: '411001',
      state: 'Maharashtra',
      country: 'India',
      pan: 'AAAPA1234A',
    });
    expect(person.record.data).toMatchObject({ donorType: 'individual', title: 'dr', name: 'Anita Sharma', city: 'Pune', pincode: '411001' });
  });

  it('keeps an organisation to its own fields: a contact person, and no personal details or monthly donation', async () => {
    const org = await w.platform.records.create(ctx(), 'donor', {
      donorType: 'organisation',
      name: 'Green Earth Trust',
      contactPerson: 'Rahul Verma',
      title: 'mr',
      gender: 'male',
      dateOfBirth: '1980-01-01',
      monthlyDonation: 500,
      email: 'office@greenearth.example.org',
    });
    expect(org.record.data).toMatchObject({ donorType: 'organisation', name: 'Green Earth Trust', contactPerson: 'Rahul Verma' });
    expect(org.record.data).not.toHaveProperty('title');
    expect(org.record.data).not.toHaveProperty('gender');
    expect(org.record.data).not.toHaveProperty('dateOfBirth');
    expect(org.record.data).not.toHaveProperty('monthlyDonation');
  });

  it('ignores a member link and a contact person on an individual', async () => {
    const member = await newMember('stray.link@example.org', 'Stray Link');
    const individual = await w.platform.records.create(ctx(), 'donor', {
      donorType: 'individual',
      name: 'Not A Member',
      member: member.id,
      contactPerson: 'Someone',
    });
    expect(individual.record.data).not.toHaveProperty('member');
    expect(individual.record.data).not.toHaveProperty('contactPerson');
  });
});

describe('a member donor', () => {
  it('is made automatically with the member, carrying PAN and the monthly amount once', async () => {
    const member = await newMember('auto.donor@example.org', 'Auto Donor', { pan: 'BBBPB1234B', monthlyDonation: 300 });
    const donor = (await donorOf(member.id))!;
    expect(donor.data).toMatchObject({
      donorType: 'member',
      member: member.id,
      login: member.data.login,
      name: 'Auto Donor',
      email: 'auto.donor@example.org',
      phone: '+91 98000 10000',
      addressLine1: '5 Park Road',
      city: 'Mysuru',
      pan: 'BBBPB1234B',
      monthlyDonation: 300,
    });
  });

  it('is not made when "Create a donor profile" is unticked', async () => {
    const member = await newMember('no.donor@example.org', 'No Donor', { createDonor: false });
    expect(await donorOf(member.id)).toBeUndefined();
  });

  it('is made from a person chosen in the form, taking the member profile', async () => {
    const member = await newMember('picked.donor@example.org', 'Picked Donor', { createDonor: false });
    const donor = await w.platform.records.create(ctx(), 'donor', { donorType: 'member', member: member.id, pan: 'CCCPC1234C' });
    expect(donor.record.data).toMatchObject({
      donorType: 'member',
      name: 'Picked Donor',
      email: 'picked.donor@example.org',
      phone: '+91 98000 10000',
      city: 'Mysuru',
      pan: 'CCCPC1234C',
    });
  });

  it('follows the member profile when it changes, and cannot be edited on its own', async () => {
    const member = await newMember('follow.donor@example.org', 'Follow Donor');
    const donor = (await donorOf(member.id))!;

    await w.platform.records.update(ctx(), member.id, {
      expectedVersion: member.version,
      data: { phone: '+91 98000 20000', city: 'Hubballi', addressLine1: '77 New Lane' },
    });
    await w.platform.dispatcher.runOnce();
    const after = await w.platform.records.get(ctx(), donor.id);
    expect(after.data).toMatchObject({ phone: '+91 98000 20000', city: 'Hubballi', addressLine1: '77 New Lane' });

    await expect(
      w.platform.records.update(ctx(), donor.id, { expectedVersion: after.version, data: { phone: '+91 98000 30000' } }),
    ).rejects.toMatchObject({ issues: expect.arrayContaining([expect.objectContaining({ path: '/phone' })]) });

    // What belongs to the donor alone can still be changed.
    const edited = await w.platform.records.update(ctx(), donor.id, { expectedVersion: after.version, data: { notes: 'Gives at Diwali', monthlyDonation: 150 } });
    expect(edited.record.data).toMatchObject({ notes: 'Gives at Diwali', monthlyDonation: 150 });
  });

  it('can be edited like any donor once it is no longer a member donor', async () => {
    const member = await newMember('detach.donor@example.org', 'Detach Donor');
    const donor = (await donorOf(member.id))!;
    const changed = await w.platform.records.update(ctx(), donor.id, { expectedVersion: donor.version, data: { donorType: 'individual' } });
    const edited = await w.platform.records.update(ctx(), donor.id, { expectedVersion: changed.record.version, data: { phone: '+91 98000 40000' } });
    expect(edited.record.data).toMatchObject({ donorType: 'individual', phone: '+91 98000 40000' });
  });
});

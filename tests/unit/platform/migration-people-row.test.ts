import { describe, expect, it } from 'vitest';
import type { PeopleSpec } from '../../../packages/platform/src/application/migration/mapping.js';
import { readPersonRow, type PersonEnv } from '../../../packages/platform/src/application/migration/people.js';

const SPEC: PeopleSpec = {
  oldId: 'Id',
  email: 'Email',
  name: 'Name',
  roles: { column: 'Roles', separator: ';', map: { Volunteer: 'volunteer', Guest: null } },
  status: { column: 'Active', active: ['1', 'yes'], suspended: ['0', 'no'] },
  locale: 'Lang',
};

const ENV: PersonEnv = {
  roles: new Map([
    ['volunteer', { requireTwoStep: false, grantable: true }],
    ['secure', { requireTwoStep: true, grantable: true }],
    ['powerful', { requireTwoStep: false, grantable: false }],
  ]),
  locales: new Set(['en', 'hi']),
};

const GOOD = { Id: 'L-1', Email: 'asha@example.org', Name: 'Asha', Roles: '', Active: '1', Lang: '' };

/** The problems of a row, as [column, message] pairs; `cells` overrides the good row. */
function problemsOf(cells: Partial<typeof GOOD>, spec: PeopleSpec = SPEC) {
  const row = { ...GOOD, ...cells } as Record<string, string>;
  return readPersonRow(spec, (column) => row[column] ?? '', ENV).problems.map((p) => [p.column, p.message]);
}

describe('people rows: messages say what was found and what to do', () => {
  it('loads a good row with no problems', () => {
    const row: Record<string, string> = { ...GOOD, Roles: 'Volunteer', Active: 'yes', Lang: 'hi' };
    const { person, problems } = readPersonRow(SPEC, (column) => row[column] ?? '', ENV);
    expect(problems).toEqual([]);
    expect(person).toEqual({ oldId: 'L-1', email: 'asha@example.org', name: 'Asha', roles: ['volunteer'], status: 'active', locale: 'hi' });
  });

  it('says what is wrong with an email and shows the address as the file has it', () => {
    expect(problemsOf({ Email: 'asha.example.org' })).toEqual([['Email', "Email is not a valid address: it has no @ sign. The value in the file is 'asha.example.org'."]]);
  });

  it('names the defect in an email that has a space, a second @, no part before @, or no domain', () => {
    expect(problemsOf({ Email: 'asha @example.org' })).toEqual([['Email', "Email is not a valid address: it contains a space. The value in the file is 'asha @example.org'."]]);
    expect(problemsOf({ Email: 'asha@b@example.org' })).toEqual([['Email', "Email is not a valid address: it has more than one @ sign. The value in the file is 'asha@b@example.org'."]]);
    expect(problemsOf({ Email: '@example.org' })).toEqual([['Email', "Email is not a valid address: nothing comes before the @ sign. The value in the file is '@example.org'."]]);
    expect(problemsOf({ Email: 'asha@example' })).toEqual([
      ['Email', "Email is not a valid address: the part after the @ sign needs a domain, such as example.org. The value in the file is 'asha@example'."],
    ]);
  });

  it('says an email with the right parts but a bad shape should be checked for typos', () => {
    expect(problemsOf({ Email: 'asha@.org' })).toEqual([['Email', "Email is not a valid address. Check the address for typos. The value in the file is 'asha@.org'."]]);
  });

  it('cuts a very long email short in the message', () => {
    const long = `${'a'.repeat(260)}@example.org`;
    expect(problemsOf({ Email: long })).toEqual([['Email', `Email is not a valid address: it is longer than 254 characters. The value in the file is '${'a'.repeat(60)}…'.`]]);
  });

  it('says an email is empty rather than not valid', () => {
    expect(problemsOf({ Email: '' })).toEqual([['Email', 'Email is empty. Every person needs an email address.']]);
  });

  it('cuts a long value short so one cell cannot fill the message', () => {
    expect(problemsOf({ Active: 'x'.repeat(80) })).toEqual([
      ['Active', `Status '${'x'.repeat(60)}…' is not listed as active or suspended in the mapping (active: 1, yes; suspended: 0, no). Correct it in the file, or add the value to the mapping.`],
    ]);
  });

  it('lists the status values the mapping accepts when the value is not one of them', () => {
    expect(problemsOf({ Active: 'maybe' })).toEqual([
      ['Active', "Status 'maybe' is not listed as active or suspended in the mapping (active: 1, yes; suspended: 0, no). Correct it in the file, or add the value to the mapping."],
    ]);
  });

  it('says a status is empty and lists the accepted values', () => {
    expect(problemsOf({ Active: '' })).toEqual([
      ['Active', 'Status is empty. The mapping accepts active: 1, yes; suspended: 0, no. Enter one of those values.'],
    ]);
  });

  it('lists the languages the organisation offers', () => {
    expect(problemsOf({ Lang: 'xx' })).toEqual([
      ['Lang', "Language 'xx' is not offered by this organisation. Offered: en, hi. Correct the value in the file, or leave the cell empty."],
    ]);
  });

  it('lists the roles that exist, and points to the roles mapping for a file value', () => {
    expect(problemsOf({ Roles: 'Mystery' })).toEqual([
      ['Roles', "Role 'Mystery' does not exist. Roles in this organisation: powerful, secure, volunteer. In the roles mapping, map the value to one of these, or choose to ignore it."],
    ]);
  });

  it('asks for existing roles, not a mapping, when the roles are fixed in the mapping', () => {
    const fixed: PeopleSpec = { ...SPEC, roles: { fixed: ['nope'] } };
    expect(problemsOf({}, fixed)).toEqual([
      [undefined, "Role 'nope' does not exist. Roles in this organisation: powerful, secure, volunteer. Use only roles that exist in this organisation."],
    ]);
  });

  it('says what the migrator may not give, in the same words as the role rules elsewhere', () => {
    expect(problemsOf({ Roles: 'powerful' })).toEqual([
      ['Roles', "You cannot give the role 'powerful' because it grants more permissions than you hold."],
    ]);
  });

  it('says a role needs two-step sign-in, and what to do about it', () => {
    expect(problemsOf({ Roles: 'secure' })).toEqual([
      ['Roles', "Role 'secure' requires two-step sign-in, so it cannot be given here. Give it after the person has signed in and set up two-step verification."],
    ]);
  });
});

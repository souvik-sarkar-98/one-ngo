import type { PeopleSpec } from './mapping.js';

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
export const MAX_EMAIL = 254;
export const MAX_NAME = 120;
export const MAX_OLD_ID = 200;

/** A cell's value as a message shows it: quoted, and cut short so one long cell cannot fill the message. */
export const shown = (value: string) => `'${value.length > 60 ? `${value.slice(0, 60)}…` : value}'`;

/**
 * What is wrong with an email, and the address as the file has it. The message is kept with the check and the run
 * until the migration data is deleted (see `MigrationService.purge`), which clears it.
 */
export function emailProblem(raw: string): string {
  if (!raw) return 'Email is empty. Every person needs an email address.';
  const base = 'Email is not a valid address';
  const found = ` The value in the file is ${shown(raw)}.`;
  if (raw.length > MAX_EMAIL) return `${base}: it is longer than ${MAX_EMAIL} characters.${found}`;
  if (/\s/.test(raw)) return `${base}: it contains a space.${found}`;
  const parts = raw.split('@');
  if (parts.length === 1) return `${base}: it has no @ sign.${found}`;
  if (parts.length > 2) return `${base}: it has more than one @ sign.${found}`;
  if (!parts[0]) return `${base}: nothing comes before the @ sign.${found}`;
  if (!/\.[^.]+$/.test(parts[1]!)) return `${base}: the part after the @ sign needs a domain, such as example.org.${found}`;
  return `${base}. Check the address for typos.${found}`;
}
/** A list of accepted values for a message, or `none` when there are none. */
const listOf = (values: readonly string[]) => (values.length ? values.join(', ') : 'none');

/** Said when a legacy user id already stands for another email here. */
export const LINKED_ELSEWHERE = 'This legacy user id is already linked to someone else here.';
/** Said for a globally disabled account; it must not say more (see risk R3). */
export const CANNOT_ADD = 'This email cannot be added. Ask the person to contact support.';

/** What the organisation's roles allow, for the person doing the migration. */
export interface RoleRule {
  requireTwoStep: boolean;
  /** The person migrating may give this role (they hold everything it allows, or manage roles). */
  grantable: boolean;
}

export interface PersonEnv {
  roles: ReadonlyMap<string, RoleRule>;
  /** Language codes the organisation offers. */
  locales: ReadonlySet<string>;
}

export interface ParsedPerson {
  oldId: string;
  /** Trimmed and lowercased. */
  email: string;
  name: string;
  /** Role keys, mapped and without duplicates. */
  roles: string[];
  status: 'active' | 'suspended';
  locale: string | null;
}

export interface PersonProblem {
  column?: string;
  message: string;
}

/** A row that only adds roles to a person another file (or an earlier run) already added: no email and no name. */
export interface ParsedSupplement {
  oldId: string;
  /** Role keys, mapped and without duplicates. Added to the person's roles; none are removed. */
  roles: string[];
}

/**
 * The person a row describes, or why the row cannot be loaded. A row with no email and no name for a legacy id
 * that `known` reports as already added is a supplement: it only adds roles. Pure: nothing is looked up or saved.
 */
export function readPersonRow(
  spec: PeopleSpec,
  cell: (column: string) => string,
  env: PersonEnv,
  known?: (oldId: string) => boolean,
): { person?: ParsedPerson; supplement?: ParsedSupplement; problems: PersonProblem[] } {
  const problems: PersonProblem[] = [];
  const oldId = cell(spec.oldId);
  if (!oldId) problems.push({ column: spec.oldId, message: `${spec.oldId} is empty; every row needs a legacy id` });
  else if (oldId.length > MAX_OLD_ID) problems.push({ column: spec.oldId, message: `${spec.oldId} is longer than ${MAX_OLD_ID} characters` });

  const rawEmail = cell(spec.email);
  const email = rawEmail.toLowerCase();
  const name = cell(spec.name);
  if (oldId && !email && !name && known?.(oldId)) {
    const roles = rolesOf(spec, cell, env, problems);
    return { supplement: { oldId, roles }, problems };
  }

  if (!EMAIL.test(email) || email.length > MAX_EMAIL) {
    problems.push({
      column: spec.email,
      message: emailProblem(rawEmail),
    });
  }

  if (!name) problems.push({ column: spec.name, message: 'Name is required' });
  else if (name.length > MAX_NAME) problems.push({ column: spec.name, message: `Name is longer than ${MAX_NAME} characters` });

  const roles = rolesOf(spec, cell, env, problems);

  let status: 'active' | 'suspended' = 'active';
  if (spec.status) {
    const value = cell(spec.status.column);
    const same = (v: string) => v.toLowerCase() === value.toLowerCase();
    if (spec.status.active.some(same)) status = 'active';
    else if (spec.status.suspended.some(same)) status = 'suspended';
    else {
      const lists = `active: ${listOf(spec.status.active)}; suspended: ${listOf(spec.status.suspended)}`;
      problems.push({
        column: spec.status.column,
        message: value
          ? `Status ${shown(value)} is not listed as active or suspended in the mapping (${lists}). Correct it in the file, or add the value to the mapping.`
          : `Status is empty. The mapping accepts ${lists}. Enter one of those values.`,
      });
    }
  }

  let locale: string | null = null;
  if (spec.locale) {
    const value = cell(spec.locale);
    if (value) {
      if (env.locales.has(value)) locale = value;
      else problems.push({ column: spec.locale, message: `Language ${shown(value)} is not offered by this organisation. Offered: ${listOf([...env.locales].sort())}. Correct the value in the file, or leave the cell empty.` });
    }
  }
  return problems.length ? { problems } : { person: { oldId, email, name, roles, status, locale }, problems };
}

function rolesOf(spec: PeopleSpec, cell: (column: string) => string, env: PersonEnv, problems: PersonProblem[]): string[] {
  if (!spec.roles) return [];
  const column = 'column' in spec.roles ? spec.roles.column : undefined;
  let wanted: string[];
  if ('fixed' in spec.roles) wanted = spec.roles.fixed;
  else {
    const separator = spec.roles.separator ?? ';';
    const map = spec.roles.map ?? {};
    wanted = [];
    for (const raw of cell(spec.roles.column).split(separator)) {
      const value = raw.trim();
      if (!value) continue;
      const hit = Object.hasOwn(map, value) ? value : Object.keys(map).find((k) => k.toLowerCase() === value.toLowerCase());
      const mapped = hit === undefined ? value : map[hit];
      if (mapped !== null && mapped !== undefined) wanted.push(mapped);
    }
  }
  const out: string[] = [];
  for (const key of new Set(wanted)) {
    const rule = env.roles.get(key);
    if (!rule) {
      const fix = column ? 'In the roles mapping, map the value to one of these, or choose to ignore it.' : 'Use only roles that exist in this organisation.';
      problems.push({ column, message: `Role '${key}' does not exist. Roles in this organisation: ${listOf([...env.roles.keys()].sort())}. ${fix}` });
    }
    else if (rule.requireTwoStep) {
      problems.push({ column, message: `Role '${key}' requires two-step sign-in, so it cannot be given here. Give it after the person has signed in and set up two-step verification.` });
    } else if (!rule.grantable) problems.push({ column, message: `You cannot give the role '${key}' because it grants more permissions than you hold.` });
    else out.push(key);
  }
  return out;
}

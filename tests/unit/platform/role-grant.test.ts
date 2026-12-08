import { describe, expect, it } from 'vitest';
import { mayGrant } from '../../../packages/platform/src/shared/permissions/permissions.js';
import type { Actor } from '../../../packages/platform/src/shared/actor.js';

const actor = (permissions: string[]): Actor => ({ id: 'someone', roles: [], permissions });
const MANAGER = actor(['members:manage', 'roles:grant', 'people:read']);

describe('mayGrant with roles:grant', () => {
  it('lets a holder of roles:grant give a role they do not hold, such as Viewer', () => {
    expect(mayGrant(MANAGER, ['record:donor:read', 'record:donation:read', 'people:read'])).toBe(true);
  });

  it('lets a holder of roles:grant give another role that itself grants roles:grant', () => {
    expect(mayGrant(MANAGER, ['record:member:read', 'members:manage', 'roles:grant'])).toBe(true);
  });

  it('lets a holder of roles:grant give a role with empty permissions', () => {
    expect(mayGrant(MANAGER, [])).toBe(true);
  });

  it('refuses the administrator role, whose wildcard covers admin:roles', () => {
    expect(mayGrant(MANAGER, ['*'])).toBe(false);
  });

  it('refuses a role that covers admin:roles by an admin wildcard or an explicit grant', () => {
    expect(mayGrant(MANAGER, ['admin:*'])).toBe(false);
    expect(mayGrant(MANAGER, ['record:donor:read', 'admin:roles'])).toBe(false);
  });

  it('allows a role whose admin permissions are all other areas, since none of them covers admin:roles', () => {
    expect(mayGrant(MANAGER, ['admin:api-keys', 'admin:audit'])).toBe(true);
  });

  it('does not extend to people without roles:grant', () => {
    const noGrant = actor(['members:manage', 'people:read']);
    expect(mayGrant(noGrant, ['record:donor:read'])).toBe(false);
    expect(mayGrant(noGrant, ['people:read'])).toBe(true);
  });

  it('keeps the existing rules: admin:roles gives any role, and holding every permission gives it', () => {
    expect(mayGrant(actor(['admin:roles']), ['*'])).toBe(true);
    expect(mayGrant(actor(['record:donor:read']), ['record:donor:read'])).toBe(true);
    expect(mayGrant(actor(['record:donor:read']), ['record:donor:read', 'record:donation:read'])).toBe(false);
  });
});

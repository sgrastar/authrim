import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  getAccessTokenRBACClaims,
  getIDTokenRBACClaims,
} from '../../../packages/ar-lib-core/src/utils/rbac-claims';
import { casesOf, matrixSpec } from './cases';
import { expectA, PERMISSION_STRINGS, ROLE_NAME } from './oracles';
import { DOCUMENT, NOW, OTHER_GROUP, request, SCOPE_GROUP, TENANT, USER, World } from './world';

const CLAIMS = 'roles,groups,permissions,scoped_roles';

const SCOPES: Record<string, [string, string]> = {
  global: ['global', ''],
  tenant: ['tenant', TENANT],
  group_match: ['group', `group:${SCOPE_GROUP}`],
  group_other: ['group', `group:${OTHER_GROUP}`],
  resource_match: ['resource', `resource:documents:${DOCUMENT}`],
  resource_other: ['resource', 'resource:documents:doc-9'],
};

const PAST = NOW - 10;

/** A permission list covers `documents:read` (the tenant-wide request) under the grammar. */
function claimCoversRead(permissions: string[] | undefined): boolean {
  return (permissions ?? []).some((p) => ['documents:read', 'documents:*', '*:*', '*'].includes(p));
}

describe('end-user authorization matrix A: RBAC grants, Check API and token claims', () => {
  let world: World;
  beforeAll(() => {
    world = new World();
  });
  afterAll(() => world.close());
  beforeEach(() => world.begin());
  afterEach(() => world.end());

  const cases = casesOf(matrixSpec('A'));

  it.each(cases.map((c) => [`${c.id} ${Object.values(c.row).join(' / ')}`, c] as const))(
    '%s',
    async (_title, { row }) => {
      const source = String(row.source);
      const state = String(row.state);
      const [scopeType, scopeTarget] = SCOPES[String(row.scope)];
      const assignmentExpiry = state === 'assignment_expired' ? PAST : null;
      const times =
        state === 'membership_expired'
          ? { expiresAt: PAST }
          : state === 'membership_pending'
            ? { startsAt: NOW + 100 }
            : {};

      world.addRoleForPerm(String(row.perm));
      if (source === 'direct' || source === 'direct+group') {
        world.assignDirect(scopeType, scopeTarget, assignmentExpiry);
      }
      if (source !== 'none' && source !== 'direct') {
        await world.group('g-parent', 'parent');
        await world.group('g-child', 'child', 'g-parent');
        await world.join(source === 'ancestor' ? 'g-child' : 'g-parent', times);
        await world.assignToGroup('g-parent', scopeType, scopeTarget, assignmentExpiry);
        if (state === 'group_suspended') await world.suspend('g-parent');
      }

      const expected = expectA(row);
      const permission = row.level === 'id' ? `documents:${DOCUMENT}:read` : 'documents:read';
      const service = world.checkService({});

      // Check API with the group and resource the request is about.
      const checked = await service.check(
        request(permission, { resource_context: { group_id: SCOPE_GROUP } })
      );
      expect(checked.allowed, 'Check API decision').toBe(expected.allowed);
      expect(checked.resolved_via, 'Check API resolved_via').toEqual(
        expected.via ? [expected.via] : []
      );

      // The same subject asked tenant-wide (no group, no resource id).
      const tenantWide = await service.check(request('documents:read'));
      expect(tenantWide.allowed, 'tenant-wide Check API decision').toBe(expected.tenantWideAllowed);

      // Tokens: the same grants as claims.
      for (const [kind, claims] of [
        [
          'id_token',
          await getIDTokenRBACClaims(world.dbs, USER, { claimsConfig: CLAIMS, tenantId: TENANT }),
        ],
        [
          'access_token',
          await getAccessTokenRBACClaims(world.dbs, USER, {
            claimsConfig: CLAIMS,
            tenantId: TENANT,
          }),
        ],
      ] as const) {
        const roles = claims.authrim_roles ?? [];
        const permissions = claims.authrim_permissions ?? [];
        const scoped = claims.authrim_scoped_roles ?? [];
        const groupKeys = (claims.authrim_groups ?? []).map((group) => group.key);

        expect(roles.includes(ROLE_NAME), `${kind} authrim_roles`).toBe(
          expected.flat && expected.active
        );
        expect(
          permissions.includes(PERMISSION_STRINGS[String(row.perm)]),
          `${kind} permissions`
        ).toBe(expected.flat && expected.active);
        // The scoped claim carries the scope and its target exactly, and nothing for a lost grant.
        expect(
          scoped.filter((role) => role.name === ROLE_NAME),
          `${kind} authrim_scoped_roles`
        ).toEqual(
          expected.active
            ? [{ name: ROLE_NAME, scope: scopeType, ...(scopeTarget ? { scopeTarget } : {}) }]
            : []
        );
        if (expected.carrierGroupListed !== null) {
          expect(groupKeys.includes('parent'), `${kind} authrim_groups carrier`).toBe(
            expected.carrierGroupListed
          );
        } else {
          expect(groupKeys, `${kind} authrim_groups of a subject without memberships`).toEqual([]);
        }
        if (expected.memberGroupListed !== null) {
          expect(groupKeys.includes('child'), `${kind} authrim_groups member group`).toBe(
            expected.memberGroupListed
          );
        }
        // The two surfaces agree: the flat permission claim grants documents:read exactly when the
        // tenant-wide Check does.
        expect(claimCoversRead(claims.authrim_permissions), `${kind} claim vs Check`).toBe(
          tenantWide.allowed
        );
      }
    }
  );
});

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  getAccessTokenRBACClaims,
  getIDTokenRBACClaims,
} from '../../../packages/ar-lib-core/src/utils/rbac-claims';
import { DOCUMENT, NOW, OTHER_GROUP, request, SCOPE_GROUP, TENANT, USER, World } from './world';

/**
 * Boundaries the matrices do not vary, found by mutating the production code: a revoked
 * membership, a foreign tenant scope, a wildcard role below its grant tier, the preference for a
 * direct grant, ID-level grants that are inactive or expired, rules handed to a tenant with
 * ABAC off, memberships that cannot be read, and expired relationship tuples.
 */
const PAST = NOW - 10;
const CLAIMS = 'roles,groups,permissions,scoped_roles';

describe('end-user authorization matrix: boundaries outside the matrices', () => {
  let world: World;
  beforeAll(() => {
    world = new World();
  });
  afterAll(() => world.close());
  beforeEach(() => world.begin());
  afterEach(() => world.end());

  const claims = async () => ({
    id: await getIDTokenRBACClaims(world.dbs, USER, { claimsConfig: CLAIMS, tenantId: TENANT }),
    access: await getAccessTokenRBACClaims(world.dbs, USER, {
      claimsConfig: CLAIMS,
      tenantId: TENANT,
    }),
  });

  it('a revoked membership grants nothing and is not listed', async () => {
    world.addRole('documents:read');
    await world.group('g-parent', 'parent');
    await world.join('g-parent');
    await world.assignToGroup('g-parent', 'global', '');
    const service = world.checkService({});
    expect((await service.check(request('documents:read'))).resolved_via).toEqual(['group_role']);

    world.account.db.exec("UPDATE group_memberships SET lifecycle_state = 'revoked'");
    expect((await service.check(request('documents:read'))).allowed).toBe(false);
    for (const set of Object.values(await claims())) {
      expect(set.authrim_roles ?? []).toEqual([]);
      expect(set.authrim_groups ?? []).toEqual([]);
    }
  });

  it('a tenant scoped role aimed at another tenant holds nowhere and is in no claim', async () => {
    world.addRole('documents:read');
    world.assignDirect('tenant', 'another-tenant');
    expect((await world.checkService({}).check(request('documents:read'))).allowed).toBe(false);
    for (const set of Object.values(await claims())) {
      expect(set.authrim_roles ?? []).toEqual([]);
      expect(set.authrim_scoped_roles ?? []).toEqual([]);
    }
  });

  it.each([
    ['documents:*', 1, false],
    ['documents:*', 2, true],
    ['*:*', 2, false],
    ['*:*', 3, true],
  ] as const)('a role holding %s at grant tier %i %s', async (permission, tier, effective) => {
    world.addRole(permission, tier);
    world.assignDirect('global', '');
    const set = (await claims()).id;
    expect((await world.checkService({}).check(request('documents:read'))).allowed).toBe(effective);
    expect(set.authrim_roles ?? []).toEqual(effective ? ['Main'] : []);
    expect(set.authrim_permissions ?? []).toEqual(effective ? [permission] : []);
    expect(set.authrim_scoped_roles?.length ?? 0).toBe(effective ? 1 : 0);
  });

  it('reports a direct grant as the role even when a group role sorts first', async () => {
    world.addRole('documents:*', 3, 'role-a', 'Alpha');
    world.addRole('documents:*', 3, 'role-z', 'Zeta');
    await world.group('g-parent', 'parent');
    await world.join('g-parent');
    await world.assignToGroup('g-parent', 'global', '', null, 'role-a');
    world.assignDirect('global', '', null, 'role-z');
    const result = await world.checkService({}).check(request('documents:read'));
    expect(result.allowed).toBe(true);
    expect(result.resolved_via).toEqual(['role']);
  });

  it.each([
    ['active', {}, true],
    ['inactive', { active: false }, false],
    ['expired', { expiresAt: PAST }, false],
    ['expiring later', { expiresAt: NOW + 100 }, true],
  ] as const)('an ID-level grant that is %s', async (_name, options, allowed) => {
    world.idGrant('read', options);
    const result = await world.checkService({}).check(request(`documents:${DOCUMENT}:read`));
    expect(result.allowed).toBe(allowed);
    expect(result.resolved_via).toEqual(allowed ? ['id_level'] : []);
  });

  it.each([
    ['on', true],
    ['off', false],
  ] as const)(
    'with a resource context, rules grant only while ABAC is %s',
    async (flag, allowed) => {
      await world.group('g-rule', 'rule');
      await world.join('g-rule');
      world.rule(
        'rule-allow',
        'allow',
        100,
        ['read'],
        [{ type: 'in_group', params: { group_id: 'g-rule' } }]
      );
      const policy = await world.policy({ abac: flag === 'on', rebac: false });
      const result = await world
        .checkService({ policy })
        .check(request('documents:read', { resource_context: { group_id: SCOPE_GROUP } }));
      expect(result.allowed).toBe(allowed);
    }
  );

  it.each([
    ['deny', 200, 100, false],
    ['allow', 100, 300, true],
  ] as const)(
    'with matching rules, the higher priority decides (%s first)',
    async (_first, denyPriority, allowPriority, allowed) => {
      await world.group('g-rule', 'rule');
      await world.join('g-rule');
      const condition = { type: 'in_group', params: { group_id: 'g-rule' } };
      world.rule('rule-deny', 'deny', denyPriority, ['read'], [condition]);
      world.rule('rule-allow', 'allow', allowPriority, ['read'], [condition]);
      const policy = await world.policy({ abac: true, rebac: false });
      expect((await world.checkService({ policy }).check(request('documents:read'))).allowed).toBe(
        allowed
      );
    }
  );

  describe('rules that read groups fail closed when memberships are unknown', () => {
    const notInGroup = { type: 'not_in_any_group', params: { group_ids: ['g-rule'] } };

    it('control: a subject outside the group is allowed by a not-in-group rule', async () => {
      await world.group('g-rule', 'rule');
      world.rule('rule-allow', 'allow', 100, ['read'], [notInGroup]);
      const policy = await world.policy({ abac: true, rebac: false });
      expect((await world.checkService({ policy }).check(request('documents:read'))).allowed).toBe(
        true
      );
    });

    it('memberships that cannot be read are not "no groups"', async () => {
      await world.group('g-rule', 'rule');
      world.rule('rule-allow', 'allow', 100, ['read'], [notInGroup]);
      const policy = await world.policy({ abac: true, rebac: false });
      world.failMembershipReads();
      expect((await world.checkService({ policy }).check(request('documents:read'))).allowed).toBe(
        false
      );
    });

    it('a dynamic membership gone stale makes its group unknown, not absent', async () => {
      await world.group('g-rule', 'rule');
      world.account.db
        .prepare(
          `INSERT INTO group_memberships (id, tenant_id, group_id, subject_id, assignment_source,
             source_ref, stale_after, created_at, updated_at)
           VALUES ('dyn-1', ?, 'g-rule', ?, 'dynamic', '0000000000000001:1', ?, 1, 1)`
        )
        .run(TENANT, USER, PAST);
      world.rule('rule-allow', 'allow', 100, ['read'], [notInGroup]);
      const policy = await world.policy({ abac: true, rebac: false });
      expect((await world.checkService({ policy }).check(request('documents:read'))).allowed).toBe(
        false
      );
    });
  });

  it.each([
    ['unexpired', NOW + 100, true],
    ['expired', PAST, false],
  ] as const)('a %s relationship tuple', async (_name, expiresAt, allowed) => {
    world.tuple('t-direct', ['subject', USER], 'viewer', ['document', DOCUMENT], expiresAt);
    const policy = await world.policy({ abac: false, rebac: true });
    const result = await world.checkService({ policy }).check(
      request(`documents:${DOCUMENT}:read`, {
        rebac: { relation: 'viewer', object: `document:${DOCUMENT}` },
      })
    );
    expect(result.allowed).toBe(allowed);
  });

  describe('relationship tuples that have expired', () => {
    const asked = () =>
      request(`documents:${DOCUMENT}:read`, {
        rebac: { relation: 'viewer', object: `document:${DOCUMENT}` },
      });
    const check = async () =>
      (
        await world
          .checkService({ policy: await world.policy({ abac: false, rebac: true }) })
          .check(asked())
      ).allowed;

    it.each([
      ['unexpired', NOW + 100, true],
      ['expired', PAST, false],
    ] as const)(
      'a group userset tuple that is %s, for an active member',
      async (_n, at, allowed) => {
        await world.group('g-set', 'set');
        await world.join('g-set');
        world.tuple('t-set', ['group', 'g-set', 'member'], 'viewer', ['document', DOCUMENT], at);
        expect(await check()).toBe(allowed);
      }
    );

    it.each([
      ['edge', NOW + 100, null, true],
      ['edge', PAST, null, false],
      ['folder grant', null, NOW + 100, true],
      ['folder grant', null, PAST, false],
    ] as const)(
      'a parent chain whose %s expires at %s / %s',
      async (_n, edgeExpiry, grantExpiry, allowed) => {
        world.relationDefinition('def-doc-viewer', 'document', 'viewer', {
          type: 'union',
          children: [
            { type: 'direct', relation: 'viewer' },
            {
              type: 'tuple_to_userset',
              tupleset: { relation: 'parent' },
              computed_userset: { relation: 'viewer' },
            },
          ],
        });
        world.tuple('t-edge', ['document', DOCUMENT], 'parent', ['folder', 'folder-1'], edgeExpiry);
        world.tuple('t-folder', ['subject', USER], 'viewer', ['folder', 'folder-1'], grantExpiry);
        expect(await check()).toBe(allowed);
      }
    );
  });

  it('a group scoped role is bound to the group the request names', async () => {
    world.addRole('documents:read');
    world.assignDirect('group', `group:${OTHER_GROUP}`);
    const service = world.checkService({});
    const forScope = request('documents:read', { resource_context: { group_id: SCOPE_GROUP } });
    const forOther = request('documents:read', { resource_context: { group_id: OTHER_GROUP } });
    expect((await service.check(forScope)).allowed).toBe(false);
    expect((await service.check(forOther)).allowed).toBe(true);
  });
});

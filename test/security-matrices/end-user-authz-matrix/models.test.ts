import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Row } from '../fixtures/covering-array';
import type { ResourceContextResolver } from '../../../packages/ar-lib-core/src/types/check-api';
import { casesOf, matrixSpec, type MatrixId } from './cases';
import { expectB, expectC, expectD, type Decision } from './oracles';
import { DOCUMENT, NOW, request, World } from './world';

const PAST = NOW - 10;
const RULE_GROUP = 'g-rule';
const SET_GROUP = 'g-set';

/** The self contract names the relationship to check; nothing the caller writes does. */
const rebacResolver: ResourceContextResolver = {
  resolve: async () => ({
    rebac: { relation: 'viewer', object_type: 'document', object_id: DOCUMENT },
  }),
};

function title(id: string, row: Row): string {
  return `${id} ${Object.values(row).join(' / ')}`;
}

async function decide(
  world: World,
  options: {
    permission: string;
    abac: boolean;
    rebac: boolean;
    contract: 'server' | 'self';
    withRebacParams: boolean;
  }
): Promise<{ allowed: boolean; via: string[] }> {
  const policy = await world.policy({ abac: options.abac, rebac: options.rebac });
  const service = world.checkService({
    policy,
    resolver: options.contract === 'self' ? rebacResolver : undefined,
  });
  const body =
    options.contract === 'server' && options.withRebacParams
      ? request(options.permission, {
          rebac: { relation: 'viewer', object: `document:${DOCUMENT}` },
        })
      : request(options.permission);
  const result = await service.check(body, { contract: options.contract });
  return { allowed: result.allowed, via: result.resolved_via };
}

function expectDecision(actual: { allowed: boolean; via: string[] }, expected: Decision) {
  expect(actual.allowed, 'decision').toBe(expected.allowed);
  expect(actual.via, 'resolved_via').toEqual(expected.via ? [expected.via] : []);
}

function suite(matrix: MatrixId, name: string, run: (world: World, row: Row) => Promise<void>) {
  describe(`end-user authorization matrix ${matrix}: ${name}`, () => {
    let world: World;
    beforeAll(() => {
      world = new World();
    });
    afterAll(() => world.close());
    beforeEach(() => world.begin());
    afterEach(() => world.end());

    it.each(casesOf(matrixSpec(matrix)).map((c) => [title(c.id, c.row), c] as const))(
      '%s',
      async (_title, { row }) => run(world, row)
    );
  });
}

async function grantRole(world: World, permission: string, expired: boolean) {
  world.addRole(permission);
  world.assignDirect('global', '', expired ? PAST : null);
}

async function joinGroup(world: World, groupId: string, state: 'member' | 'expired' | 'none') {
  if (state === 'none') return;
  await world.join(groupId, state === 'expired' ? { expiresAt: PAST } : {});
}

// ---------------------------------------------------------------------------------------------
// B: ABAC rules x RBAC
// ---------------------------------------------------------------------------------------------

suite('B', 'ABAC rules x RBAC', async (world, row) => {
  if (row.rbac === 'grant') await grantRole(world, 'documents:read', false);
  await world.group(RULE_GROUP, 'rule');
  await joinGroup(
    world,
    RULE_GROUP,
    row.membership === 'member' ? 'member' : row.membership === 'expired' ? 'expired' : 'none'
  );

  const condition =
    row.condition === 'in_group'
      ? { type: 'in_group', params: { group_id: RULE_GROUP } }
      : { type: 'not_in_any_group', params: { group_ids: [RULE_GROUP] } };
  const actions = row.target === 'matching' ? ['read'] : ['write'];
  const rules = String(row.rules);
  if (rules === 'allow' || rules === 'allow+deny')
    world.rule('rule-allow', 'allow', 100, actions, [condition]);
  if (rules === 'deny' || rules === 'allow+deny')
    world.rule('rule-deny', 'deny', 200, actions, [condition]);

  const actual = await decide(world, {
    permission: 'documents:read',
    abac: row.abac === 'on',
    rebac: false,
    contract: row.contract as 'server' | 'self',
    withRebacParams: false,
  });
  expectDecision(actual, expectB(row));
});

// ---------------------------------------------------------------------------------------------
// C: ReBAC alone
// ---------------------------------------------------------------------------------------------

async function seedRebac(
  world: World,
  tuple: string,
  membership: 'member' | 'expired' | 'none'
): Promise<void> {
  if (tuple === 'direct') {
    world.tuple('t-direct', ['subject', 'user-eua'], 'viewer', ['document', DOCUMENT]);
  } else if (tuple === 'userset' || tuple === 'userset_member' || tuple === 'userset_nonmember') {
    await world.group(SET_GROUP, 'set');
    world.tuple('t-set', ['group', SET_GROUP, 'member'], 'viewer', ['document', DOCUMENT]);
    await joinGroup(world, SET_GROUP, membership);
  } else if (tuple === 'userset_ancestor') {
    await world.group('g-set-parent', 'set-parent');
    await world.group(SET_GROUP, 'set', 'g-set-parent');
    world.tuple('t-set', ['group', 'g-set-parent', 'member'], 'viewer', ['document', DOCUMENT]);
    await joinGroup(world, SET_GROUP, membership);
  } else if (tuple === 'parent_chain') {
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
    world.tuple('t-edge', ['document', DOCUMENT], 'parent', ['folder', 'folder-1']);
    world.tuple('t-folder', ['subject', 'user-eua'], 'viewer', ['folder', 'folder-1']);
  }
}

suite('C', 'ReBAC tuples x membership x definition', async (world, row) => {
  await seedRebac(
    world,
    String(row.tuple),
    row.membership === 'active' ? 'member' : row.membership === 'expired' ? 'expired' : 'none'
  );
  const actual = await decide(world, {
    permission: `documents:${DOCUMENT}:read`,
    abac: false,
    rebac: row.flag === 'on',
    contract: row.contract as 'server' | 'self',
    withRebacParams: true,
  });
  expectDecision(actual, expectC(row));
});

// ---------------------------------------------------------------------------------------------
// D: the order of evaluation across models
// ---------------------------------------------------------------------------------------------

suite('D', 'RBAC x ReBAC x ABAC x ID-level', async (world, row) => {
  if (row.idgrant === 'allow') world.idGrant('read');
  if (row.rbac !== 'none') await grantRole(world, 'documents:*', row.rbac === 'expired');
  await seedRebac(world, String(row.tuple), row.tuple === 'userset_member' ? 'member' : 'none');
  const rules = String(row.rules);
  if (rules !== 'none') {
    // The subject is in the rule's group, so every rule that exists matches.
    await world.group(RULE_GROUP, 'rule');
    await joinGroup(world, RULE_GROUP, 'member');
    const condition = { type: 'in_group', params: { group_id: RULE_GROUP } };
    if (rules === 'allow' || rules === 'allow+deny')
      world.rule('rule-allow', 'allow', 100, ['read'], [condition]);
    if (rules === 'deny' || rules === 'allow+deny')
      world.rule('rule-deny', 'deny', 200, ['read'], [condition]);
  }

  const actual = await decide(world, {
    permission: `documents:${DOCUMENT}:read`,
    abac: row.abacFlag === 'on',
    rebac: row.rebacFlag === 'on',
    contract: row.contract as 'server' | 'self',
    withRebacParams: true,
  });
  expectDecision(actual, expectD(row));
});

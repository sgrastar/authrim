import { describe, expect, it } from 'vitest';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import {
  CORE_RUNTIME_PERMISSION_MANIFEST,
  LOOKUP_RUNTIME_PERMISSION_MANIFEST,
  PII_RUNTIME_PERMISSION_MANIFEST,
  tenantRuntimeRolePrivileges,
  type RuntimeRolePrivilege,
} from '@authrim/ar-lib-core/db/runtime-role-permissions';
import {
  AWS_CORE_PUBLICATION_GRANTS_INVALID,
  AWS_END_USER_GRANTS_INVALID,
  AWS_IDENTITY_MAPPING_READER_GRANTS_INVALID,
  AWS_IDENTITY_MAPPING_REVIEW_WRITER_GRANTS_INVALID,
  AWS_LOOKUP_PUBLICATION_GRANTS_INVALID,
  AWS_PII_END_USER_GRANTS_INVALID,
  AWS_SETTINGS_READER_GRANTS_INVALID,
  assertAwsFreshEndUserGrantsReady,
} from './end-user-grants';
import {
  identityMappingReaderPrivileges,
  identityMappingReviewWriterPrivileges,
} from './identity-mapping-grant-columns';

interface Probe {
  sql: string;
  params: unknown[];
}

/** The probes of the grant query, one per result column, with their own parameters. */
function probesOf(sql: string, params: unknown[]): Probe[] {
  const body = sql.replace(/^SELECT /u, '');
  const parts = body.split(/ AS c\d+(?:, |$)/u).filter((part) => part.length > 0);
  let offset = 0;
  return parts.map((part) => {
    const count = (part.match(/\?/gu) ?? []).length;
    const probe = { sql: part, params: params.slice(offset, offset + count) };
    offset += count;
    return probe;
  });
}

/** True only for SELECT on a listed table: the answer of a role holding exactly SELECT grants. */
const exactGrants = (probe: Probe) =>
  probe.sql.startsWith('has_table_privilege(') && probe.params[1] === 'SELECT';

const CORE_END_USER = tenantRuntimeRolePrivileges(CORE_RUNTIME_PERMISSION_MANIFEST, 'end_user');
const CORE_PUBLICATION = tenantRuntimeRolePrivileges(
  CORE_RUNTIME_PERMISSION_MANIFEST,
  'end_user_publication'
);
const LOOKUP_PUBLICATION = tenantRuntimeRolePrivileges(
  LOOKUP_RUNTIME_PERMISSION_MANIFEST,
  'end_user_publication'
);
const PII_END_USER = tenantRuntimeRolePrivileges(PII_RUNTIME_PERMISSION_MANIFEST, 'end_user');
const MAPPING_READER = identityMappingReaderPrivileges();
const MAPPING_REVIEW_WRITER = identityMappingReviewWriterPrivileges();

/**
 * The answer of a role holding exactly `privileges`, as PostgreSQL's catalogue functions answer:
 * a table right only where granted on the whole table, a column right where granted on the table
 * or on that column, "any column" where granted on the table or on some column.
 */
const holding =
  (privileges: readonly RuntimeRolePrivilege[]) =>
  (probe: Probe): boolean => {
    const [relation, second, third] = probe.params as string[];
    const name = String(relation).replace(/^public\./u, '');
    const listed = (privilege: string, column?: string) =>
      privileges.some(
        (item) => item.table === name && item.privilege === privilege && item.column === column
      );
    if (probe.sql.startsWith('has_table_privilege(') && probe.params.length === 2)
      return listed(second);
    if (probe.sql.startsWith('has_any_column_privilege(') && probe.params.length === 2)
      return privileges.some((item) => item.table === name && item.privilege === second);
    if (probe.sql.startsWith('has_column_privilege(') && probe.params.length === 3)
      return listed(third) || listed(third, second);
    return false;
  };

function postgres(input: {
  version?: string | (() => never);
  answer?: (probe: Probe) => boolean;
  seen?: Probe[][];
}): DatabaseAdapter {
  const answer = input.answer ?? exactGrants;
  return {
    getType: () => 'postgres',
    queryOne: async (sql: string, params: unknown[] = []) => {
      if (sql.includes('server_version_num')) {
        if (typeof input.version === 'function') input.version();
        return { version: input.version ?? '170002' };
      }
      const probes = probesOf(sql, params);
      input.seen?.push(probes);
      return Object.fromEntries(probes.map((probe, index) => [`c${index}`, answer(probe)]));
    },
  } as unknown as DatabaseAdapter;
}

const piiHolding = () => postgres({ answer: holding(PII_END_USER) });
const ready = (
  coreEndUser: DatabaseAdapter,
  settingsReader = postgres({}),
  piiEndUser = piiHolding(),
  coreEndUserPublication = postgres({ answer: holding(CORE_PUBLICATION) }),
  lookupEndUserPublication = postgres({ answer: holding(LOOKUP_PUBLICATION) }),
  identityMappingReader = postgres({ answer: holding(MAPPING_READER) }),
  identityMappingReviewWriter = postgres({ answer: holding(MAPPING_REVIEW_WRITER) })
) =>
  assertAwsFreshEndUserGrantsReady({
    coreEndUser,
    settingsReader,
    piiEndUser,
    coreEndUserPublication,
    lookupEndUserPublication,
    identityMappingReader,
    identityMappingReviewWriter,
  });
/** The Core end-user role holding exactly its grants, plus whatever `extra` answers true. */
const coreEndUser = (input: { extra?: (probe: Probe) => boolean; seen?: Probe[][] } = {}) =>
  postgres({
    answer: (probe) => holding(CORE_END_USER)(probe) || (input.extra?.(probe) ?? false),
    ...(input.seen ? { seen: input.seen } : {}),
  });

describe('assertAwsFreshEndUserGrantsReady', () => {
  it('passes roles that hold exactly SELECT on their tables', async () => {
    await expect(ready(coreEndUser())).resolves.toBeUndefined();
  });

  it('refuses another engine and a server whose version cannot be read', async () => {
    const sqlite = { getType: () => 'sqlite' } as unknown as DatabaseAdapter;
    await expect(ready(sqlite)).rejects.toThrow(AWS_END_USER_GRANTS_INVALID);
    await expect(ready(coreEndUser(), sqlite)).rejects.toThrow(AWS_SETTINGS_READER_GRANTS_INVALID);
    await expect(ready(coreEndUser(), postgres({}), sqlite)).rejects.toThrow(
      AWS_PII_END_USER_GRANTS_INVALID
    );
    const failing = () => {
      throw new Error('down');
    };
    await expect(ready(postgres({ version: failing }))).rejects.toThrow(
      AWS_END_USER_GRANTS_INVALID
    );
    await expect(ready(postgres({ version: 'x' }))).rejects.toThrow(AWS_END_USER_GRANTS_INVALID);
  });

  it('asks for MAINTAIN from PostgreSQL 17 on only', async () => {
    const seen17: Probe[][] = [];
    await ready(coreEndUser({ seen: seen17 }));
    const seen16: Probe[][] = [];
    await ready(postgres({ version: '160004', seen: seen16, answer: holding(CORE_END_USER) }));
    const mentions = (probes: Probe[]) =>
      probes.some((probe) => probe.params.includes('MAINTAIN') || probe.sql.includes('MAINTAIN'));
    expect(mentions(seen17[0])).toBe(true);
    expect(seen17[0].find((probe) => probe.sql.includes('migration_metadata'))?.sql).toContain(
      "'MAINTAIN'"
    );
    expect(mentions(seen16[0])).toBe(false);
  });

  it.each([
    ['MAINTAIN on a listed table', (p: Probe) => p.params[1] === 'MAINTAIN'],
    ['SELECT held WITH GRANT OPTION', (p: Probe) => p.params[1] === 'SELECT WITH GRANT OPTION'],
    [
      'a column SELECT held WITH GRANT OPTION',
      (p: Probe) =>
        p.sql.startsWith('has_any_column_privilege(') && p.params[1] === 'SELECT WITH GRANT OPTION',
    ],
    ['any right on migration_metadata', (p: Probe) => p.sql.includes("'migration_metadata'")],
    ['a default privilege for future relations', (p: Probe) => p.sql.includes('pg_default_acl')],
    [
      'schema USAGE held WITH GRANT OPTION',
      (p: Probe) => p.params[1] === 'USAGE WITH GRANT OPTION',
    ],
    [
      'database CONNECT held WITH GRANT OPTION',
      (p: Probe) => p.params[0] === 'CONNECT WITH GRANT OPTION',
    ],
    [
      'a right on another relation of public (PUBLIC grants count)',
      (p: Probe) => p.sql.includes('c.relname NOT IN'),
    ],
  ])('refuses %s', async (_label, extra) => {
    const answer = (probe: Probe) => exactGrants(probe) || extra(probe);
    await expect(ready(coreEndUser({ extra }))).rejects.toThrow(AWS_END_USER_GRANTS_INVALID);
    await expect(ready(coreEndUser(), postgres({ answer }))).rejects.toThrow(
      AWS_SETTINGS_READER_GRANTS_INVALID
    );
    const piiAnswer = (probe: Probe) => holding(PII_END_USER)(probe) || extra(probe);
    await expect(
      ready(coreEndUser(), postgres({}), postgres({ answer: piiAnswer }))
    ).rejects.toThrow(AWS_PII_END_USER_GRANTS_INVALID);
  });

  it('checks effective rights of current_user, PUBLIC and memberships included', async () => {
    const seen: Probe[][] = [];
    await ready(coreEndUser({ seen }));
    const probes = seen[0];
    const other = probes.find((probe) => probe.sql.includes('c.relname NOT IN'));
    expect(other?.sql).toContain("has_table_privilege(current_user, c.oid, 'SELECT')");
    expect(other?.sql).not.toContain('role_table_grants');
    const defaults = probes.find((probe) => probe.sql.includes('pg_default_acl'));
    expect(defaults?.sql).toContain('a.grantee = 0');
    expect(defaults?.sql).toContain("pg_has_role(current_user, r.oid, 'MEMBER')");
  });
});

describe('the PII end-user role', () => {
  const READ = [
    'account_pii_records',
    'linked_identities',
    'pii_erasure_tombstones',
    'screen_responses',
    'subject_identifiers',
  ];
  const piiOnly = (piiEndUser: DatabaseAdapter) => ready(coreEndUser(), postgres({}), piiEndUser);
  const piiWith = (extra: (probe: Probe) => boolean) =>
    postgres({ answer: (probe) => holding(PII_END_USER)(probe) || extra(probe) });

  it('is asked about exactly its five tables, and no other', async () => {
    const seen: Probe[][] = [];
    await piiOnly(postgres({ seen, answer: holding(PII_END_USER) }));
    const probes = seen[0];
    const named = new Set(
      probes
        .filter(
          (probe) => probe.sql.startsWith('has_table_privilege(') && probe.params.length === 2
        )
        .map((probe) => String(probe.params[0]))
    );
    expect([...named].sort()).toEqual(READ.map((name) => `public.${name}`));
    // The "any other relation of public" probe excludes these and nothing else.
    const other = probes.find((probe) => probe.sql.includes('c.relname NOT IN'));
    expect([...(other?.params ?? [])].sort()).toEqual(READ);
  });

  it('passes a role holding exactly its reads and the Flow screen writes', async () => {
    await expect(piiOnly(piiHolding())).resolves.toBeUndefined();
  });

  it.each(READ)('refuses a role missing SELECT on %s', async (table) => {
    const answer = (probe: Probe) =>
      holding(PII_END_USER)(probe) &&
      !(probe.params[0] === `public.${table}` && probe.params[1] === 'SELECT');
    await expect(piiOnly(postgres({ answer }))).rejects.toThrow(AWS_PII_END_USER_GRANTS_INVALID);
  });

  it('refuses the SELECT-only role of an environment built before the Flow screen writes', async () => {
    const answer = (probe: Probe) =>
      probe.sql.startsWith('has_table_privilege(') && probe.params[1] === 'SELECT';
    await expect(piiOnly(postgres({ answer }))).rejects.toThrow(AWS_PII_END_USER_GRANTS_INVALID);
  });

  it('refuses a role that can read another table (another PII table among them)', async () => {
    await expect(
      piiOnly(piiWith((probe) => probe.sql.includes('c.relname NOT IN')))
    ).rejects.toThrow(AWS_PII_END_USER_GRANTS_INVALID);
  });

  it.each([
    ['a whole-table INSERT of the PII record', 'public.account_pii_records', 'INSERT'],
    ['an UPDATE of the PII record', 'public.account_pii_records', 'UPDATE'],
    ['a DELETE of the PII record', 'public.account_pii_records', 'DELETE'],
    ['a DELETE of a tombstone', 'public.pii_erasure_tombstones', 'DELETE'],
    ['an INSERT of an identifier', 'public.subject_identifiers', 'INSERT'],
    ['TRUNCATE of the answers', 'public.screen_responses', 'TRUNCATE'],
    ['REFERENCES on a listed table', 'public.linked_identities', 'REFERENCES'],
    ['TRIGGER on a listed table', 'public.account_pii_records', 'TRIGGER'],
  ])('refuses a role holding %s', async (_label, table, privilege) => {
    const extra = (probe: Probe) =>
      probe.params[0] === table && probe.params[1] === privilege && probe.params.length === 2;
    await expect(piiOnly(piiWith(extra))).rejects.toThrow(AWS_PII_END_USER_GRANTS_INVALID);
  });

  it('refuses a role that may insert or update a PII column it is not given', async () => {
    const otherColumn = (probe: Probe) =>
      probe.sql.startsWith('EXISTS(SELECT 1 FROM information_schema.columns') &&
      probe.params[0] === 'account_pii_records';
    await expect(piiOnly(piiWith(otherColumn))).rejects.toThrow(AWS_PII_END_USER_GRANTS_INVALID);
  });

  it('refuses a role on a sequence of public', async () => {
    await expect(
      piiOnly(piiWith((probe) => probe.sql.includes("c.relkind = 'S'")))
    ).rejects.toThrow(AWS_PII_END_USER_GRANTS_INVALID);
  });

  it('refuses a role that is absent: the catalogue cannot be read', async () => {
    const absent = {
      getType: () => 'postgres',
      queryOne: async (sql: string) => {
        if (sql.includes('server_version_num')) return { version: '170002' };
        throw new Error('password authentication failed');
      },
    } as unknown as DatabaseAdapter;
    await expect(piiOnly(absent)).rejects.toThrow(AWS_PII_END_USER_GRANTS_INVALID);
  });

  it('is checked after the other two, whose failure is named first', async () => {
    const answer = (probe: Probe) => exactGrants(probe) || probe.sql.includes('pg_default_acl');
    await expect(ready(coreEndUser(), postgres({ answer }), postgres({ answer }))).rejects.toThrow(
      AWS_SETTINGS_READER_GRANTS_INVALID
    );
  });
});

describe('the identity mapping roles', () => {
  const mappingRoles = (reader: DatabaseAdapter, writer?: DatabaseAdapter) =>
    ready(
      coreEndUser(),
      postgres({}),
      piiHolding(),
      postgres({ answer: holding(CORE_PUBLICATION) }),
      postgres({ answer: holding(LOOKUP_PUBLICATION) }),
      reader,
      writer
    );

  it('passes roles holding exactly their columns', async () => {
    await expect(
      mappingRoles(postgres({ answer: holding(MAPPING_READER) }))
    ).resolves.toBeUndefined();
  });

  it.each([
    [
      'SELECT of a whole mapping table',
      (p: Probe) => p.params[1] === 'SELECT' && p.params.length === 2,
    ],
    [
      'SELECT of a column it is not given',
      (p: Probe) =>
        p.sql.startsWith('EXISTS(SELECT 1 FROM information_schema.columns') &&
        p.params.at(-1) === 'SELECT',
    ],
    ['an INSERT', (p: Probe) => p.params.at(-1) === 'INSERT'],
    ['an UPDATE', (p: Probe) => p.params.at(-1) === 'UPDATE'],
    [
      'a column SELECT it could pass on',
      (p: Probe) => p.params.at(-1) === 'SELECT WITH GRANT OPTION',
    ],
  ])('refuses a mapping reader holding %s', async (_label, extra) => {
    const reader = postgres({ answer: (p) => holding(MAPPING_READER)(p) || extra(p) });
    await expect(mappingRoles(reader)).rejects.toThrow(AWS_IDENTITY_MAPPING_READER_GRANTS_INVALID);
  });

  it('refuses a mapping reader missing a column', async () => {
    const reader = postgres({
      answer: (p) =>
        holding(MAPPING_READER)(p) &&
        !(p.params[0] === 'public.mapped_identifiers' && p.params[1] === 'salt_name'),
    });
    await expect(mappingRoles(reader)).rejects.toThrow(AWS_IDENTITY_MAPPING_READER_GRANTS_INVALID);
  });

  it.each([
    ['a DELETE of a review', (p: Probe) => p.params[1] === 'DELETE'],
    ['a whole-table INSERT', (p: Probe) => p.params[1] === 'INSERT' && p.params.length === 2],
    [
      'an UPDATE of a column it is not given',
      (p: Probe) =>
        p.sql.startsWith('EXISTS(SELECT 1 FROM information_schema.columns') &&
        p.params.at(-1) === 'UPDATE',
    ],
    ['a right on another table', (p: Probe) => p.sql.includes('c.relname NOT IN')],
  ])('refuses a review writer holding %s', async (_label, extra) => {
    const writer = postgres({ answer: (p) => holding(MAPPING_REVIEW_WRITER)(p) || extra(p) });
    await expect(
      mappingRoles(postgres({ answer: holding(MAPPING_READER) }), writer)
    ).rejects.toThrow(AWS_IDENTITY_MAPPING_REVIEW_WRITER_GRANTS_INVALID);
  });

  it('refuses a review writer missing its INSERT of a column', async () => {
    const writer = postgres({
      answer: (p) =>
        holding(MAPPING_REVIEW_WRITER)(p) &&
        !(p.params[1] === 'tenant_id' && p.params[2] === 'INSERT'),
    });
    await expect(
      mappingRoles(postgres({ answer: holding(MAPPING_READER) }), writer)
    ).rejects.toThrow(AWS_IDENTITY_MAPPING_REVIEW_WRITER_GRANTS_INVALID);
  });
});

describe('the roles that write', () => {
  it('asks the Core end-user role for exactly its listed writes', async () => {
    const seen: Probe[][] = [];
    await ready(coreEndUser({ seen }));
    const held = seen[0]
      .filter((probe) => holding(CORE_END_USER)(probe))
      .filter((probe) => probe.params.at(-1) !== 'SELECT')
      .map((probe) => probe.params.join(' '))
      .sort();
    expect(held).toEqual(
      CORE_END_USER.filter((item) => item.privilege !== 'SELECT')
        .map((item) =>
          item.column
            ? `public.${item.table} ${item.column} ${item.privilege}`
            : `public.${item.table} ${item.privilege}`
        )
        .sort()
    );
    expect(held).toContain('public.core_coordination_state value_json INSERT');
    expect(held).not.toContain('public.core_coordination_state INSERT');
  });

  it('refuses the Core end-user role missing a listed write, or holding it as read-only', async () => {
    const missing = postgres({
      answer: (probe) =>
        holding(CORE_END_USER)(probe) &&
        !(probe.params[0] === 'public.passkeys' && probe.params[1] === 'INSERT'),
    });
    await expect(ready(missing)).rejects.toThrow(AWS_END_USER_GRANTS_INVALID);
    // The SELECT-only role of an environment built before the consumption existed.
    await expect(ready(postgres({}))).rejects.toThrow(AWS_END_USER_GRANTS_INVALID);
    // The role of an environment built before sign-in wrote (enrolment writes only).
    const enrolmentOnly = postgres({
      answer: (probe) =>
        holding(CORE_END_USER)(probe) &&
        !['public.flow_interactions', 'public.protocol_release_consents'].includes(
          String(probe.params[0])
        ),
    });
    await expect(ready(enrolmentOnly)).rejects.toThrow(AWS_END_USER_GRANTS_INVALID);
  });

  it.each([
    [
      'UPDATE of an unlisted column',
      (p: Probe) => p.sql.startsWith('EXISTS(SELECT 1 FROM information_schema.columns'),
    ],
    ['a whole-table UPDATE', (p: Probe) => p.params[1] === 'UPDATE' && p.params.length === 2],
    [
      'a listed INSERT held WITH GRANT OPTION',
      (p: Probe) => p.params[0] === 'public.passkeys' && p.params[1] === 'INSERT WITH GRANT OPTION',
    ],
    [
      'a listed column UPDATE held WITH GRANT OPTION',
      (p: Probe) => p.params[2] === 'UPDATE WITH GRANT OPTION',
    ],
    ['DELETE on a written table', (p: Probe) => p.params[1] === 'DELETE'],
    [
      'a whole-table INSERT of the coordination rows',
      (p: Probe) =>
        p.params[0] === 'public.core_coordination_state' &&
        p.params[1] === 'INSERT' &&
        p.params.length === 2,
    ],
    [
      'an INSERT of the expiry of a coordination row',
      (p: Probe) =>
        p.sql.startsWith('EXISTS(SELECT 1 FROM information_schema.columns') &&
        p.params[0] === 'core_coordination_state' &&
        p.params.at(-1) === 'INSERT',
    ],
  ])('refuses the Core end-user role holding %s', async (_label, extra) => {
    await expect(ready(coreEndUser({ extra }))).rejects.toThrow(AWS_END_USER_GRANTS_INVALID);
  });

  it('checks the two publication roles after the others, each against its own list', async () => {
    const seenCore: Probe[][] = [];
    const seenLookup: Probe[][] = [];
    await ready(
      coreEndUser(),
      postgres({}),
      piiHolding(),
      postgres({ answer: holding(CORE_PUBLICATION), seen: seenCore }),
      postgres({ answer: holding(LOOKUP_PUBLICATION), seen: seenLookup })
    );
    const read = (probes: Probe[]) =>
      probes
        .filter((probe) => probe.params[1] === 'SELECT' && probe.params.length === 2)
        .map((probe) => probe.params[0]);
    expect(read(seenCore[0])).toEqual([
      'public.core_event_outbox',
      'public.identity_accounts',
      'public.passkeys',
    ]);
    expect(read(seenLookup[0])).toEqual([
      'public.lookup_bucket_counters',
      'public.lookup_identifier_claims',
      'public.lookup_identifiers',
    ]);
    // The route row is moved on, never inserted or deleted, by the Core publication role.
    expect(
      seenCore[0].some(
        (probe) =>
          probe.params[0] === 'public.core_event_outbox' &&
          probe.params[1] === 'INSERT' &&
          holding(CORE_PUBLICATION)(probe)
      )
    ).toBe(false);
  });

  it('refuses a publication role holding more or less than its list', async () => {
    const extraDelete = (privileges: readonly RuntimeRolePrivilege[]) =>
      postgres({ answer: (probe) => holding(privileges)(probe) || probe.params[1] === 'DELETE' });
    await expect(
      ready(coreEndUser(), postgres({}), piiHolding(), extraDelete(CORE_PUBLICATION))
    ).rejects.toThrow(AWS_CORE_PUBLICATION_GRANTS_INVALID);
    await expect(
      ready(
        coreEndUser(),
        postgres({}),
        piiHolding(),
        postgres({ answer: holding(CORE_PUBLICATION) }),
        extraDelete(LOOKUP_PUBLICATION)
      )
    ).rejects.toThrow(AWS_LOOKUP_PUBLICATION_GRANTS_INVALID);
    // A SELECT-only Lookup role cannot publish.
    await expect(
      ready(
        coreEndUser(),
        postgres({}),
        piiHolding(),
        postgres({ answer: holding(CORE_PUBLICATION) }),
        postgres({})
      )
    ).rejects.toThrow(AWS_LOOKUP_PUBLICATION_GRANTS_INVALID);
    // An alias table read is not the Lookup publication role's.
    await expect(
      ready(
        coreEndUser(),
        postgres({}),
        piiHolding(),
        postgres({ answer: holding(CORE_PUBLICATION) }),
        postgres({
          answer: (probe) =>
            holding(LOOKUP_PUBLICATION)(probe) || probe.sql.includes('c.relname NOT IN'),
        })
      )
    ).rejects.toThrow(AWS_LOOKUP_PUBLICATION_GRANTS_INVALID);
  });
});

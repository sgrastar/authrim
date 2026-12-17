import { describe, expect, it } from 'vitest';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import {
  AWS_END_USER_GRANTS_INVALID,
  AWS_PII_END_USER_GRANTS_INVALID,
  AWS_SETTINGS_READER_GRANTS_INVALID,
  assertAwsFreshEndUserGrantsReady,
} from './end-user-grants';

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

/** True only for SELECT on a listed table: the answer of a role holding exactly its grants. */
const exactGrants = (probe: Probe) =>
  probe.sql.startsWith('has_table_privilege(') && probe.params[1] === 'SELECT';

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

const ready = (
  coreEndUser: DatabaseAdapter,
  settingsReader = postgres({}),
  piiEndUser = postgres({})
) => assertAwsFreshEndUserGrantsReady({ coreEndUser, settingsReader, piiEndUser });

describe('assertAwsFreshEndUserGrantsReady', () => {
  it('passes roles that hold exactly SELECT on their tables', async () => {
    await expect(ready(postgres({}))).resolves.toBeUndefined();
  });

  it('refuses another engine and a server whose version cannot be read', async () => {
    const sqlite = { getType: () => 'sqlite' } as unknown as DatabaseAdapter;
    await expect(ready(sqlite)).rejects.toThrow(AWS_END_USER_GRANTS_INVALID);
    await expect(ready(postgres({}), sqlite)).rejects.toThrow(AWS_SETTINGS_READER_GRANTS_INVALID);
    await expect(ready(postgres({}), postgres({}), sqlite)).rejects.toThrow(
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
    await ready(postgres({ seen: seen17 }));
    const seen16: Probe[][] = [];
    await ready(postgres({ version: '160004', seen: seen16 }));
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
    await expect(ready(postgres({ answer }))).rejects.toThrow(AWS_END_USER_GRANTS_INVALID);
    await expect(ready(postgres({}), postgres({ answer }))).rejects.toThrow(
      AWS_SETTINGS_READER_GRANTS_INVALID
    );
    await expect(ready(postgres({}), postgres({}), postgres({ answer }))).rejects.toThrow(
      AWS_PII_END_USER_GRANTS_INVALID
    );
  });

  it('checks effective rights of current_user, PUBLIC and memberships included', async () => {
    const seen: Probe[][] = [];
    await ready(postgres({ seen }));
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
  const THREE = ['account_pii_records', 'linked_identities', 'subject_identifiers'];
  const piiOnly = (piiEndUser: DatabaseAdapter) => ready(postgres({}), postgres({}), piiEndUser);

  it('is asked about exactly its three tables, and no other', async () => {
    const seen: Probe[][] = [];
    await piiOnly(postgres({ seen }));
    const probes = seen[0];
    const named = new Set(
      probes
        .filter(
          (probe) => probe.sql.startsWith('has_table_privilege(') && probe.params.length === 2
        )
        .map((probe) => String(probe.params[0]))
    );
    expect([...named].sort()).toEqual(THREE.map((name) => `public.${name}`));
    // The "any other relation of public" probe excludes these three and nothing else.
    const other = probes.find((probe) => probe.sql.includes('c.relname NOT IN'));
    expect([...(other?.params ?? [])].sort()).toEqual(THREE);
  });

  it('passes a role holding exactly SELECT on the three tables', async () => {
    await expect(piiOnly(postgres({}))).resolves.toBeUndefined();
  });

  it.each(THREE)('refuses a role missing SELECT on %s', async (table) => {
    const answer = (probe: Probe) =>
      exactGrants(probe) &&
      !(probe.params[0] === `public.${table}` && probe.params[1] === 'SELECT');
    await expect(piiOnly(postgres({ answer }))).rejects.toThrow(AWS_PII_END_USER_GRANTS_INVALID);
  });

  it('refuses a role that can read another table (another PII table among them)', async () => {
    const answer = (probe: Probe) => exactGrants(probe) || probe.sql.includes('c.relname NOT IN');
    await expect(piiOnly(postgres({ answer }))).rejects.toThrow(AWS_PII_END_USER_GRANTS_INVALID);
  });

  it.each(['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'])(
    'refuses a role holding %s on a listed table',
    async (privilege) => {
      const answer = (probe: Probe) =>
        exactGrants(probe) ||
        (probe.params[0] === 'public.account_pii_records' && probe.params[1] === privilege);
      await expect(piiOnly(postgres({ answer }))).rejects.toThrow(AWS_PII_END_USER_GRANTS_INVALID);
    }
  );

  it('refuses a role on a sequence of public', async () => {
    const answer = (probe: Probe) => exactGrants(probe) || probe.sql.includes("c.relkind = 'S'");
    await expect(piiOnly(postgres({ answer }))).rejects.toThrow(AWS_PII_END_USER_GRANTS_INVALID);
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
    await expect(ready(postgres({}), postgres({ answer }), postgres({ answer }))).rejects.toThrow(
      AWS_SETTINGS_READER_GRANTS_INVALID
    );
  });
});

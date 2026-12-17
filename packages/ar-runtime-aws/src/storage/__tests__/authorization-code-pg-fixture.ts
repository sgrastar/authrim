/** Two independent PostgreSQL connections on a throwaway schema holding the code tables. */
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { StoreCodeRequest } from '@authrim/ar-lib-core/durable-objects/AuthorizationCodeStore';
import type { PostgresQueryClient } from '../postgres-transient-state';

export type TestPgClient = {
  connect(): Promise<void>;
  query(sql: string, values?: unknown[]): Promise<{ rows: unknown[]; rowCount: number | null }>;
  end(): Promise<void>;
};

export const databaseUrl = process.env.AUTHRIM_AWS_TEST_DATABASE_URL;

export interface CodeTables {
  first: TestPgClient;
  second: TestPgClient;
  one: PostgresQueryClient;
  two: PostgresQueryClient;
  close(): Promise<void>;
}

export async function openCodeTables(): Promise<CodeTables> {
  if (!databaseUrl) throw new Error('AUTHRIM_AWS_TEST_DATABASE_URL is required');
  const moduleName = 'pg';
  const { Client } = (await import(moduleName)) as unknown as {
    Client: new (options: { connectionString: string }) => TestPgClient;
  };
  const first = new Client({ connectionString: databaseUrl });
  const second = new Client({ connectionString: databaseUrl });
  const schema = `aws_auth_code_test_${randomUUID().replaceAll('-', '')}`;
  await first.connect();
  await second.connect();
  await first.query(`CREATE SCHEMA "${schema}"`);
  await first.query(`SET search_path TO "${schema}"`);
  await second.query(`SET search_path TO "${schema}"`);
  await first.query(
    await readFile(new URL('../authorization-code-schema.sql', import.meta.url), 'utf8')
  );
  return {
    first,
    second,
    one: first as unknown as PostgresQueryClient,
    two: second as unknown as PostgresQueryClient,
    async close() {
      await first.query('SET search_path TO public');
      await first.query(`DROP SCHEMA "${schema}" CASCADE`);
      await second.end();
      await first.end();
    },
  };
}

export const VERIFIER = 'v'.repeat(43);
export const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');

export function newCode(): string {
  return createHash('sha256').update(randomUUID()).digest('base64url');
}

export function codeRequest(overrides: Partial<StoreCodeRequest> = {}): StoreCodeRequest {
  return {
    code: newCode(),
    tenantId: 'tenant-a',
    userId: 'user-a',
    clientId: 'rp-client',
    redirectUri: 'https://rp.example.test/callback',
    scope: 'openid profile',
    codeChallenge: CHALLENGE,
    codeChallengeMethod: 'S256',
    nonce: 'nonce-1',
    sid: 'sid-1',
    sessionId: 'g1:apac:0:session_x',
    authTime: 1_700_000_000,
    amr: ['passkey'],
    consentGeneration: 0,
    releaseApproval: ['email'],
    ttlSeconds: 60,
    maxCodesPerUser: 100,
    bound: { kind: 'bound', ms: 1_700_000_000_000 },
    ...overrides,
  };
}

export function consumeRequest(code: string, redemptionId: string = randomUUID()) {
  return {
    code,
    tenantId: 'tenant-a',
    clientId: 'rp-client',
    codeVerifier: VERIFIER,
    expectedAuthorizationServer: 'default' as const,
    expectedSubjectType: 'end_user' as const,
    expectedRedirectUri: 'https://rp.example.test/callback',
    enforceDpopBinding: true,
    redemptionId,
  };
}

/**
 * A connection whose matching statement fails as a dropped connection does (no SQLSTATE): either
 * after the statement ran (the acknowledgement is lost) or before it was sent. `before` runs first,
 * so another connection can act while this statement is "in flight".
 */
export function droppingConnection(
  db: PostgresQueryClient,
  options: {
    match: (sql: string) => boolean;
    executes: boolean;
    times?: number;
    before?: () => Promise<void>;
  }
): PostgresQueryClient {
  let remaining = options.times ?? 1;
  return {
    async query<Row extends Record<string, unknown>>(sql: string, values: unknown[]) {
      if (remaining > 0 && options.match(sql)) {
        remaining -= 1;
        await options.before?.();
        if (options.executes) await db.query(sql, values);
        throw new Error('Connection terminated unexpectedly');
      }
      return db.query<Row>(sql, values);
    },
  };
}

export function codeHash(code: string): string {
  return createHash('sha256').update(code).digest('hex');
}

// An end user, an app and their sign-in state for a new environment's tenant: the account, its
// registered passkey (a software authenticator), its Lookup rows and account state, an app
// registered as a public client with PKCE and an exact redirect URI, an app with a server (a
// confidential client allowed refresh tokens), and the state stores on a throwaway PostgreSQL
// schema that a test can stop. Used by the sign-in tests; not a test file itself.
import { createHash, randomUUID, webcrypto } from 'node:crypto';
import { Pool } from 'pg';
import {
  arrayBufferToBase64Url,
  base64UrlToArrayBuffer,
  createLookupBlindIndex,
  encodeCanonicalSensitiveValueRef,
  passkeyCredentialLookupSubject,
} from '@authrim/ar-lib-core';
import {
  commitTenantRuntimeBootstrapWrites,
  readTenantRuntimeBootstrapPhase,
  tenantRuntimeBootstrapPhaseWriteStatement,
} from '@authrim/ar-lib-core/services/tenant-runtime-bootstrap';
import { AWS_ACCOUNT_CORE_STORE, AWS_ACCOUNT_PII_STORE } from '../admin/admin-account-stores';
import { bootstrapFreshAwsRuntimeSchema } from '../import/aws-schema-bootstrap';
import { writeTenantLoginClient } from '../maintenance/tenant-bootstrap-writes';
import { AWS_RUNTIME_STAGE } from '../stage';
import { createAwsStateStores } from '../storage/create-state-stores';
import { PostgresAccountAuthStateStore } from '../storage/postgres-account-auth-state';
import type { PostgresQueryClient } from '../storage/postgres-transient-state';
import { FAMILY_ID, ISSUER, TENANT, type FreshTenantDatabases } from './fresh-tenant-fixture';

export const LOOKUP_KEY = { generation: 1, secret: 'synthetic-lookup-key-with-at-least-32-bytes' };
export const APP_ID = 'rp-app';
export const APP_REDIRECT = 'https://rp.example.test/callback';
export const USER_ID = 'user-1';
export const ACCOUNT_ID = `account:${USER_ID}`;
const SUBJECT_ID = 'subject-1';

export function base64url(value: Uint8Array): string {
  return arrayBufferToBase64Url(value);
}

function derSignature(raw: Uint8Array): Uint8Array {
  const integer = (part: Uint8Array) => {
    const bytes = Array.from(part);
    while (bytes.length > 1 && bytes[0] === 0) bytes.shift();
    if (bytes[0] & 0x80) bytes.unshift(0);
    return [2, bytes.length, ...bytes];
  };
  const content = [...integer(raw.slice(0, 32)), ...integer(raw.slice(32))];
  return new Uint8Array([0x30, content.length, ...content]);
}

/** A software passkey (ES256): its credential id, COSE public key and assertion signer. */
export async function softwarePasskey() {
  const keys = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ]);
  const jwk = await webcrypto.subtle.exportKey('jwk', keys.publicKey);
  if (!jwk.x || !jwk.y) throw new Error('passkey_coordinates_missing');
  const id = base64url(webcrypto.getRandomValues(new Uint8Array(32)));
  const x = base64UrlToArrayBuffer(jwk.x);
  const y = base64UrlToArrayBuffer(jwk.y);
  const publicKey = new Uint8Array([
    0xa5,
    1,
    2,
    3,
    0x26,
    0x20,
    1,
    0x21,
    0x58,
    32,
    ...x,
    0x22,
    0x58,
    32,
    ...y,
  ]);
  let counter = 0;
  async function sign(challenge: string, origin: string, rpId: string, userHandle: string) {
    const clientData = new TextEncoder().encode(
      JSON.stringify({ type: 'webauthn.get', challenge, origin, crossOrigin: false })
    );
    const rpHash = new Uint8Array(
      await webcrypto.subtle.digest('SHA-256', new TextEncoder().encode(rpId))
    );
    counter += 1;
    const authData = new Uint8Array([...rpHash, 5, 0, 0, 0, counter]);
    const clientHash = new Uint8Array(await webcrypto.subtle.digest('SHA-256', clientData));
    const raw = new Uint8Array(
      await webcrypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        keys.privateKey,
        new Uint8Array([...authData, ...clientHash])
      )
    );
    return {
      id,
      rawId: id,
      type: 'public-key' as const,
      response: {
        clientDataJSON: base64url(clientData),
        authenticatorData: base64url(authData),
        signature: base64url(derSignature(raw)),
        userHandle: base64url(new TextEncoder().encode(userHandle)),
      },
      clientExtensionResults: {},
    };
  }
  return { id, publicKey, sign };
}

export type SoftwarePasskey = Awaited<ReturnType<typeof softwarePasskey>>;

/** The state database: the AWS runtime schema on a throwaway PostgreSQL schema. */
export async function openStateSchema(databaseUrl: string) {
  const schema = `aws_oidc_sign_in_${randomUUID().replaceAll('-', '')}`;
  const owner = new Pool({ connectionString: databaseUrl, max: 1 });
  await owner.query(`CREATE SCHEMA "${schema}"`);
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 4,
    options: `-c search_path="${schema}"`,
  });
  // From the first query `outageFrom` matches until `restore`, every query fails as on a lost
  // connection (no SQL state): the database has stopped.
  let outageFrom: ((sql: string) => boolean) | null = null;
  let down = false;
  const db: PostgresQueryClient = {
    query<Row extends Record<string, unknown>>(sql: string, values: unknown[]) {
      if (!down && outageFrom?.(sql)) down = true;
      if (down) return Promise.reject(new Error('Connection terminated unexpectedly'));
      return pool.query<Row>(sql, values);
    },
  };
  await bootstrapFreshAwsRuntimeSchema(db);
  return {
    pool,
    db,
    stores: createAwsStateStores({ backend: 'postgresql', db }),
    /** The database stops at the first query `from` matches, and stays stopped until restored. */
    stopAt(from: (sql: string) => boolean) {
      outageFrom = from;
      down = false;
    },
    restore() {
      outageFrom = null;
      down = false;
    },
    async close() {
      await pool.end();
      await owner.query(`DROP SCHEMA "${schema}" CASCADE`);
      await owner.end();
    },
  };
}

/** Record the enabled phase for a deployment whose login UI is on the issuer host. */
export async function enableWithLoginOnIssuer(databases: FreshTenantDatabases) {
  const current = await readTenantRuntimeBootstrapPhase(databases.settingsReader, TENANT);
  const at = 1_900_000_000_000;
  await commitTenantRuntimeBootstrapWrites(databases.settingsReader, {
    writes: [
      tenantRuntimeBootstrapPhaseWriteStatement({
        tenantId: TENANT,
        phase: 'enabled',
        value: {
          formatVersion: 1,
          surfaceStage: AWS_RUNTIME_STAGE,
          preparedAt: at,
          enabledAt: at,
          deployment: { issuerOrigin: ISSUER, loginUiOrigin: ISSUER, tokenFamilyId: FAMILY_ID },
        },
        now: at,
        expectedVersion: current?.version ?? null,
      }),
    ],
  });
}

function insert(
  db: FreshTenantDatabases['coreDb'],
  table: string,
  row: Record<string, string | number | null>
) {
  const columns = Object.keys(row);
  db.prepare(
    `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`
  ).run(...Object.values(row));
}

/** The login UI's own client and its origin, written as the tenant bootstrap writes them. */
export async function seedLoginUiClient(databases: FreshTenantDatabases, loginUiOrigin: string) {
  await writeTenantLoginClient(
    {
      tenantId: TENANT,
      coreOwner: databases.coreEndUser,
      // Not used by this write.
      adminOwner: undefined as never,
      adminAuditLogEnv: undefined as never,
      now: () => Date.now(),
    },
    loginUiOrigin
  );
}

/** An app: a public client, PKCE S256, one exact redirect URI, consent asked, tokens for the issuer. */
export function seedApp(databases: FreshTenantDatabases) {
  insert(databases.coreDb, 'oauth_clients', {
    client_id: APP_ID,
    tenant_id: TENANT,
    client_name: 'Example App',
    redirect_uris: JSON.stringify([APP_REDIRECT]),
    grant_types: '["authorization_code"]',
    response_types: '["code"]',
    application_type: 'web',
    allowed_channels: '["browser"]',
    token_endpoint_auth_method: 'none',
    require_pkce: 1,
    // The access token's target: the issuer, which /userinfo accepts.
    default_resource: ISSUER,
    is_trusted: 0,
    enabled: 1,
    created_at: 1,
    updated_at: 1,
  });
}

export const SERVER_APP_ID = 'rp-server-app';
export const SERVER_APP_REDIRECT = 'https://server.example.test/callback';

/**
 * An app with a server: a confidential client that authenticates with HTTP Basic, PKCE S256, one
 * exact redirect URI, consent asked, refresh tokens allowed. Returns its secret (only its SHA-256
 * is stored, as registration stores it).
 */
export function seedServerApp(databases: FreshTenantDatabases): string {
  const secret = base64url(webcrypto.getRandomValues(new Uint8Array(32)));
  insert(databases.coreDb, 'oauth_clients', {
    client_id: SERVER_APP_ID,
    tenant_id: TENANT,
    client_name: 'Example Server App',
    client_secret_hash: createHash('sha256').update(secret).digest('hex'),
    redirect_uris: JSON.stringify([SERVER_APP_REDIRECT]),
    grant_types: '["authorization_code","refresh_token"]',
    scope: 'openid profile email offline_access',
    response_types: '["code"]',
    application_type: 'web',
    allowed_channels: '["browser"]',
    token_endpoint_auth_method: 'client_secret_basic',
    require_pkce: 1,
    default_resource: ISSUER,
    is_trusted: 0,
    enabled: 1,
    created_at: 1,
    updated_at: 1,
  });
  return secret;
}

/** The Lookup rows that name the account: its id, and its passkey for the relying party id. */
async function seedLookup(databases: FreshTenantDatabases, rpId: string, credentialId: string) {
  const route = {
    schemaVersion: 1,
    accountRouteGeneration: 1,
    residencyPolicyId: 'default',
    targets: [AWS_ACCOUNT_CORE_STORE, AWS_ACCOUNT_PII_STORE].map((store) => ({
      dataRole: store.dataRole,
      residencyPartition: store.residencyPartition,
      shardId: store.shardId,
      bindingRef: store.bindingRef,
      requiredBindingRouteGeneration: store.routeGeneration,
    })),
  };
  for (const [kind, identifier] of [
    ['account_id', ACCOUNT_ID],
    ['external_subject', passkeyCredentialLookupSubject({ rpId, credentialId })],
  ] as const) {
    const index = await createLookupBlindIndex(kind, identifier, LOOKUP_KEY);
    insert(databases.lookupDb, 'lookup_identifiers', {
      virtual_bucket: index.virtualBucket,
      index_kind: index.indexKind,
      normalization_version: index.normalizationVersion,
      hmac_key_generation: index.hmacKeyGeneration,
      identifier_blind_digest: index.digest,
      tenant_id: TENANT,
      account_id: ACCOUNT_ID,
      route_schema_version: route.schemaVersion,
      account_route_generation: route.accountRouteGeneration,
      required_binding_route_generation: 1,
      residency_policy_id: route.residencyPolicyId,
      route_projection_json: JSON.stringify(route),
      tenant_lifecycle_state: 'active',
      runtime_route_status: 'active',
      lifecycle_state: 'active',
      created_at: 1,
      updated_at: 1,
    });
  }
}

/**
 * An active account with a registered passkey for `rpId`: Core (subject, account, passkey,
 * contact point), PII, Lookup and the account's authentication state.
 */
export async function seedAccount(
  databases: FreshTenantDatabases,
  state: PostgresQueryClient,
  passkey: SoftwarePasskey,
  rpId: string
) {
  const at = Date.now();
  insert(databases.coreDb, 'identity_subjects', {
    id: SUBJECT_ID,
    tenant_id: TENANT,
    subject_type: 'person',
    lifecycle_state: 'active',
    display_label: 'User One',
    primary_account_id: ACCOUNT_ID,
    created_at: at,
    updated_at: at,
  });
  insert(databases.coreDb, 'identity_accounts', {
    id: ACCOUNT_ID,
    tenant_id: TENANT,
    account_type: 'user',
    lifecycle_state: 'active',
    user_id: USER_ID,
    primary_subject_id: SUBJECT_ID,
    metadata_json: '{"status":"active","lifecycle_version":1}',
    directory_publication_state: 'active',
    registration_state: 'registered',
    account_route_generation: 1,
    created_at: at,
    updated_at: at,
  });
  insert(databases.coreDb, 'passkeys', {
    id: 'passkey-1',
    tenant_id: TENANT,
    user_id: USER_ID,
    credential_id: passkey.id,
    public_key: base64url(passkey.publicKey),
    counter: 0,
    created_at: at,
    rp_id: rpId,
  });
  insert(databases.coreDb, 'contact_points', {
    id: 'contact-1',
    tenant_id: TENANT,
    subject_id: SUBJECT_ID,
    account_id: ACCOUNT_ID,
    contact_type: 'email',
    value_storage_ref: encodeCanonicalSensitiveValueRef({
      tenantId: TENANT,
      userId: USER_ID,
      field: 'email',
    }),
    is_primary: 1,
    verification_state: 'verified',
    lifecycle_state: 'active',
    created_at: at,
    updated_at: at,
  });
  insert(databases.piiDb, 'account_pii_records', {
    tenant_id: TENANT,
    account_id: ACCOUNT_ID,
    user_id: USER_ID,
    subject_id: SUBJECT_ID,
    lifecycle_state: 'active',
    email: 'user-1@example.test',
    created_at: at,
    updated_at: at,
  });
  await seedLookup(databases, rpId, passkey.id);
  await new PostgresAccountAuthStateStore(state).initializeAccountStateRpc(
    TENANT,
    USER_ID,
    ACCOUNT_ID,
    'active',
    at
  );
}

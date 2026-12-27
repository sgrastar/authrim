/**
 * GET / PUT /api/admin/identity-mapping/test-users
 *
 * The calling tenant's test users: made-up sets of Authrim attributes an administrator keeps to
 * explain the release of claims (`POST /api/admin/identity-mapping/explain`) without looking at a
 * real person. A test user is not an account: there is no user row, nothing else reads it, and the
 * explanation reads nothing keyed by its ID.
 *
 * An attribute is named by a key a mapping can read: a canonical field of the tenant's or the
 * platform's field catalog, or one of the tenant's custom fields. The values are what the
 * administrator typed (strings, numbers, booleans, lists of those, or one object of strings such
 * as an address), and are given back as they are: they are fixtures, not anyone's data. The audit
 * record of a save names how many test users and attributes there are, never a value.
 *
 * A PUT replaces the whole list in one batch, so the list is never half saved. Where changes commit
 * with their audit record (identity-mapping-audited-commit.ts), the record is in that batch. Two at
 * once do not add up: the batch moves the tenant's count of replacements from what it was when the
 * list was read, so only one of them is made and the other answers a conflict.
 */
import type { Context } from 'hono';
import {
  createLogger,
  ensureAdminDatabaseAdapter,
  getTenantIdFromContext,
  PLATFORM_MAPPING_TENANT_ID,
  type AdminAuthContext,
  type DatabaseAdapter,
  type Env,
  type PreparedStatement,
} from '@authrim/ar-lib-core';
import { ATTRIBUTE_KEY_PATTERN } from './identity-mapping-control-plane';
import { recordAdminOperationAudit, type AdminOperationAuditInput } from './admin-operation-audit';
import {
  mappingChangeCommit,
  type PreparedMappingChangeCommit,
} from './identity-mapping-audited-commit';

type TestUsersContext = Context<{ Bindings: Env; Variables: { adminAuth?: AdminAuthContext } }>;

const log = createLogger().module('IDENTITY_MAPPING_TEST_USERS');
const PARTITION = 'identity-mapping-test-users';

export const TEST_USER_LIMITS = {
  maxUsers: 10,
  maxAttributes: 50,
  maxLabelChars: 100,
  maxStringChars: 256,
  maxListItems: 20,
  maxObjectKeys: 10,
  maxAttributesBytes: 8192,
} as const;

const TEST_USER_ID_PATTERN = /^tu_[A-Za-z0-9_-]{1,61}$/;

/** Never an attribute: the subject of an explanation is the test user's ID. */
const RESERVED_ATTRIBUTE_KEYS = new Set(['sub']);

export type TestUserAttributeValue =
  | string
  | number
  | boolean
  | null
  | Array<string | number | boolean>
  | Record<string, string>;

export interface TestUser {
  userId: string;
  label: string;
  attributes: Record<string, TestUserAttributeValue>;
  createdAt: number;
  updatedAt: number;
}

interface TestUserRow {
  id: string;
  label: string;
  attributes_json: string;
  created_at: number;
  updated_at: number;
}

function toTestUser(row: TestUserRow): TestUser {
  let attributes: Record<string, TestUserAttributeValue> = {};
  try {
    const parsed = JSON.parse(row.attributes_json) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      attributes = parsed as Record<string, TestUserAttributeValue>;
    }
  } catch {
    // The column is checked to hold a JSON object; anything else reads as no attributes.
  }
  return {
    userId: row.id,
    label: row.label,
    attributes,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/** The row that counts the replacements of a tenant's list, and who made the last. */
const LIST_STATE_KEY = 'identity_mapping_test_users';

async function readListRevision(
  admin: DatabaseAdapter,
  tenantId: string
): Promise<{ revision: number; writer: string | null }> {
  const row = await admin.queryOne<{ revision: number | string; writer: string | null }>(
    `SELECT epoch_or_version AS revision, lease_owner AS writer FROM admin_coordination_state
      WHERE scope_id = ? AND namespace = 'mapping_activation_lease' AND state_key = ?`,
    [tenantId, LIST_STATE_KEY]
  );
  return { revision: Number(row?.revision ?? 0), writer: row?.writer ?? null };
}

/**
 * Moves the count on from `expected` (0: there is no row yet), or fails the batch it starts: a
 * count that is another becomes NULL, which the column refuses on every engine.
 */
function moveListRevision(
  tenantId: string,
  expected: number,
  writer: string,
  now: number
): PreparedStatement {
  return {
    sql: `INSERT INTO admin_coordination_state (
            scope_id, namespace, state_key, epoch_or_version, lease_owner, value_json, updated_at
          ) VALUES (?, 'mapping_activation_lease', ?, 1, ?, '{}', ?)
          ON CONFLICT (scope_id, namespace, state_key) DO UPDATE SET
            epoch_or_version = CASE WHEN admin_coordination_state.epoch_or_version = ?
              THEN admin_coordination_state.epoch_or_version + 1 ELSE NULL END,
            lease_owner = excluded.lease_owner,
            updated_at = excluded.updated_at`,
    params: [tenantId, LIST_STATE_KEY, writer, now, expected],
  };
}

/** The calling tenant's test users, in their saved order. */
export async function listTestUsers(admin: DatabaseAdapter, tenantId: string): Promise<TestUser[]> {
  const rows = await admin.query<TestUserRow>(
    `SELECT id, label, payload_json AS attributes_json, created_at, updated_at
       FROM identity_mapping_reviews
      WHERE tenant_id = ? AND item_kind = 'test_fixture'
      ORDER BY position ASC, id ASC`,
    [tenantId]
  );
  return rows.map(toTestUser);
}

/** One of the calling tenant's test users, or null. */
export async function findTestUser(
  admin: DatabaseAdapter,
  tenantId: string,
  userId: string
): Promise<TestUser | null> {
  const row = await admin.queryOne<TestUserRow>(
    `SELECT id, label, payload_json AS attributes_json, created_at, updated_at
       FROM identity_mapping_reviews
      WHERE tenant_id = ? AND item_kind = 'test_fixture' AND id = ?`,
    [tenantId, userId]
  );
  return row ? toTestUser(row) : null;
}

/**
 * The attribute keys a test user may hold: the canonical fields of the tenant's and the
 * platform's field catalogs (a set compiles against a catalog in any state, a draft one too), and
 * the tenant's active custom fields. Names only: they bound what can be typed in, nothing else.
 */
export async function readTestUserAttributeKeys(
  admin: DatabaseAdapter,
  tenantId: string
): Promise<Set<string>> {
  const [catalogVersions, custom] = await Promise.all([
    admin.query<{ entries_json: string }>(
      `SELECT entries_json
         FROM schema_catalog_versions
        WHERE tenant_id IN (?, ?)
          AND version_kind = 'catalog_version'`,
      [tenantId, PLATFORM_MAPPING_TENANT_ID]
    ),
    admin.query<{ custom_key: string }>(
      `SELECT field_key AS custom_key
         FROM schema_catalog_versions
        WHERE tenant_id = ?
          AND version_kind = 'custom_field'
          AND lifecycle_state = 'active'`,
      [tenantId]
    ),
  ]);
  const keys = new Set<string>();
  for (const row of catalogVersions) {
    try {
      const entries = JSON.parse(row.entries_json) as unknown;
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        if (
          entry &&
          typeof entry === 'object' &&
          (entry as { target_taxonomy?: unknown }).target_taxonomy === 'canonical' &&
          typeof (entry as { path?: unknown }).path === 'string'
        ) {
          keys.add((entry as { path: string }).path);
        }
      }
    } catch {
      // Malformed JSON yields no keys.
    }
  }
  for (const row of custom) {
    keys.add(row.custom_key);
  }
  return keys;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isScalar(value: unknown): value is string | number | boolean {
  return (
    (typeof value === 'string' && value.length <= TEST_USER_LIMITS.maxStringChars) ||
    (typeof value === 'number' && Number.isFinite(value)) ||
    typeof value === 'boolean'
  );
}

function isAttributeValue(value: unknown): value is TestUserAttributeValue {
  if (value === null || isScalar(value)) return true;
  if (Array.isArray(value)) {
    return value.length <= TEST_USER_LIMITS.maxListItems && value.every(isScalar);
  }
  if (isRecord(value)) {
    const entries = Object.entries(value);
    return (
      entries.length <= TEST_USER_LIMITS.maxObjectKeys &&
      entries.every(
        ([key, item]) =>
          ATTRIBUTE_KEY_PATTERN.test(key) &&
          typeof item === 'string' &&
          item.length <= TEST_USER_LIMITS.maxStringChars
      )
    );
  }
  return false;
}

interface ParsedTestUser {
  userId: string | null;
  label: string;
  attributes: Record<string, TestUserAttributeValue>;
}

type Parsed = { ok: true; users: ParsedTestUser[] } | { ok: false; description: string };

/** Reads a PUT body; the keys are checked against the catalog afterwards. */
export function parseTestUsersRequest(body: unknown): Parsed {
  const fail = (description: string): Parsed => ({ ok: false, description });
  if (!isRecord(body) || Object.keys(body).some((key) => key !== 'test_users')) {
    return fail('The body must be an object with test_users only');
  }
  const list = body.test_users;
  if (!Array.isArray(list)) return fail('test_users must be an array');
  if (list.length > TEST_USER_LIMITS.maxUsers) {
    return fail(`At most ${TEST_USER_LIMITS.maxUsers} test users`);
  }
  const users: ParsedTestUser[] = [];
  const seen = new Set<string>();
  for (const [index, item] of list.entries()) {
    const at = `test_users[${index}]`;
    if (
      !isRecord(item) ||
      Object.keys(item).some((key) => !['user_id', 'label', 'attributes'].includes(key))
    ) {
      return fail(`${at} must be an object with user_id, label and attributes only`);
    }
    let userId: string | null = null;
    if (item.user_id !== undefined) {
      if (typeof item.user_id !== 'string' || !TEST_USER_ID_PATTERN.test(item.user_id)) {
        return fail(`${at}.user_id must be an ID this endpoint gave (tu_…)`);
      }
      if (seen.has(item.user_id)) return fail(`${at}.user_id is given twice`);
      seen.add(item.user_id);
      userId = item.user_id;
    }
    const label = item.label;
    if (
      typeof label !== 'string' ||
      label.trim().length === 0 ||
      label.length > TEST_USER_LIMITS.maxLabelChars
    ) {
      return fail(`${at}.label must be 1 to ${TEST_USER_LIMITS.maxLabelChars} characters`);
    }
    if (!isRecord(item.attributes)) return fail(`${at}.attributes must be an object`);
    const entries = Object.entries(item.attributes);
    if (entries.length > TEST_USER_LIMITS.maxAttributes) {
      return fail(`${at}.attributes has at most ${TEST_USER_LIMITS.maxAttributes} keys`);
    }
    for (const [key, value] of entries) {
      if (!ATTRIBUTE_KEY_PATTERN.test(key) || RESERVED_ATTRIBUTE_KEYS.has(key)) {
        return fail(`${at}.attributes has a key that cannot be an attribute`);
      }
      if (!isAttributeValue(value)) {
        return fail(`${at}.attributes.${key} is not a value a test user can hold`);
      }
    }
    if (JSON.stringify(item.attributes).length > TEST_USER_LIMITS.maxAttributesBytes) {
      return fail(`${at}.attributes is too large`);
    }
    users.push({
      userId,
      label,
      attributes: item.attributes as Record<string, TestUserAttributeValue>,
    });
  }
  return { ok: true, users };
}

function describe(users: TestUser[]) {
  return {
    test_users: users.map((user) => ({
      user_id: user.userId,
      label: user.label,
      attributes: user.attributes,
      updated_at: user.updatedAt,
    })),
    limits: {
      max_users: TEST_USER_LIMITS.maxUsers,
      max_attributes: TEST_USER_LIMITS.maxAttributes,
    },
  };
}

function unavailable(c: TestUsersContext) {
  return c.json(
    {
      error: 'temporarily_unavailable',
      error_description: 'The test users cannot be read right now',
    },
    503
  );
}

export async function adminIdentityMappingTestUsersListHandler(c: TestUsersContext) {
  const tenantId = getTenantIdFromContext(c);
  const admin = ensureAdminDatabaseAdapter(c.env, PARTITION);
  if (!admin) return unavailable(c);
  try {
    return c.json(describe(await listTestUsers(admin, tenantId)));
  } catch {
    return unavailable(c);
  }
}

export async function adminIdentityMappingTestUsersReplaceHandler(c: TestUsersContext) {
  // An Agent's settings writes each need an approval, which this replace does not carry.
  if (c.get('adminAuth')?.actorType === 'agent') {
    return c.json(
      { error: 'forbidden', error_description: 'An Agent cannot replace the test users' },
      403
    );
  }
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'invalid_request', error_description: 'Invalid JSON body' }, 400);
  }
  const parsed = parseTestUsersRequest(body);
  if (!parsed.ok) {
    return c.json({ error: 'invalid_request', error_description: parsed.description }, 400);
  }

  const tenantId = getTenantIdFromContext(c);
  const admin = ensureAdminDatabaseAdapter(c.env, PARTITION);
  if (!admin) return unavailable(c);
  let revision: number;
  let current: TestUser[];
  let allowedKeys: Set<string>;
  try {
    // Before the list: a replacement made between the two is then one this save does not know of.
    revision = (await readListRevision(admin, tenantId)).revision;
    [current, allowedKeys] = await Promise.all([
      listTestUsers(admin, tenantId),
      readTestUserAttributeKeys(admin, tenantId),
    ]);
  } catch {
    return unavailable(c);
  }
  const unknownKeys = [
    ...new Set(
      parsed.users.flatMap((user) =>
        Object.keys(user.attributes).filter((key) => !allowedKeys.has(key))
      )
    ),
  ].sort();
  if (unknownKeys.length > 0) {
    return c.json(
      {
        error: 'invalid_request',
        error_description: 'Some attributes are not fields of the catalog or custom fields',
        unknown_attributes: unknownKeys,
      },
      400
    );
  }
  // A user_id names a test user of this tenant: a made-up one, or another tenant's, is refused.
  const existing = new Map(current.map((user) => [user.userId, user]));
  const stray = parsed.users.find((user) => user.userId !== null && !existing.has(user.userId));
  if (stray) {
    return c.json(
      { error: 'invalid_request', error_description: 'A user_id is not one of the test users' },
      400
    );
  }

  const now = Date.now();
  const saved = parsed.users.map((user, position) => {
    const userId = user.userId ?? `tu_${crypto.randomUUID()}`;
    return {
      userId,
      label: user.label,
      attributes: user.attributes,
      position,
      createdAt: existing.get(userId)?.createdAt ?? now,
    };
  });
  const context = c as unknown as Parameters<typeof recordAdminOperationAudit>[0];
  const record: AdminOperationAuditInput = {
    action: 'identity_mapping.test_users.replaced',
    resourceType: 'identity_mapping_test_users',
    resourceId: tenantId,
    metadata: {
      test_user_count: saved.length,
      attribute_count: saved.reduce((sum, user) => sum + Object.keys(user.attributes).length, 0),
      removed_count: current.filter((user) => !saved.some((s) => s.userId === user.userId)).length,
    },
  };
  // No sign-in is judged by a test user: the record is all the batch carries besides them.
  const commit = mappingChangeCommit(context, tenantId, record);
  let recorded: PreparedMappingChangeCommit | undefined;
  const writer = crypto.randomUUID();
  try {
    recorded = await commit?.prepare([]);
    const statements = [
      moveListRevision(tenantId, revision, writer, now),
      {
        sql: "DELETE FROM identity_mapping_reviews WHERE tenant_id = ? AND item_kind = 'test_fixture'",
        params: [tenantId],
      },
      ...saved.map((user) => ({
        sql: `INSERT INTO identity_mapping_reviews
                (tenant_id, item_kind, id, status, label, payload_json, position, created_at, updated_at)
              VALUES (?, 'test_fixture', ?, 'active', ?, ?, ?, ?, ?)`,
        params: [
          tenantId,
          user.userId,
          user.label,
          JSON.stringify(user.attributes),
          user.position,
          Math.min(user.createdAt, now),
          now,
        ],
      })),
      ...(recorded?.last ?? []),
    ];
    try {
      await admin.batch(statements);
    } catch (error) {
      const after = await readListRevision(admin, tenantId);
      if (after.revision === revision) throw error;
      // Its own mark: the batch was made and only its answer was lost.
      if (after.writer !== writer)
        return c.json(
          {
            error: 'conflict',
            error_description: 'The test users were changed while they were being saved',
          },
          409
        );
    }
    await recorded?.confirm();
  } catch {
    log.error('The test users could not be saved');
    return c.json(
      { error: 'internal_error', error_description: 'The test users could not be saved' },
      500
    );
  }
  if (!recorded)
    try {
      await recordAdminOperationAudit(context, record);
    } catch {
      log.warn('The audit record of a test users save could not be written');
    }
  return c.json(
    describe(
      saved.map((user) => ({
        userId: user.userId,
        label: user.label,
        attributes: user.attributes,
        createdAt: user.createdAt,
        updatedAt: now,
      }))
    )
  );
}

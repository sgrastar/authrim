// What an administrator does to a tenant's signing keys, over the HTTP runtime of a fresh
// environment: status, rotation and emergency rotation, with what the tenant runtime's key ports
// then serve. Not a test file itself.
import { expect, it } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import { DatabaseSettingsCanonicalStore } from '@authrim/ar-lib-core/services/settings-canonical-store';
import { generateVersion } from '@authrim/ar-lib-core/utils/settings-manager';
import { openKeyManagerState } from '@authrim/ar-lib-core/services/tenant-portability/key-manager-state-envelope';
import type { KeyStateDataKeyPort } from '@authrim/ar-lib-core/services/tenant-portability/key-manager-state-envelope';
import { loadAdminAuditDetail } from '../../../ar-management/src/admin-shared';
import { createAwsKeyRuntimePorts } from '../keys/key-runtime-ports';
import { createKeyStateStore } from '../keys/key-state-store';

const KEYS = '/api/admin/signing-keys';
const FIRST_ADMIN = 'first-admin';

/** Many requests each, and RSA keys are made on the way. */
const TIMEOUT_MS = 60_000;

type Json = Record<string, unknown>;

export interface SigningKeyWritesContext {
  send(
    path: string,
    init?: {
      method?: string;
      body?: unknown;
      tenantId?: string;
      headers?: Record<string, string>;
    }
  ): Promise<{ status: number; body: Json }>;
  /** The Admin database, as its owner. */
  admin: DatabaseAdapter;
  core: DatabaseAdapter;
  dataKeys: KeyStateDataKeyPort;
  adminEnv(): Env;
}

export function testSigningKeyWrites(context: () => SigningKeyWritesContext): void {
  /** A tenant of its own, whose keys nothing else changes. */
  const tenantId = 'signing-keys';
  const send = (path: string, init: Parameters<SigningKeyWritesContext['send']>[1] = {}) =>
    context().send(path, { tenantId, ...init });

  async function ok(path: string, body: unknown): Promise<Json> {
    const done = await send(path, { method: 'POST', body });
    expect(done.status, `${path}: ${JSON.stringify(done.body)}`).toBe(200);
    return done.body;
  }

  async function status(): Promise<{ keys: Json[]; activeKeyId: string }> {
    const answer = await send(`${KEYS}/status`);
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    return answer.body as unknown as { keys: Json[]; activeKeyId: string };
  }

  /** The active key of each OIDC purpose but RS256, which these routes do not act on. */
  async function otherActiveKeys(): Promise<Array<string | null>> {
    const row = await createKeyStateStore(context().core).read(tenantId);
    if (!row) throw new Error('no key state');
    const { snapshot } = await openKeyManagerState({
      tenantId,
      envelope: row.envelope,
      dataKeys: context().dataKeys,
    });
    return [snapshot.oidcEs256, snapshot.oidcPs256, snapshot.requestObjectEnc].map(
      (purpose) => purpose.activeKeyId
    );
  }

  /** The kids the tenant runtime publishes, read anew. */
  async function published(): Promise<string[]> {
    const ports = createAwsKeyRuntimePorts({
      store: createKeyStateStore(context().core),
      dataKeys: context().dataKeys,
      cacheTtlMs: 0,
    });
    const { keys } = await ports.getPublicKeys({ tenantId, set: 'rsa-signing' });
    return keys.map((key) => String(key.kid));
  }

  async function audited(action: string, resourceId: string): Promise<Json> {
    const answer = await context().send(
      `/api/admin/admin-audit-log?limit=100&resource_id=${encodeURIComponent(resourceId)}`,
      { tenantId }
    );
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    const item = (answer.body.items as Json[]).find((entry) => entry.action === action);
    expect(item, action).toMatchObject({
      resource_type: 'signing_keys',
      admin_user_id: FIRST_ADMIN,
      result: 'success',
    });
    const detail = await loadAdminAuditDetail(
      { env: context().adminEnv() } as Parameters<typeof loadAdminAuditDetail>[0],
      tenantId,
      String(item?.id)
    );
    return detail?.metadata ?? {};
  }

  it(
    'reads, rotates and emergency-rotates the RS256 signing key, each recorded and published',
    async () => {
      const created = await context().send('/api/admin/tenants', {
        body: { id: tenantId, name: 'Signing Keys Tenant' },
        headers: { 'idempotency-key': 'create-signing-keys-tenant' },
      });
      expect(created.status, JSON.stringify(created.body)).toBe(202);

      // A key is rotated after a second factor check, which is another test's subject.
      const data = { 'security.admin_step_up_enforced': false };
      await new DatabaseSettingsCanonicalStore(context().admin).create(
        'security',
        { type: 'platform' },
        { data, version: generateVersion(data) }
      );

      const first = await status();
      expect(first.keys).toEqual([
        expect.objectContaining({ kid: first.activeKeyId, status: 'active' }),
      ]);
      await audited('signing_keys.status.read', first.activeKeyId);
      const untouched = await otherActiveKeys();

      const rotated = await ok(`${KEYS}/rotate`, {});
      const second = String(rotated.newKeyId);
      const afterRotation = await status();
      expect(afterRotation.activeKeyId).toBe(second);
      expect(afterRotation.keys.map((key) => [key.kid, key.status])).toEqual([
        [first.activeKeyId, 'overlap'],
        [second, 'active'],
      ]);
      expect(await published()).toEqual(expect.arrayContaining([first.activeKeyId, second]));
      expect(await otherActiveKeys()).toEqual(untouched);
      expect(await audited('signing_keys.rotate.normal', second)).toMatchObject({
        newKeyId: second,
      });

      const reason = 'Private key found in a support bundle';
      const emergency = await ok(`${KEYS}/emergency-rotate`, { reason });
      const third = String(emergency.newKeyId);
      expect(emergency.revokedKeyId).toBe(second);
      const afterEmergency = await status();
      expect(afterEmergency.activeKeyId).toBe(third);
      expect(afterEmergency.keys.find((key) => key.kid === second)).toMatchObject({
        status: 'revoked',
        revokedReason: reason,
      });
      const publicKids = await published();
      expect(publicKids).toContain(third);
      expect(publicKids).not.toContain(second);
      expect(await otherActiveKeys()).toEqual(untouched);
      expect(await audited('signing_keys.rotate.emergency', third)).toMatchObject({
        reason,
        oldKid: second,
        newKid: third,
      });
    },
    TIMEOUT_MS
  );
}

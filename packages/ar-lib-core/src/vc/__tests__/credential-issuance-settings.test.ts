import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import type { DatabaseAdapter } from '../../db/adapter';
import { sqliteAdapter } from '../../repositories/__tests__/sqlite-core-schema';
import {
  CredentialIssuanceSettingsInvalidError,
  END_USER_HAIP_ISSUANCE_AVAILABLE,
  isEndUserHaipIssuanceAvailable,
  haipIssuanceAvailable,
  HAIP_ONLY_CREDENTIAL_CONFIGURATION_IDS,
  loadPreAuthorizedIssuanceEnabled,
  preAuthorizedIssuanceAllowed,
} from '../credential-issuance-settings';

describe('pre-authorized issuance rule', () => {
  it('allows a configuration only with the tenant switch on and never a HAIP-only one', () => {
    expect([...HAIP_ONLY_CREDENTIAL_CONFIGURATION_IDS].sort()).toEqual([
      'AuthrimAdminCredential',
      'AuthrimIdentityCredential',
      'org.iso.18013.5.1.mDL',
    ]);
    expect(preAuthorizedIssuanceAllowed('AuthrimAgeVerification', true)).toBe(true);
    expect(preAuthorizedIssuanceAllowed('AuthrimAgeVerification', false)).toBe(false);
    for (const id of HAIP_ONLY_CREDENTIAL_CONFIGURATION_IDS) {
      expect(preAuthorizedIssuanceAllowed(id, true), id).toBe(false);
    }
  });
});

describe('loadPreAuthorizedIssuanceEnabled', () => {
  let db: DatabaseSync;
  let adapter: DatabaseAdapter;

  const put = (tenantId: string, kind: string, document: string) =>
    db
      .prepare(
        `INSERT INTO credential_issuance_settings
           (tenant_id, setting_kind, revision, document_json, created_at, updated_at)
         VALUES (?, ?, 1, ?, 1, 1)`
      )
      .run(tenantId, kind, document);

  beforeEach(() => {
    ({ db, adapter } = sqliteAdapter('core'));
  });
  afterEach(() => db.close());

  it('is off for a tenant without a row, and reads only that tenant and kind', async () => {
    expect(await loadPreAuthorizedIssuanceEnabled(adapter, 't1')).toBe(false);
    put('t2', 'pre_authorized', '{"enabled":true}');
    put('t1', 'end_user_haip', '{"enabled":true}');
    expect(await loadPreAuthorizedIssuanceEnabled(adapter, 't1')).toBe(false);
    expect(await loadPreAuthorizedIssuanceEnabled(adapter, 't2')).toBe(true);
    put('t1', 'pre_authorized', '{"enabled":false}');
    expect(await loadPreAuthorizedIssuanceEnabled(adapter, 't1')).toBe(false);
  });

  it('throws for a document without a boolean switch', async () => {
    put('t1', 'pre_authorized', '{"enabled":"yes"}');
    await expect(loadPreAuthorizedIssuanceEnabled(adapter, 't1')).rejects.toBeInstanceOf(
      CredentialIssuanceSettingsInvalidError
    );
  });
});

describe('isEndUserHaipIssuanceAvailable', () => {
  it('answers the constant, which is on', () => {
    expect(isEndUserHaipIssuanceAvailable()).toBe(END_USER_HAIP_ISSUANCE_AVAILABLE);
    expect(isEndUserHaipIssuanceAvailable()).toBe(true);
  });
});

describe('haipIssuanceAvailable', () => {
  it('offers the identity credential over HAIP now that end-user HAIP issuance shipped', () => {
    expect(haipIssuanceAvailable('AuthrimIdentityCredential')).toBe(
      END_USER_HAIP_ISSUANCE_AVAILABLE
    );
    expect(END_USER_HAIP_ISSUANCE_AVAILABLE).toBe(true);
    expect(haipIssuanceAvailable('AuthrimAdminCredential')).toBe(true);
  });
});

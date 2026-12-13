import { describe, expect, it } from 'vitest';
import {
  awsAdminAuditLogStoreEnv,
  generateAwsAdminAuditLogStore,
  parseAwsAdminAuditLogStore,
} from './admin-audit-store';

describe('the admin audit log store', () => {
  it('generates a hot-only store the log store accepts, new keys each time', () => {
    const first = generateAwsAdminAuditLogStore(Date.UTC(2026, 11, 13));
    const second = generateAwsAdminAuditLogStore();
    expect(first.activatedAt).toBe('2026-12-13T00:00:00.000Z');
    expect(first.keyVersion).toBe('1');
    expect(first.rootKey).toMatch(/^[0-9a-f]{64}$/u);
    expect(first.contentHmacKey).toMatch(/^[0-9a-f]{64}$/u);
    expect(first.contentHmacKey).not.toBe(first.rootKey);
    expect(JSON.parse(first.rootKeyring)).toEqual({
      schema_version: 1,
      current_version: 1,
      roots: { 1: first.rootKey },
    });
    expect(second.rootKey).not.toBe(first.rootKey);
    expect(second.storageGeneration).not.toBe(first.storageGeneration);
    expect(parseAwsAdminAuditLogStore(first)).toEqual(first);
    expect(awsAdminAuditLogStoreEnv(first)).toMatchObject({
      AUTHRIM_LOG_ARCHIVE_MODE: 'scheduled',
      AUTHRIM_LOG_ARCHIVE_HOT_ONLY: 'enabled',
      AUTHRIM_LOG_ARCHIVE_SCHEMA_VERSION: '1',
    });
  });

  const store = generateAwsAdminAuditLogStore();
  const other = generateAwsAdminAuditLogStore();
  it.each([
    ['null', null],
    ['an array', [store]],
    ['a missing key', { ...store, contentHmacKey: undefined }],
    ['an extra key', { ...store, exportPrefix: 'x' }],
    ['a non-string key', { ...store, keyVersion: 1 }],
    ['a root key that is not the keyring current root', { ...store, rootKey: other.rootKey }],
    ['a key version the keyring does not hold', { ...store, keyVersion: '2' }],
    ['a short content HMAC key', { ...store, contentHmacKey: 'ab' }],
    ['a keyring that is not JSON', { ...store, rootKeyring: 'nope' }],
    ['a bad storage generation', { ...store, storageGeneration: 'short' }],
    ['an activation time without milliseconds', { ...store, activatedAt: '2026-12-13T00:00:00Z' }],
  ])('refuses %s with one code that names no value', (_name, value) => {
    let message = '';
    try {
      parseAwsAdminAuditLogStore(value);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe('aws_admin_audit_log_store_invalid');
  });
});

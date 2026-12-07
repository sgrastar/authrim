import { mkdtemp, writeFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLogArchiveConfig, LoggingConfigSchema } from '../core/log-archive-config.js';
import {
  hasCompleteLogArchiveColdState,
  withLogArchiveColdPlan,
  assertLogArchiveColdLockMatches,
  deriveLogArchiveColdPlace,
} from '../core/log-archive-cold.js';
import { planLogArchive } from '../core/log-archive.js';
import { coldIssuanceGuidance } from '../web/log-archive-input.js';
import {
  assertColdTokenShape,
  isColdWriteTokenSupplied,
  logArchiveColdBucketNameOf,
  loadLogArchiveColdWriteToken,
  logArchiveColdProvisionOptions,
} from '../core/log-archive-secrets.js';

describe('cold archive wiring from setup input', () => {
  let keysDir: string;
  const saved = process.env.LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN;
  beforeEach(async () => {
    keysDir = await mkdtemp(join(tmpdir(), 'cold-wiring-'));
    delete process.env.LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN;
  });
  afterEach(async () => {
    if (saved === undefined) delete process.env.LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN;
    else process.env.LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN = saved;
    await rm(keysDir, { recursive: true, force: true });
  });
  const archive = createLogArchiveConfig('demo', 'scheduled');

  it('accepts a cold opt-in and rejects anything else under it', () => {
    expect(LoggingConfigSchema.parse({ archive, cold: { enabled: true } }).cold).toEqual({
      enabled: true,
    });
    expect(LoggingConfigSchema.safeParse({ archive, cold: { enabled: false } }).success).toBe(
      false
    );
    expect(
      LoggingConfigSchema.safeParse({ archive, cold: { enabled: true, bucketName: 'x' } }).success
    ).toBe(false);
  });

  it('returns nothing, and reads no token, when cold is not opted in', async () => {
    await expect(logArchiveColdProvisionOptions({ archive }, keysDir)).resolves.toEqual({});
    await expect(logArchiveColdProvisionOptions(undefined, keysDir)).resolves.toEqual({});
  });

  it('derives the bucket name and reads the token from the key file', async () => {
    const file = join(keysDir, 'log_archive_cold_catalog_write_token.txt');
    await writeFile(file, 'cold-token\n');
    await chmod(file, 0o600);
    await expect(
      logArchiveColdProvisionOptions({ archive, cold: { enabled: true } }, keysDir)
    ).resolves.toEqual({
      logArchiveColdBucketName: 'demo-log-archive-cold',
      logArchiveColdWriteToken: 'cold-token',
    });
  });

  it('prefers the environment variable and fails when no token exists', async () => {
    await expect(loadLogArchiveColdWriteToken(keysDir)).rejects.toThrow(
      'log_archive_cold_write_token_missing'
    );
    process.env.LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN = ' env-token ';
    await expect(loadLogArchiveColdWriteToken(keysDir)).resolves.toBe('env-token');
  });

  it('rejects a token that is not a plain header value without echoing it', async () => {
    process.env.LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN = 'abc\ndef';
    await expect(loadLogArchiveColdWriteToken(keysDir)).rejects.toThrow(
      'log_archive_cold_write_token_invalid'
    );
    expect(() => assertColdTokenShape('has space')).toThrow(
      /^log_archive_cold_write_token_invalid$/u
    );
    expect(assertColdTokenShape('ok-Token_1.2')).toBe('ok-Token_1.2');
  });

  it('names the cold bucket for plans only when opted in, without reading a token', () => {
    expect(logArchiveColdBucketNameOf({ archive })).toBeUndefined();
    expect(logArchiveColdBucketNameOf({ archive, cold: { enabled: true } })).toBe(
      'demo-log-archive-cold'
    );
  });

  it('adds the cold resources to the plan only when opted in', () => {
    const plan = planLogArchive('demo', archive);
    expect(withLogArchiveColdPlan(plan, { archive })).toBe(plan);
    const withCold = withLogArchiveColdPlan(plan, { archive, cold: { enabled: true } });
    expect(withCold.resources.map((r) => r.binding)).toEqual(
      expect.arrayContaining(['LOG_ARCHIVE_COLD', 'LOG_ARCHIVE_COLD_CATALOG'])
    );
  });

  it('treats an opted-in environment as complete only with a matching cold lock', () => {
    const logging = { archive, cold: { enabled: true as const } };
    expect(hasCompleteLogArchiveColdState({ logging, lock: {} })).toBe(false);
    expect(hasCompleteLogArchiveColdState({ logging: { archive }, lock: {} })).toBe(true);
    expect(
      hasCompleteLogArchiveColdState({ logging: { archive }, lock: { logArchiveCold: {} } })
    ).toBe(false);
    expect(() => assertLogArchiveColdLockMatches(archive, {})).toThrow();
  });

  it('does not call a cold lock from another account complete', () => {
    const logging = { archive, cold: { enabled: true as const } };
    const place = deriveLogArchiveColdPlace(archive);
    const lock = {
      storageGeneration: archive.storageGeneration,
      accountId: 'a'.repeat(32),
      bucketName: place.bucketName,
      namespace: place.namespace,
      tableName: place.tableName,
    };
    // Shape is incomplete on purpose: it must never be accepted, with or without the account.
    expect(
      hasCompleteLogArchiveColdState({
        logging,
        lock: { logArchiveCold: lock, accountId: 'b'.repeat(32) },
      })
    ).toBe(false);
  });
  it('treats an environment or key-file cold token as supplied, so none is issued', async () => {
    await expect(isColdWriteTokenSupplied(keysDir)).resolves.toBe(false);
    await expect(isColdWriteTokenSupplied()).resolves.toBe(false);
    process.env.LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN = 'from-env';
    await expect(isColdWriteTokenSupplied()).resolves.toBe(true);
    delete process.env.LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN;
    const file = join(keysDir, 'log_archive_cold_catalog_write_token.txt');
    await writeFile(file, 'from-file\n');
    await chmod(file, 0o600);
    await expect(isColdWriteTokenSupplied(keysDir)).resolves.toBe(true);
  });

  it.each(['ja', 'en'])('the issuance failure guidance has three lines (%s)', (locale) => {
    const cli = coldIssuanceGuidance(locale, true).split('\n');
    expect(cli).toHaveLength(3);
    expect(cli[2]).toContain('--no-cold-archive');
    expect(cli[2]).toContain('LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN');
    const web = coldIssuanceGuidance(locale, false).split('\n');
    expect(web).toHaveLength(3);
    expect(web[2]).not.toContain('--no-cold-archive');
  });
  it('does not overwrite a key file it cannot read: a wrongly-permissioned cold file is an error', async () => {
    const file = join(keysDir, 'log_archive_cold_catalog_write_token.txt');
    await writeFile(file, 'from-file\n');
    await chmod(file, 0o644);
    await expect(isColdWriteTokenSupplied(keysDir)).rejects.toThrow();
  });

  it('claims neither cleanup nor revocation when either is unconfirmed', () => {
    const text = coldIssuanceGuidance('en', true, true);
    expect(text.split('\n')).toHaveLength(1);
    expect(text).not.toContain('removed');
    expect(text).not.toContain('revoked');
    expect(text).toContain('LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN');
  });
});

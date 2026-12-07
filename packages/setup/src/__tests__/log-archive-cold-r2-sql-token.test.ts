import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  OPTIONAL_DEPLOY_SECRET_NAMES,
  SECRET_KEY_FILES,
  getMissingRequiredDeploySecrets,
  getSecretNamesForWorker,
} from '../core/secrets.js';
import { loadDeploySecretsFromKeys } from '../core/deploy.js';

const NAME = 'LOG_ARCHIVE_COLD_R2_SQL_READ_TOKEN';
const FILE = 'log_archive_cold_r2_sql_read_token.txt';

describe('cold R2 SQL read token distribution', () => {
  it('is an optional secret with its own key file, delivered to ar-management only', () => {
    expect(OPTIONAL_DEPLOY_SECRET_NAMES).toContain(NAME);
    expect(SECRET_KEY_FILES[NAME]).toBe(FILE);
    expect(getSecretNamesForWorker('ar-management')).toContain(NAME);
    for (const worker of ['ar-auth', 'ar-token', 'ar-router'] as const)
      expect(getSecretNamesForWorker(worker)).not.toContain(NAME);
  });

  it('is never a missing required secret, so a deploy without it stays valid', () => {
    expect(getMissingRequiredDeploySecrets({}, ['ar-management'])).not.toContain(NAME);
  });
});

describe('loading the cold R2 SQL read token', () => {
  const saved = process.env[NAME];
  let keysDir: string;
  beforeEach(async () => {
    keysDir = await mkdtemp(join(tmpdir(), 'cold-r2sql-'));
    delete process.env[NAME];
  });
  afterEach(async () => {
    if (saved === undefined) delete process.env[NAME];
    else process.env[NAME] = saved;
    await rm(keysDir, { recursive: true, force: true });
  });
  const load = () => loadDeploySecretsFromKeys(keysDir, ['ar-management']);

  it('does nothing when neither the variable nor the file exists', async () => {
    expect(await load()).not.toHaveProperty(NAME);
  });

  it('reads the key file, trimmed', async () => {
    const file = join(keysDir, FILE);
    await writeFile(file, 'file-token\n');
    await chmod(file, 0o600);
    expect((await load())[NAME]).toBe('file-token');
  });

  it('prefers the environment variable over the file', async () => {
    const file = join(keysDir, FILE);
    await writeFile(file, 'file-token\n');
    await chmod(file, 0o600);
    process.env[NAME] = ' env-token ';
    expect((await load())[NAME]).toBe('env-token');
  });

  it('refuses a malformed or blank token without echoing it', async () => {
    process.env[NAME] = 'secret-with space';
    const error = await load().then(
      () => null,
      (e: unknown) => e as Error
    );
    expect(error).toBeInstanceOf(Error);
    expect(error?.message).not.toContain('secret-with');
    delete process.env[NAME];
    const file = join(keysDir, FILE);
    await writeFile(file, 'file-secret with space\n');
    await chmod(file, 0o600);
    const fromFile = await load().then(
      () => null,
      (e: unknown) => e as Error
    );
    expect(fromFile?.message).not.toContain('file-secret');
    await writeFile(file, '  \n');
    await expect(load()).rejects.toThrow(/deploy_secret_file_blank|log_archive_secret_file/u);
  });

  it('refuses a key file that other users can read', async () => {
    const file = join(keysDir, FILE);
    await writeFile(file, 'file-token\n');
    await chmod(file, 0o644);
    await expect(load()).rejects.toThrow('log_archive_secret_file_permissions_invalid');
  });
});

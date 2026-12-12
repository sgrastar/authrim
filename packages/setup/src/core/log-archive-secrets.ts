import { loadPendingBootstrap } from './pending-control-bootstrap.js';
import { scryptSync } from 'node:crypto';
import { ensureLogArchiveContentHmacKey } from './keys.js';
import { existsSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { readPrivateFileSecurely, writePrivateFileAtomically } from './atomic-file.js';
import { loadLockFileAuto } from './lock.js';
import { loadProvisioningIntent } from './provisioning-intent.js';
import { getEnvironmentPaths } from './paths.js';
import { deriveLogArchiveColdPlace } from './log-archive-cold.js';
import type { LogArchiveConfig } from './log-archive-config.js';
import { ensureLogArchiveRootKeyring } from './log-archive-root-keyring.js';

export interface LogArchiveCatalogSecrets {
  readToken: string;
  writeToken: string;
  sinkToken?: string;
  /** The cold bucket's own Catalog + Storage write token; present only when Setup issued it. */
  coldWriteToken?: string;
}
export interface LogArchiveIssuedTokenIds {
  readTokenId: string;
  writeTokenId: string;
  sinkTokenId?: string;
  coldWriteTokenId?: string;
}

export interface LogArchiveStageBinding {
  accountId: string;
  mode: 'scheduled' | 'pipeline';
  issuance?: LogArchiveIssuedTokenIds & {
    bootstrapTokenId: string;
    bootstrapTokenFingerprint: string;
    consumedBootstrapFingerprints?: string[];
  };
}

export interface LogArchiveStagedEvidence extends LogArchiveStageBinding {
  version: 1;
  environment: string;
  secretsFingerprint: string;
  bootstrapRevoked: boolean;
}

const FILES = {
  readToken: 'log_archive_catalog_read_token.txt',
  writeToken: 'log_archive_catalog_write_token.txt',
  coldWriteToken: 'log_archive_cold_catalog_write_token.txt',
} as const;

function pendingPath(baseDir: string, environment: string): string {
  if (!/^[a-z][a-z0-9-]{0,31}$/u.test(environment))
    throw new Error('log_archive_environment_invalid');
  return join(
    getEnvironmentPaths({ baseDir, env: environment }).root,
    'pending-log-archive-secrets.json'
  );
}

function validate(value: unknown): LogArchiveCatalogSecrets {
  const input = value as Partial<LogArchiveCatalogSecrets> | null;
  if (
    !input ||
    typeof input.readToken !== 'string' ||
    typeof input.writeToken !== 'string' ||
    !input.readToken.trim() ||
    !input.writeToken.trim() ||
    input.readToken.trim() === input.writeToken.trim()
  )
    throw new Error('log_archive_distinct_catalog_credentials_required');
  const sinkToken = input.sinkToken?.trim();
  if (
    sinkToken !== undefined &&
    (!sinkToken || sinkToken === input.readToken.trim() || sinkToken === input.writeToken.trim())
  )
    throw new Error('log_archive_distinct_sink_credential_required');
  const coldWriteToken = input.coldWriteToken?.trim();
  if (
    coldWriteToken !== undefined &&
    (!coldWriteToken ||
      [input.readToken.trim(), input.writeToken.trim(), sinkToken].includes(coldWriteToken))
  )
    throw new Error('log_archive_cold_token_must_differ_from_hot');
  return {
    readToken: input.readToken.trim(),
    writeToken: input.writeToken.trim(),
    ...(sinkToken ? { sinkToken } : {}),
    ...(coldWriteToken ? { coldWriteToken: assertColdTokenShape(coldWriteToken) } : {}),
  };
}

/** Manual input must not replace the generation a recovery checkpoint still owns. */
export async function assertLogArchiveManualEntryAllowed(
  baseDir: string,
  environment: string
): Promise<void> {
  if (await loadPendingBootstrap({ baseDir, environment, purpose: 'log-archive' }))
    throw new Error('log_archive_pending_recovery_required');
}

/** Separate from config and status responses; the private file also survives interrupted setup. */
export async function stageLogArchiveSecrets(
  baseDir: string,
  environment: string,
  secrets: unknown,
  binding?: LogArchiveStageBinding
): Promise<void> {
  if (!binding?.issuance) await assertLogArchiveManualEntryAllowed(baseDir, environment);
  await writePrivateFileAtomically(
    pendingPath(baseDir, environment),
    JSON.stringify(validate(secrets))
  );
  if (binding) {
    await writePrivateFileAtomically(
      metadataPath(baseDir, environment),
      JSON.stringify({
        version: 1,
        environment,
        ...binding,
        secretsFingerprint: logArchiveSecretsFingerprint(validate(secrets)),
        bootstrapRevoked: false,
      }),
      0o600
    );
  } else {
    await unlink(metadataPath(baseDir, environment)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw new Error('log_archive_secret_file_invalid');
    });
  }
}

export async function loadStagedLogArchiveSecrets(
  baseDir: string,
  environment: string
): Promise<LogArchiveCatalogSecrets> {
  const content = await readPrivateFileSecurely(pendingPath(baseDir, environment), {
    maxBytes: 32 * 1024,
    invalidError: 'log_archive_secret_file_invalid',
    permissionsError: 'log_archive_secret_file_permissions_invalid',
  });
  if (content === null) throw new Error('log_archive_catalog_credentials_required');
  try {
    return validate(JSON.parse(content));
  } catch {
    throw new Error('log_archive_secret_file_invalid');
  }
}

export async function loadLogArchiveSecrets(
  baseDir: string,
  environment: string,
  keysDir?: string
): Promise<LogArchiveCatalogSecrets> {
  const fromEnvironment = {
    readToken: process.env.LOG_ARCHIVE_CATALOG_READ_TOKEN,
    writeToken: process.env.LOG_ARCHIVE_CATALOG_WRITE_TOKEN,
    sinkToken: process.env.LOG_ARCHIVE_CATALOG_SINK_TOKEN,
  };
  if (fromEnvironment.readToken !== undefined || fromEnvironment.writeToken !== undefined)
    return validate(fromEnvironment);
  const pending = pendingPath(baseDir, environment);
  if (existsSync(pending)) return loadStagedLogArchiveSecrets(baseDir, environment);
  if (keysDir) {
    const readToken = await readPrivateFileSecurely(join(keysDir, FILES.readToken), {
      maxBytes: 16 * 1024,
      invalidError: 'log_archive_secret_file_invalid',
      permissionsError: 'log_archive_secret_file_permissions_invalid',
    });
    const writeToken = await readPrivateFileSecurely(join(keysDir, FILES.writeToken), {
      maxBytes: 16 * 1024,
      invalidError: 'log_archive_secret_file_invalid',
      permissionsError: 'log_archive_secret_file_permissions_invalid',
    });
    // The cold file joins the secrets (and so the fingerprint) only for a round Setup issued with
    // one, and is read only then: a cold file beside a hot-only issuance must not change that
    // round's fingerprint, and an unrelated unreadable cold file must not block the hot tokens.
    const coldIssued = Boolean(
      (await loadStagedLogArchiveEvidence(baseDir, environment))?.issuance?.coldWriteTokenId
    );
    const coldWriteToken = coldIssued
      ? (
          await readPrivateFileSecurely(join(keysDir, FILES.coldWriteToken), {
            maxBytes: 16 * 1024,
            invalidError: 'log_archive_secret_file_invalid',
            permissionsError: 'log_archive_secret_file_permissions_invalid',
          })
        )?.trim()
      : undefined;
    return validate({ readToken, writeToken, ...(coldWriteToken ? { coldWriteToken } : {}) });
  }
  throw new Error('log_archive_catalog_credentials_required');
}

/**
 * The write token as deployed: the explicit environment override, else the published key file.
 * The staged pending file is deliberately not consulted, so a rotation of the key file (or of the
 * environment variable) is what later deploys act on, not a copy staged before it.
 */
export async function loadPublishedLogArchiveWriteToken(keysDir: string): Promise<string> {
  const fromEnvironment = process.env.LOG_ARCHIVE_CATALOG_WRITE_TOKEN?.trim();
  if (fromEnvironment) return fromEnvironment;
  const writeToken = (
    await readPrivateFileSecurely(join(keysDir, FILES.writeToken), {
      maxBytes: 16 * 1024,
      invalidError: 'log_archive_secret_file_invalid',
      permissionsError: 'log_archive_secret_file_permissions_invalid',
    })
  )?.trim();
  if (!writeToken) throw new Error('log_archive_catalog_credentials_required');
  return writeToken;
}

export async function publishLogArchiveSecrets(
  baseDir: string,
  environment: string,
  keysDir: string,
  mode: 'pipeline' | 'scheduled',
  keyVersion = 1
): Promise<LogArchiveCatalogSecrets> {
  const pending = await loadPendingBootstrap({ baseDir, environment, purpose: 'log-archive' });
  if (pending) {
    const evidence = await requireStagedLogArchiveEvidence(
      baseDir,
      environment,
      pending.accountId,
      mode
    );
    if (
      pending.phase !== 'issued' ||
      (!pending.bootstrapRevoked && !evidence.bootstrapRevoked) ||
      evidence.secretsFingerprint !== pending.stagedSecretsFingerprint
    )
      throw new Error('log_archive_bootstrap_revocation_unconfirmed');
  }
  const secrets = await loadLogArchiveSecrets(baseDir, environment, keysDir);
  if (mode === 'pipeline' && !secrets.sinkToken)
    throw new Error('log_archive_sink_credential_required');
  const { lock } = await loadLockFileAuto(baseDir, environment);
  const intent = await loadProvisioningIntent({ baseDir, environment });
  await ensureLogArchiveRootKeyring(keysDir, {
    keyVersion,
    requireExisting: Boolean(lock?.logArchive) || Object.keys(intent?.resources ?? {}).length > 0,
  });
  await ensureLogArchiveContentHmacKey(keysDir, {
    requireExisting: Boolean(lock?.logArchive) || Object.keys(intent?.resources ?? {}).length > 0,
  });
  const publishedKeys = ['readToken', 'writeToken'] as const;
  for (const key of publishedKeys)
    await writePrivateFileAtomically(join(keysDir, FILES[key]), `${secrets[key]}\n`);
  // Issued by Setup in the same round as the others: deploy and provisioning read it from this
  // file, exactly as they read one the operator supplied.
  // An existing key file is the operator's and is kept (it takes precedence over the staged one).
  if (
    secrets.coldWriteToken &&
    !(
      await readPrivateFileSecurely(join(keysDir, FILES.coldWriteToken), {
        maxBytes: 16 * 1024,
        invalidError: 'log_archive_secret_file_invalid',
        permissionsError: 'log_archive_secret_file_permissions_invalid',
      })
    )?.trim()
  )
    await writePrivateFileAtomically(
      join(keysDir, FILES.coldWriteToken),
      `${secrets.coldWriteToken}\n`
    );
  // Pipeline's third credential belongs to the Sink, never to a Worker secret upload plan.
  if (mode === 'scheduled' && !pending)
    await unlink(pendingPath(baseDir, environment)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  return secrets;
}

/** Only remove a staged generation created by this issuance attempt, never unrelated credentials. */
const SECRETS_FINGERPRINT_SALT = 'authrim-setup:log-archive-secrets-fingerprint:v1';

export function logArchiveSecretsFingerprint(secrets: LogArchiveCatalogSecrets): string {
  // A slow derivation, not a bare hash: the input is the tokens themselves, and the comparison
  // only needs a deterministic value.
  return scryptSync(JSON.stringify(validate(secrets)), SECRETS_FINGERPRINT_SALT, 32).toString(
    'hex'
  );
}

export async function discardIssuedLogArchiveSecrets(
  baseDir: string,
  environment: string,
  fingerprint: string | null
): Promise<void> {
  if (!fingerprint || !existsSync(pendingPath(baseDir, environment))) return;
  const secrets = await loadStagedLogArchiveSecrets(baseDir, environment);
  if (logArchiveSecretsFingerprint(secrets) === fingerprint) {
    await unlink(metadataPath(baseDir, environment)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw new Error('log_archive_secret_file_invalid');
    });
    await unlink(pendingPath(baseDir, environment));
  }
}

function metadataPath(baseDir: string, environment: string): string {
  return pendingPath(baseDir, environment).replace(/\.json$/u, '.metadata.json');
}

export function hasStagedLogArchiveSecrets(baseDir: string, environment: string): boolean {
  return existsSync(pendingPath(baseDir, environment));
}

/**
 * True when the environment has no log tokens from any source: none in the process environment,
 * none staged, and neither Catalog key file. A partial or unreadable set is not "absent": loading
 * it reports what is wrong.
 */
export function logArchiveSecretsAbsent(
  baseDir: string,
  environment: string,
  keysDir: string
): boolean {
  return (
    process.env.LOG_ARCHIVE_CATALOG_READ_TOKEN === undefined &&
    process.env.LOG_ARCHIVE_CATALOG_WRITE_TOKEN === undefined &&
    !existsSync(pendingPath(baseDir, environment)) &&
    !existsSync(join(keysDir, FILES.readToken)) &&
    !existsSync(join(keysDir, FILES.writeToken))
  );
}

export async function loadStagedLogArchiveEvidence(
  baseDir: string,
  environment: string,
  keysDir?: string
): Promise<LogArchiveStagedEvidence | null> {
  const content = await readPrivateFileSecurely(metadataPath(baseDir, environment), {
    maxBytes: 16 * 1024,
    invalidError: 'log_archive_secret_file_invalid',
    permissionsError: 'log_archive_secret_file_permissions_invalid',
  });
  if (content === null) return null;
  let evidence: LogArchiveStagedEvidence;
  try {
    evidence = JSON.parse(content) as LogArchiveStagedEvidence;
    const allowed = [
      'version',
      'environment',
      'accountId',
      'mode',
      'secretsFingerprint',
      'bootstrapRevoked',
      'issuance',
    ];
    const ids = evidence.issuance;
    if (
      !evidence ||
      typeof evidence !== 'object' ||
      Array.isArray(evidence) ||
      Object.keys(evidence).some((key) => !allowed.includes(key)) ||
      evidence.version !== 1 ||
      evidence.environment !== environment ||
      typeof evidence.accountId !== 'string' ||
      !/^[a-f0-9]{32}$/u.test(evidence.accountId) ||
      !['scheduled', 'pipeline'].includes(evidence.mode) ||
      typeof evidence.bootstrapRevoked !== 'boolean' ||
      typeof evidence.secretsFingerprint !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(evidence.secretsFingerprint) ||
      (ids !== undefined &&
        (!ids ||
          typeof ids !== 'object' ||
          Array.isArray(ids) ||
          Object.keys(ids).some(
            (key) =>
              ![
                'readTokenId',
                'writeTokenId',
                'sinkTokenId',
                'coldWriteTokenId',
                'bootstrapTokenId',
                'bootstrapTokenFingerprint',
                'consumedBootstrapFingerprints',
              ].includes(key)
          ) ||
          ![
            ids.readTokenId,
            ids.writeTokenId,
            ids.bootstrapTokenId,
            ...(ids.sinkTokenId ? [ids.sinkTokenId] : []),
            ...(ids.coldWriteTokenId ? [ids.coldWriteTokenId] : []),
          ].every((id) => typeof id === 'string' && /^[a-f0-9]{32}$/u.test(id)) ||
          new Set([
            ids.readTokenId,
            ids.writeTokenId,
            ids.bootstrapTokenId,
            ...(ids.sinkTokenId ? [ids.sinkTokenId] : []),
            ...(ids.coldWriteTokenId ? [ids.coldWriteTokenId] : []),
          ]).size !==
            3 + (ids.sinkTokenId ? 1 : 0) + (ids.coldWriteTokenId ? 1 : 0) ||
          // The cold token exists only next to the Pipelines sink: cold needs the Pipelines mode.
          (ids.coldWriteTokenId !== undefined && !ids.sinkTokenId) ||
          (ids.sinkTokenId !== undefined &&
            (typeof ids.sinkTokenId !== 'string' || !/^[a-f0-9]{32}$/u.test(ids.sinkTokenId))) ||
          (evidence.mode === 'pipeline') !== Boolean(ids.sinkTokenId) ||
          typeof ids.bootstrapTokenFingerprint !== 'string' ||
          !/^[a-f0-9]{64}$/u.test(ids.bootstrapTokenFingerprint) ||
          (ids.consumedBootstrapFingerprints !== undefined &&
            (!Array.isArray(ids.consumedBootstrapFingerprints) ||
              ids.consumedBootstrapFingerprints.some(
                (fp) => typeof fp !== 'string' || !/^[a-f0-9]{64}$/u.test(fp)
              )))))
    )
      throw new Error();
  } catch {
    throw new Error('log_archive_secret_file_invalid');
  }
  if (!hasStagedLogArchiveSecrets(baseDir, environment) && !keysDir) return null;
  const secrets = hasStagedLogArchiveSecrets(baseDir, environment)
    ? await loadStagedLogArchiveSecrets(baseDir, environment)
    : await loadLogArchiveSecrets(baseDir, environment, keysDir);
  if (logArchiveSecretsFingerprint(secrets) !== evidence.secretsFingerprint)
    throw new Error('log_archive_secret_file_invalid');
  return evidence;
}

/**
 * Account that Setup issued the current log tokens for, or undefined when the values did not come
 * from an issuance (manual entry, environment variables) or cannot be proven unchanged. Issuance
 * verified each token's exact policy with the one-time token, and the evidence fingerprint binds
 * the values to it, so deploy may skip the policy read an OAuth login is not allowed to make.
 * Any doubt returns undefined, which keeps the full inspection. Environment overrides always do:
 * `loadLogArchiveSecrets` prefers them over the staged values this evidence describes.
 */
export async function loadIssuedLogArchiveAccountId(
  baseDir: string,
  environment: string,
  mode: 'scheduled' | 'pipeline',
  keysDir?: string
): Promise<string | undefined> {
  if (
    process.env.LOG_ARCHIVE_CATALOG_READ_TOKEN !== undefined ||
    process.env.LOG_ARCHIVE_CATALOG_WRITE_TOKEN !== undefined ||
    process.env.LOG_ARCHIVE_CATALOG_SINK_TOKEN !== undefined
  )
    return undefined;
  try {
    const evidence = await loadStagedLogArchiveEvidence(baseDir, environment, keysDir);
    return evidence?.issuance && evidence.mode === mode ? evidence.accountId : undefined;
  } catch {
    return undefined;
  }
}

export async function requireStagedLogArchiveEvidence(
  baseDir: string,
  environment: string,
  accountId: string,
  mode: 'scheduled' | 'pipeline',
  keysDir?: string
): Promise<LogArchiveStagedEvidence> {
  const evidence = await loadStagedLogArchiveEvidence(baseDir, environment, keysDir);
  if (!evidence) throw new Error('log_archive_staged_account_required');
  if (evidence.accountId !== accountId) throw new Error('log_archive_staged_account_mismatch');
  if (evidence.mode !== mode) throw new Error('log_archive_staged_mode_mismatch');
  return evidence;
}

export async function markStagedLogArchiveBootstrapRevoked(
  baseDir: string,
  environment: string,
  expectedFingerprint: string,
  consumedBootstrapFingerprints: readonly string[] = []
): Promise<void> {
  const evidence = await loadStagedLogArchiveEvidence(baseDir, environment);
  if (!evidence?.issuance || evidence.secretsFingerprint !== expectedFingerprint)
    throw new Error('log_archive_secret_file_invalid');
  await writePrivateFileAtomically(
    metadataPath(baseDir, environment),
    JSON.stringify({
      ...evidence,
      bootstrapRevoked: true,
      issuance: {
        ...evidence.issuance,
        consumedBootstrapFingerprints: [
          ...new Set([
            evidence.issuance.bootstrapTokenFingerprint,
            ...(evidence.issuance.consumedBootstrapFingerprints ?? []),
            ...consumedBootstrapFingerprints,
          ]),
        ],
      },
    }),
    0o600
  );
}

/**
 * True when the operator already supplies the cold write token (environment override or a key
 * file in keysDir). Setup then does not issue a cold child; the supplied token takes precedence.
 */
export async function isColdWriteTokenSupplied(keysDir?: string): Promise<boolean> {
  if (process.env.LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN?.trim()) return true;
  if (!keysDir) return false;
  // An unreadable or wrongly-permissioned file is an error, not "absent": it must not be replaced.
  return Boolean(
    (
      await readPrivateFileSecurely(join(keysDir, FILES.coldWriteToken), {
        maxBytes: 16 * 1024,
        invalidError: 'log_archive_secret_file_invalid',
        permissionsError: 'log_archive_secret_file_permissions_invalid',
      })
    )?.trim()
  );
}

/** True when the cold token in use is the one Setup issued (no environment override replaces it). */
export async function isColdWriteTokenIssuedBySetup(
  baseDir: string,
  environment: string,
  keysDir: string
): Promise<boolean> {
  if (process.env.LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN?.trim()) return false;
  const evidence = await loadStagedLogArchiveEvidence(baseDir, environment, keysDir);
  if (!evidence?.issuance?.coldWriteTokenId) return false;
  // Only when the token in use is still the issued one (the operator may have replaced the file).
  const staged = await loadStagedLogArchiveSecrets(baseDir, environment).catch(() => null);
  const inUse = (
    await readPrivateFileSecurely(join(keysDir, FILES.coldWriteToken), {
      maxBytes: 16 * 1024,
      invalidError: 'log_archive_secret_file_invalid',
      permissionsError: 'log_archive_secret_file_permissions_invalid',
    })
  )?.trim();
  return Boolean(staged?.coldWriteToken && inUse === staged.coldWriteToken);
}

/** The cold bucket's write token: the explicit environment override, else the published key file. */
export async function loadLogArchiveColdWriteToken(keysDir: string): Promise<string> {
  const fromEnvironment = process.env.LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN?.trim();
  if (fromEnvironment) return assertColdTokenShape(fromEnvironment);
  const token = (
    await readPrivateFileSecurely(join(keysDir, FILES.coldWriteToken), {
      maxBytes: 16 * 1024,
      invalidError: 'log_archive_secret_file_invalid',
      permissionsError: 'log_archive_secret_file_permissions_invalid',
    })
  )?.trim();
  if (!token) throw new Error('log_archive_cold_write_token_missing');
  return assertColdTokenShape(token);
}

/**
 * provisionResources options for the cold archive: empty unless the config opts in, so a hot-only
 * environment never reads a cold token. The bucket name is derived, never taken from input.
 */
export async function logArchiveColdProvisionOptions(
  logging: { archive: LogArchiveConfig; cold?: { enabled: true } } | undefined,
  keysDir: string,
  issued?: { baseDir: string; environment: string }
): Promise<{
  logArchiveColdBucketName?: string;
  logArchiveColdWriteToken?: string;
  logArchiveColdIssuedBySetup?: boolean;
}> {
  if (!logging?.cold?.enabled) return {};
  return {
    logArchiveColdBucketName: deriveLogArchiveColdPlace(logging.archive).bucketName,
    logArchiveColdWriteToken: await loadLogArchiveColdWriteToken(keysDir),
    ...(issued && (await isColdWriteTokenIssuedBySetup(issued.baseDir, issued.environment, keysDir))
      ? { logArchiveColdIssuedBySetup: true }
      : {}),
  };
}

/** A header value: no whitespace or control characters, so a bad value can never reach an error text. */
export function assertColdTokenShape(token: string): string {
  if (!/^[\x21-\x7e]{1,4096}$/u.test(token))
    throw new Error('log_archive_cold_write_token_invalid');
  return token;
}

/** The derived cold bucket name when the config opts in, else undefined (no token is read). */
export function logArchiveColdBucketNameOf(
  logging: { archive: LogArchiveConfig; cold?: { enabled: true } } | undefined
): string | undefined {
  return logging?.cold?.enabled ? deriveLogArchiveColdPlace(logging.archive).bucketName : undefined;
}

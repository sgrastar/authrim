/**
 * Keys Module Tests
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  mkdirSync,
  statSync,
  rmSync,
  existsSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  renameSync,
  cpSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  generateKeyId,
  generateRsaKeyPair,
  generateRsaOaepJwkKeyPair,
  generateEs256KeyPair,
  generateEd25519JwkKeyPair,
  generateHexSecret,
  generateBase64Secret,
  generateAllSecrets,
  saveKeysToDirectory,
  keysExistForEnvironment,
  loadKeysFromDirectory,
  validatePrivateKey,
  validatePublicKeyJwk,
  validateSetupMachinePublicKeyJwk,
  generateWranglerSecretCommands,
  ensureSupplementalKeyFiles,
  isValidTombstoneHmacKeyring,
  isValidInvestigationSubjectHmacKeyring,
  isValidVcClaimsDigestHmacKeyring,
  isValidHumanVerificationPowHmacKeyring,
  generateHumanVerificationPowHmacKeyring,
} from '../core/keys.js';
import { AUTHRIM_KEYS_DIR, AUTHRIM_DIR, LEGACY_KEYS_DIR } from '../core/paths.js';

function writeValidIdentityBundle(keysDir: string, keyId: string): void {
  const keyPair = generateRsaKeyPair(keyId);
  mkdirSync(keysDir, { recursive: true });
  writeFileSync(join(keysDir, 'private.pem'), keyPair.privateKeyPem);
  writeFileSync(join(keysDir, 'public.jwk.json'), JSON.stringify(keyPair.publicKeyJwk));
  writeFileSync(
    join(keysDir, 'metadata.json'),
    JSON.stringify({
      kid: keyId,
      algorithm: 'RS256',
      keySize: 3072,
      createdAt: keyPair.createdAt,
      files: {
        privateKey: join(keysDir, 'private.pem'),
        publicKey: join(keysDir, 'public.jwk.json'),
      },
    })
  );
}

describe('generateKeyId', () => {
  it('should generate a key ID with default prefix', () => {
    const keyId = generateKeyId();

    expect(keyId).toMatch(/^dev-key-\d+-[a-zA-Z0-9_-]+$/);
  });

  it('should generate a key ID with custom prefix', () => {
    const keyId = generateKeyId('prod');

    expect(keyId).toMatch(/^prod-key-\d+-[a-zA-Z0-9_-]+$/);
  });

  it('should generate unique key IDs', () => {
    const keyId1 = generateKeyId('test');
    const keyId2 = generateKeyId('test');

    expect(keyId1).not.toBe(keyId2);
  });
});

describe('generateRsaKeyPair', () => {
  it('should generate a valid RSA key pair', () => {
    const keyPair = generateRsaKeyPair('test-key');

    expect(keyPair.keyId).toBe('test-key');
    expect(keyPair.privateKeyPem).toContain('-----BEGIN PRIVATE KEY-----');
    expect(keyPair.publicKeyJwk.kty).toBe('RSA');
    expect(keyPair.publicKeyJwk.kid).toBe('test-key');
    expect(keyPair.publicKeyJwk.use).toBe('sig');
    expect(keyPair.publicKeyJwk.alg).toBe('RS256');
    expect(keyPair.createdAt).toBeDefined();
  });

  it('should generate key with auto-generated ID', () => {
    const keyPair = generateRsaKeyPair();

    expect(keyPair.keyId).toMatch(/^dev-key-\d+-[a-zA-Z0-9_-]+$/);
  });
});

describe('generateEs256KeyPair', () => {
  it('should generate a valid ES256 key pair', () => {
    const keyPair = generateEs256KeyPair('setup-test-key');

    expect(keyPair.keyId).toBe('setup-test-key');
    expect(keyPair.privateKeyPem).toContain('-----BEGIN PRIVATE KEY-----');
    expect(keyPair.publicKeyJwk.kty).toBe('EC');
    expect(keyPair.publicKeyJwk.crv).toBe('P-256');
    expect(keyPair.publicKeyJwk.kid).toBe('setup-test-key');
    expect(keyPair.publicKeyJwk.use).toBe('sig');
    expect(keyPair.publicKeyJwk.alg).toBe('ES256');
    expect(validateSetupMachinePublicKeyJwk(keyPair.publicKeyJwk)).toBe(true);
  });
});

describe('generateHexSecret', () => {
  it('should generate 32-byte hex secret by default', () => {
    const secret = generateHexSecret();

    expect(secret).toMatch(/^[a-f0-9]{64}$/);
  });

  it('should generate custom size hex secret', () => {
    const secret = generateHexSecret(16);

    expect(secret).toMatch(/^[a-f0-9]{32}$/);
  });
});

describe('generateBase64Secret', () => {
  it('should generate base64url secret', () => {
    const secret = generateBase64Secret();

    expect(secret).toMatch(/^[a-zA-Z0-9_-]+$/);
    expect(secret.length).toBeGreaterThan(0);
  });
});

describe('generateAllSecrets', () => {
  it('should generate all required secrets', () => {
    const secrets = generateAllSecrets('test-key');

    expect(secrets.keyPair).toBeDefined();
    expect(secrets.keyPair.keyId).toBe('test-key');
    expect(secrets.setupMachineKeyPair).toBeDefined();
    expect(secrets.setupMachineKeyPair.keyId).toBe('test-key-setup');
    expect(secrets.setupMachineKeyPair.publicKeyJwk.alg).toBe('ES256');
    expect(secrets.adminUiBffMachineKeyPair).toBeDefined();
    expect(secrets.adminUiBffMachineKeyPair.keyId).toBe('test-key-admin-ui-bff');
    expect(secrets.adminUiBffMachineKeyPair.publicKeyJwk.alg).toBe('ES256');
    expect(secrets.tenantRuntimeRegistryKeyPair).toBeDefined();
    expect(secrets.tenantRuntimeRegistryKeyPair.keyId).toBe('test-key-tenant-runtime-registry');
    expect(secrets.tenantRuntimeRegistryKeyPair.publicJwk.kty).toBe('OKP');
    expect(secrets.tenantRuntimeRegistryKeyPair.publicJwk.crv).toBe('Ed25519');
    expect(secrets.tenantRuntimeRegistryKeyPair.publicJwk.alg).toBe('EdDSA');
    expect(secrets.notificationPayloadKeyPair.keyId).toBe('test-key-notification-payload');
    expect(secrets.notificationPayloadKeyPair.publicJwk).toMatchObject({
      kty: 'RSA',
      use: 'enc',
      alg: 'RSA-OAEP-256',
      key_ops: ['encrypt'],
    });
    expect(secrets.notificationPayloadKeyPair.publicJwk).not.toHaveProperty('d');
    expect(secrets.notificationPayloadKeyPair.privateJwk).toMatchObject({
      kty: 'RSA',
      use: 'enc',
      alg: 'RSA-OAEP-256',
      key_ops: ['decrypt'],
    });
    expect(secrets.notificationPayloadKeyPair.privateJwk.d).toEqual(expect.any(String));
    expect(secrets.rpTokenEncryptionKey).toMatch(/^[a-f0-9]{64}$/);
    expect(secrets.piiEncryptionKey).toMatch(/^[a-f0-9]{64}$/);
    expect(secrets.objectEncryptionRootKey).toMatch(/^[a-f0-9]{64}$/);
    expect(secrets.tenantBackupWrappingKey).toMatch(/^[a-f0-9]{64}$/);
    expect(secrets.tenantBackupWrappingKey).not.toBe(secrets.objectEncryptionRootKey);
    expect(secrets.otpHmacSecret).toBeDefined();
    expect(secrets.loggingCursorHmacSecret).toBeDefined();
    expect(secrets.flowRuntimeHmacSecret).toBeDefined();
    expect(secrets.vcTransactionCodeHmacSecret).toBeDefined();
    expect(secrets.vcEvidenceHmacSecret).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(secrets.vcProfileContractHmacSecret).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(
      new Set([
        secrets.vcTransactionCodeHmacSecret,
        secrets.vcEvidenceHmacSecret,
        secrets.vcProfileContractHmacSecret,
      ]).size
    ).toBe(3);
    expect(secrets.pluginEncryptionKey).toBeDefined();
    expect(secrets.pluginMutationHmacKey).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(secrets.notificationIntentHmacKey).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(secrets.setupToken).toBeDefined();
  });
});

describe('validatePrivateKey', () => {
  it('should validate a valid RSA private key', () => {
    const keyPair = generateRsaKeyPair();

    expect(validatePrivateKey(keyPair.privateKeyPem)).toBe(true);
  });

  it('should reject invalid private key', () => {
    expect(validatePrivateKey('invalid-key')).toBe(false);
  });
});

describe('validatePublicKeyJwk', () => {
  it('should validate a valid JWK', () => {
    const keyPair = generateRsaKeyPair('test-key');

    expect(validatePublicKeyJwk(keyPair.publicKeyJwk)).toBe(true);
  });

  it('should reject JWK without required fields', () => {
    expect(validatePublicKeyJwk({ kty: 'RSA' })).toBe(false);
    expect(validatePublicKeyJwk({ kty: 'RSA', n: 'xxx', e: 'xxx' })).toBe(false);
  });

  it('should reject non-RSA JWK', () => {
    expect(validatePublicKeyJwk({ kty: 'EC', kid: 'test' })).toBe(false);
  });
});

// =============================================================================
// External Keys Storage Tests
// =============================================================================

describe('saveKeysToDirectory with external keys', () => {
  let testDir: string;

  beforeEach(() => {
    // Use project-relative directory to avoid keys.ts dangerous path validation blocking /var, /tmp
    testDir = join(
      process.cwd(),
      `.test-keys-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('should save keys to external directory when keysBaseDir is provided', async () => {
    const secrets = generateAllSecrets('ext-test-key');

    await saveKeysToDirectory(secrets, { keysBaseDir: testDir, env: 'prod' });

    const keysDir = join(testDir, AUTHRIM_KEYS_DIR, 'prod');
    expect(existsSync(join(keysDir, 'private.pem'))).toBe(true);
    expect(existsSync(join(keysDir, 'public.jwk.json'))).toBe(true);
    expect(existsSync(join(keysDir, 'metadata.json'))).toBe(true);
    expect(existsSync(join(keysDir, 'rp_token_encryption_key.txt'))).toBe(true);
    expect(existsSync(join(keysDir, 'pii_encryption_key.txt'))).toBe(true);
    expect(existsSync(join(keysDir, 'object_encryption_root_key.txt'))).toBe(true);
    expect(existsSync(join(keysDir, 'otp_hmac_secret.txt'))).toBe(true);
    expect(
      isValidTombstoneHmacKeyring(
        readFileSync(join(keysDir, 'tombstone_hmac_keyring.json'), 'utf-8')
      )
    ).toBe(true);
    expect(
      isValidInvestigationSubjectHmacKeyring(
        readFileSync(join(keysDir, 'investigation_subject_hmac_keyring.json'), 'utf-8')
      )
    ).toBe(true);
    expect(
      isValidHumanVerificationPowHmacKeyring(
        readFileSync(join(keysDir, 'human_verification_pow_hmac_keyring.json'), 'utf-8')
      )
    ).toBe(true);
    expect(
      isValidVcClaimsDigestHmacKeyring(
        readFileSync(join(keysDir, 'vc_claims_digest_hmac_keyring.json'), 'utf-8')
      )
    ).toBe(true);
    expect(existsSync(join(keysDir, 'logging_cursor_hmac_secret.txt'))).toBe(true);
    expect(existsSync(join(keysDir, 'vc_transaction_code_hmac_secret.txt'))).toBe(true);
    expect(existsSync(join(keysDir, 'vc_evidence_hmac_secret.txt'))).toBe(true);
    expect(existsSync(join(keysDir, 'vc_profile_contract_hmac_secret.txt'))).toBe(true);
    expect(existsSync(join(keysDir, 'plugin_encryption_key.txt'))).toBe(true);
    expect(existsSync(join(keysDir, 'setup_token.txt'))).toBe(true);
    expect(existsSync(join(keysDir, 'setup_machine_private.pem'))).toBe(true);
    expect(existsSync(join(keysDir, 'setup_machine_public.jwk.json'))).toBe(true);
    expect(existsSync(join(keysDir, 'admin_ui_bff_private.pem'))).toBe(true);
    expect(existsSync(join(keysDir, 'admin_ui_bff_public.jwk.json'))).toBe(true);
    expect(existsSync(join(keysDir, 'tenant_runtime_registry_signing_private.jwk.json'))).toBe(
      true
    );
    expect(existsSync(join(keysDir, 'tenant_runtime_registry_verify.jwks.json'))).toBe(true);
    expect(existsSync(join(keysDir, 'tenant_runtime_registry_signing_key_id.txt'))).toBe(true);
  });

  it('should save keys to internal directory when keysBaseDir is not provided', async () => {
    const secrets = generateAllSecrets('int-test-key');

    await saveKeysToDirectory(secrets, { baseDir: testDir, env: 'dev' });

    const keysDir = join(testDir, AUTHRIM_DIR, 'dev', 'keys');
    expect(existsSync(join(keysDir, 'private.pem'))).toBe(true);
    expect(existsSync(join(keysDir, 'metadata.json'))).toBe(true);
  }, 15_000);

  it('repairs truncated metadata on restart without changing the generated key bundle', async () => {
    const secrets = generateAllSecrets('restart-test-key');
    await saveKeysToDirectory(secrets, { keysBaseDir: testDir, env: 'prod' });
    const keysDir = join(testDir, AUTHRIM_KEYS_DIR, 'prod');
    const privateKeyBefore = readFileSync(join(keysDir, 'private.pem'), 'utf-8');
    const lookupKeyBefore = readFileSync(join(keysDir, 'lookup_hmac_key_slot_a.txt'), 'utf-8');

    // Emulate the previous writer crashing while publishing metadata.
    rmSync(join(keysDir, '.authrim-key-bundle-complete'));
    writeFileSync(join(keysDir, 'metadata.json'), '{"kid":"restart-test-key"');

    expect(keysExistForEnvironment(testDir, 'prod', testDir)).toBe(true);
    const loaded = await loadKeysFromDirectory({
      baseDir: testDir,
      env: 'prod',
      keysBaseDir: testDir,
    });

    expect(loaded.keyPair?.keyId).toBe('restart-test-key');
    expect(loaded.keyPair?.publicKeyJwk).toEqual(secrets.keyPair.publicKeyJwk);
    expect(JSON.parse(readFileSync(join(keysDir, 'metadata.json'), 'utf-8')).kid).toBe(
      'restart-test-key'
    );
    expect(existsSync(join(keysDir, '.authrim-key-bundle-complete'))).toBe(true);
    expect(readFileSync(join(keysDir, 'private.pem'), 'utf-8')).toBe(privateKeyBefore);
    expect(readFileSync(join(keysDir, 'lookup_hmac_key_slot_a.txt'), 'utf-8')).toBe(
      lookupKeyBefore
    );
    expect(
      readdirSync(join(testDir, AUTHRIM_KEYS_DIR)).some((name) => name.includes('.prod.staging-'))
    ).toBe(false);
  }, 15_000);

  it('resumes a fully staged bundle after a crash before the directory commit', async () => {
    const secrets = generateAllSecrets('staged-restart-key');
    await saveKeysToDirectory(secrets, { keysBaseDir: testDir, env: 'prod' });
    const keysParent = join(testDir, AUTHRIM_KEYS_DIR);
    const keysDir = join(keysParent, 'prod');
    const stagedDir = join(keysParent, '.prod.staging-crashed-process');
    const privateKeyBefore = readFileSync(join(keysDir, 'private.pem'), 'utf-8');
    renameSync(keysDir, stagedDir);

    expect(keysExistForEnvironment(testDir, 'prod', testDir)).toBe(true);
    const loaded = await loadKeysFromDirectory({
      baseDir: testDir,
      env: 'prod',
      keysBaseDir: testDir,
    });

    expect(loaded.keyPair?.keyId).toBe('staged-restart-key');
    expect(loaded.keyPair?.publicKeyJwk).toEqual(secrets.keyPair.publicKeyJwk);
    expect(readFileSync(join(keysDir, 'private.pem'), 'utf-8')).toBe(privateKeyBefore);
    expect(existsSync(stagedDir)).toBe(false);
  }, 15_000);

  it('atomically publishes into an empty pre-created keys directory', async () => {
    const keysDir = join(testDir, AUTHRIM_KEYS_DIR, 'prod');
    mkdirSync(keysDir, { recursive: true });

    await saveKeysToDirectory(generateAllSecrets('fresh-retry-key'), {
      keysBaseDir: testDir,
      env: 'prod',
    });

    expect(JSON.parse(readFileSync(join(keysDir, 'metadata.json'), 'utf-8')).kid).toBe(
      'fresh-retry-key'
    );
    expect(keysExistForEnvironment(testDir, 'prod', testDir)).toBe(true);
    expect(
      readdirSync(join(testDir, AUTHRIM_KEYS_DIR)).some((name) => name.includes('.prod.staging-'))
    ).toBe(false);
  }, 15_000);

  it('allows only one concurrent publisher to commit a complete bundle', async () => {
    const keysDir = join(testDir, AUTHRIM_KEYS_DIR, 'prod');
    mkdirSync(keysDir, { recursive: true });
    const first = generateAllSecrets('concurrent-key-a');
    const second = generateAllSecrets('concurrent-key-b');

    const results = await Promise.allSettled([
      saveKeysToDirectory(first, { keysBaseDir: testDir, env: 'prod' }),
      saveKeysToDirectory(second, { keysBaseDir: testDir, env: 'prod' }),
    ]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    const loaded = await loadKeysFromDirectory({
      baseDir: testDir,
      env: 'prod',
      keysBaseDir: testDir,
    });
    const winner = loaded.keyPair?.keyId === first.keyPair.keyId ? first : second;
    expect(loaded.keyPair?.keyId).toBe(winner.keyPair.keyId);
    expect(loaded.keyPair?.publicKeyJwk).toEqual(winner.keyPair.publicKeyJwk);
    expect(readFileSync(join(keysDir, 'private.pem'), 'utf-8')).toBe(winner.keyPair.privateKeyPem);
    expect(
      readdirSync(join(testDir, AUTHRIM_KEYS_DIR)).some((name) => name.includes('.prod.staging-'))
    ).toBe(false);
  }, 20_000);

  it('does not overwrite a complete existing bundle with newly generated keys', async () => {
    const original = generateAllSecrets('original-key');
    await saveKeysToDirectory(original, { keysBaseDir: testDir, env: 'prod' });
    const keysDir = join(testDir, AUTHRIM_KEYS_DIR, 'prod');
    const privateKeyBefore = readFileSync(join(keysDir, 'private.pem'), 'utf-8');
    const metadataBefore = readFileSync(join(keysDir, 'metadata.json'), 'utf-8');

    await expect(
      saveKeysToDirectory(generateAllSecrets('replacement-key'), {
        keysBaseDir: testDir,
        env: 'prod',
      })
    ).rejects.toThrow('existing_key_bundle_must_be_reused');

    expect(readFileSync(join(keysDir, 'private.pem'), 'utf-8')).toBe(privateKeyBefore);
    expect(readFileSync(join(keysDir, 'metadata.json'), 'utf-8')).toBe(metadataBefore);
  }, 20_000);

  it('fails closed instead of rotating a partial bundle with a valid base identity', async () => {
    const keysDir = join(testDir, AUTHRIM_KEYS_DIR, 'prod');
    const partialKeyPair = generateRsaKeyPair('partial-key');
    mkdirSync(keysDir, { recursive: true });
    writeFileSync(join(keysDir, 'private.pem'), partialKeyPair.privateKeyPem);
    writeFileSync(join(keysDir, 'public.jwk.json'), JSON.stringify(partialKeyPair.publicKeyJwk));
    writeFileSync(join(keysDir, 'metadata.json'), '{"kid":"partial-key"');
    const privateKeyBefore = readFileSync(join(keysDir, 'private.pem'), 'utf-8');

    await expect(
      saveKeysToDirectory(generateAllSecrets('replacement-key'), {
        keysBaseDir: testDir,
        env: 'prod',
      })
    ).rejects.toThrow('existing_key_bundle_must_be_reused');

    expect(readFileSync(join(keysDir, 'private.pem'), 'utf-8')).toBe(privateKeyBefore);
  }, 15_000);

  it('refuses to load a published bundle when any required file is missing', async () => {
    const pristineDir = join(testDir, AUTHRIM_KEYS_DIR, 'pristine');
    await saveKeysToDirectory(generateAllSecrets('required-files-key'), {
      targetDir: pristineDir,
    });
    const requiredFiles = [
      'private.pem',
      'public.jwk.json',
      'rp_token_encryption_key.txt',
      'pii_encryption_key.txt',
      'object_encryption_root_key.txt',
      'otp_hmac_secret.txt',
      'logging_cursor_hmac_secret.txt',
      'lookup_hmac_key_slot_a.txt',
      'flow_runtime_hmac_secret.txt',
      'vc_transaction_code_hmac_secret.txt',
      'vc_evidence_hmac_secret.txt',
      'vc_profile_contract_hmac_secret.txt',
      'plugin_encryption_key.txt',
      'plugin_mutation_hmac_key.txt',
      'notification_payload_decryption_jwk_slot_a.private.jwk.json',
      'notification_payload_encryption_public.jwks.json',
      'notification_intent_hmac_key.txt',
      'agent_elevation_encryption_key.txt',
      'setup_machine_private.pem',
      'setup_machine_public.jwk.json',
      'admin_ui_bff_private.pem',
      'admin_ui_bff_public.jwk.json',
      'tenant_runtime_registry_signing_private.jwk.json',
      'tenant_runtime_registry_verify.jwks.json',
      'tenant_runtime_registry_signing_key_id.txt',
      'smoke_rpc_signing_jwk_slot_a.private.jwk.json',
      'control_smoke_verify.jwks.json',
      'metadata.json',
    ];

    for (const [index, fileName] of requiredFiles.entries()) {
      const candidateDir = join(testDir, AUTHRIM_KEYS_DIR, `missing-${index}`);
      cpSync(pristineDir, candidateDir, { recursive: true });
      rmSync(join(candidateDir, fileName));
      await expect(loadKeysFromDirectory({ targetDir: candidateDir })).resolves.toEqual({});
    }
  }, 20_000);

  it('refuses mismatched main, setup, and Admin UI BFF key pairs', async () => {
    const pristineDir = join(testDir, AUTHRIM_KEYS_DIR, 'pair-pristine');
    await saveKeysToDirectory(generateAllSecrets('pair-validation-key'), {
      targetDir: pristineDir,
    });
    const mismatches = [
      {
        fileName: 'public.jwk.json',
        replacement: generateRsaKeyPair('different-main-key').publicKeyJwk,
      },
      {
        fileName: 'setup_machine_public.jwk.json',
        replacement: generateEs256KeyPair('different-setup-key').publicKeyJwk,
      },
      {
        fileName: 'admin_ui_bff_public.jwk.json',
        replacement: generateEs256KeyPair('different-admin-key').publicKeyJwk,
      },
    ];

    for (const [index, mismatch] of mismatches.entries()) {
      const candidateDir = join(testDir, AUTHRIM_KEYS_DIR, `mismatched-${index}`);
      cpSync(pristineDir, candidateDir, { recursive: true });
      writeFileSync(join(candidateDir, mismatch.fileName), JSON.stringify(mismatch.replacement));
      await expect(loadKeysFromDirectory({ targetDir: candidateDir })).resolves.toEqual({});
    }
  }, 20_000);

  it('refuses corrupted content in every required published-bundle file', async () => {
    const pristineDir = join(testDir, AUTHRIM_KEYS_DIR, 'corruption-pristine');
    await saveKeysToDirectory(generateAllSecrets('corruption-key'), {
      targetDir: pristineDir,
    });
    const requiredFiles = [
      'private.pem',
      'public.jwk.json',
      'rp_token_encryption_key.txt',
      'pii_encryption_key.txt',
      'object_encryption_root_key.txt',
      'otp_hmac_secret.txt',
      'logging_cursor_hmac_secret.txt',
      'lookup_hmac_key_slot_a.txt',
      'flow_runtime_hmac_secret.txt',
      'vc_transaction_code_hmac_secret.txt',
      'vc_evidence_hmac_secret.txt',
      'vc_profile_contract_hmac_secret.txt',
      'plugin_encryption_key.txt',
      'plugin_mutation_hmac_key.txt',
      'notification_payload_decryption_jwk_slot_a.private.jwk.json',
      'notification_payload_encryption_public.jwks.json',
      'notification_intent_hmac_key.txt',
      'agent_elevation_encryption_key.txt',
      'setup_machine_private.pem',
      'setup_machine_public.jwk.json',
      'admin_ui_bff_private.pem',
      'admin_ui_bff_public.jwk.json',
      'tenant_runtime_registry_signing_private.jwk.json',
      'tenant_runtime_registry_verify.jwks.json',
      'tenant_runtime_registry_signing_key_id.txt',
      'smoke_rpc_signing_jwk_slot_a.private.jwk.json',
      'control_smoke_verify.jwks.json',
      'metadata.json',
      '.authrim-key-bundle-complete',
    ];

    for (const [index, fileName] of requiredFiles.entries()) {
      const candidateDir = join(testDir, AUTHRIM_KEYS_DIR, `corrupt-${index}`);
      cpSync(pristineDir, candidateDir, { recursive: true });
      writeFileSync(join(candidateDir, fileName), 'corrupt');
      await expect(loadKeysFromDirectory({ targetDir: candidateDir })).resolves.toEqual({});
    }
  }, 20_000);

  it('refuses marker and metadata identities that do not match the main key', async () => {
    const pristineDir = join(testDir, AUTHRIM_KEYS_DIR, 'identity-pristine');
    await saveKeysToDirectory(generateAllSecrets('identity-key'), { targetDir: pristineDir });

    const markerMismatchDir = join(testDir, AUTHRIM_KEYS_DIR, 'marker-mismatch');
    cpSync(pristineDir, markerMismatchDir, { recursive: true });
    writeFileSync(
      join(markerMismatchDir, '.authrim-key-bundle-complete'),
      JSON.stringify({ version: 1, kid: 'another-key' })
    );
    await expect(loadKeysFromDirectory({ targetDir: markerMismatchDir })).resolves.toEqual({});

    const metadataMismatchDir = join(testDir, AUTHRIM_KEYS_DIR, 'metadata-mismatch');
    cpSync(pristineDir, metadataMismatchDir, { recursive: true });
    const metadata = JSON.parse(readFileSync(join(metadataMismatchDir, 'metadata.json'), 'utf-8'));
    metadata.kid = 'another-key';
    writeFileSync(join(metadataMismatchDir, 'metadata.json'), JSON.stringify(metadata));
    await expect(loadKeysFromDirectory({ targetDir: metadataMismatchDir })).resolves.toEqual({});
  }, 20_000);
});

describe('keysExistForEnvironment with external keys', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(
      process.cwd(),
      `.test-keys-exist-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('should detect keys in external directory', () => {
    const externalDir = join(testDir, AUTHRIM_KEYS_DIR, 'prod');
    writeValidIdentityBundle(externalDir, 'external-key');

    expect(keysExistForEnvironment(testDir, 'prod', testDir)).toBe(true);
  });

  it('should detect keys in internal directory', () => {
    const internalDir = join(testDir, AUTHRIM_DIR, 'prod', 'keys');
    writeValidIdentityBundle(internalDir, 'internal-key');

    expect(keysExistForEnvironment(testDir, 'prod')).toBe(true);
  });

  it('should detect keys in legacy directory', () => {
    const legacyDir = join(testDir, LEGACY_KEYS_DIR, 'prod');
    writeValidIdentityBundle(legacyDir, 'legacy-key');

    expect(keysExistForEnvironment(testDir, 'prod')).toBe(true);
  });

  it('should fail closed for malformed metadata without enough key material to repair', () => {
    const externalDir = join(testDir, AUTHRIM_KEYS_DIR, 'prod');
    mkdirSync(externalDir, { recursive: true });
    writeFileSync(join(externalDir, 'metadata.json'), '{"kid":');

    expect(keysExistForEnvironment(testDir, 'prod', testDir)).toBe(true);
  });

  it('should return false when no keys exist', () => {
    expect(keysExistForEnvironment(testDir, 'prod', testDir)).toBe(false);
  });
});

describe('ensureSupplementalKeyFiles', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(
      process.cwd(),
      `.test-supplemental-keys-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('keeps an existing tombstone keyring and refuses a malformed one', async () => {
    const keysDir = join(testDir, AUTHRIM_KEYS_DIR, 'prod');
    mkdirSync(keysDir, { recursive: true });
    const keyPair = generateRsaKeyPair('legacy-key');
    writeFileSync(join(keysDir, 'private.pem'), keyPair.privateKeyPem);
    writeFileSync(join(keysDir, 'public.jwk.json'), JSON.stringify(keyPair.publicKeyJwk));
    writeFileSync(join(keysDir, 'metadata.json'), JSON.stringify({ kid: 'legacy-key', files: {} }));
    // A rotated keyring: generation 2 current, generation 1 still read.
    const rotated = JSON.stringify({
      current: 2,
      keys: { '1': 'a'.repeat(43), '2': 'b'.repeat(43) },
    });
    writeFileSync(join(keysDir, 'tombstone_hmac_keyring.json'), rotated);

    const result = await ensureSupplementalKeyFiles(keysDir);

    expect(result.createdFiles).not.toContain(join(keysDir, 'tombstone_hmac_keyring.json'));
    expect(readFileSync(join(keysDir, 'tombstone_hmac_keyring.json'), 'utf-8')).toBe(rotated);

    writeFileSync(
      join(keysDir, 'tombstone_hmac_keyring.json'),
      JSON.stringify({ current: 3, keys: { '1': 'a'.repeat(43) } })
    );
    await expect(ensureSupplementalKeyFiles(keysDir)).rejects.toThrow(
      /Invalid supplemental secret: .*tombstone_hmac_keyring\.json/u
    );
  });

  it('keeps a rotated investigation keyring and refuses a malformed one', async () => {
    const keysDir = join(testDir, AUTHRIM_KEYS_DIR, 'prod');
    mkdirSync(keysDir, { recursive: true });
    const keyPair = generateRsaKeyPair('legacy-key');
    writeFileSync(join(keysDir, 'private.pem'), keyPair.privateKeyPem);
    writeFileSync(join(keysDir, 'public.jwk.json'), JSON.stringify(keyPair.publicKeyJwk));
    writeFileSync(join(keysDir, 'metadata.json'), JSON.stringify({ kid: 'legacy-key', files: {} }));
    const path = join(keysDir, 'investigation_subject_hmac_keyring.json');
    // Rotation adds a generation and makes it current; the old one is still read.
    const rotated = JSON.stringify({
      current: 2,
      keys: { '1': 'c'.repeat(43), '2': 'd'.repeat(43) },
    });
    writeFileSync(path, rotated);

    const result = await ensureSupplementalKeyFiles(keysDir);

    expect(result.createdFiles).not.toContain(path);
    expect(readFileSync(path, 'utf-8')).toBe(rotated);

    writeFileSync(path, JSON.stringify({ current: 3, keys: { '1': 'c'.repeat(43) } }));
    await expect(ensureSupplementalKeyFiles(keysDir)).rejects.toThrow(
      /Invalid supplemental secret: .*investigation_subject_hmac_keyring\.json/u
    );
  });

  it('backfills keys required by deploy-time Admin Machine Access', async () => {
    const keysDir = join(testDir, AUTHRIM_KEYS_DIR, 'prod');
    mkdirSync(keysDir, { recursive: true });
    const keyPair = generateRsaKeyPair('legacy-key');
    writeFileSync(join(keysDir, 'private.pem'), keyPair.privateKeyPem);
    writeFileSync(join(keysDir, 'public.jwk.json'), JSON.stringify(keyPair.publicKeyJwk));
    writeFileSync(join(keysDir, 'metadata.json'), JSON.stringify({ kid: 'legacy-key', files: {} }));

    const result = await ensureSupplementalKeyFiles(keysDir);

    expect(result.createdFiles).toHaveLength(29);
    expect(existsSync(join(keysDir, 'object_encryption_root_key.txt'))).toBe(true);
    expect(existsSync(join(keysDir, 'pii_encryption_key.txt'))).toBe(true);
    expect(existsSync(join(keysDir, 'vc_transaction_code_hmac_secret.txt'))).toBe(true);
    expect(existsSync(join(keysDir, 'vc_evidence_hmac_secret.txt'))).toBe(true);
    expect(existsSync(join(keysDir, 'vc_profile_contract_hmac_secret.txt'))).toBe(true);
    expect(existsSync(join(keysDir, 'otp_hmac_secret.txt'))).toBe(true);
    expect(existsSync(join(keysDir, 'logging_cursor_hmac_secret.txt'))).toBe(true);
    expect(existsSync(join(keysDir, 'lookup_hmac_key_slot_a.txt'))).toBe(true);
    // Deleted accounts' email fingerprints get their own keyring, apart from the lookup keys.
    expect(JSON.parse(readFileSync(join(keysDir, 'tombstone_hmac_keyring.json'), 'utf-8'))).toEqual(
      { current: 1, keys: { '1': expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u) } }
    );
    // Failed sign-in attempts' subject hashes get a keyring of the same shape.
    expect(
      JSON.parse(readFileSync(join(keysDir, 'investigation_subject_hmac_keyring.json'), 'utf-8'))
    ).toEqual({ current: 1, keys: { '1': expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u) } });
    // The lite Login UI's proof of work gets a keyring of the same shape (32-byte keys).
    expect(
      JSON.parse(readFileSync(join(keysDir, 'human_verification_pow_hmac_keyring.json'), 'utf-8'))
    ).toEqual({ current: 1, keys: { '1': expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u) } });
    // The end-user identity credential's claims digest gets a keyring of the same shape.
    expect(
      JSON.parse(readFileSync(join(keysDir, 'vc_claims_digest_hmac_keyring.json'), 'utf-8'))
    ).toEqual({ current: 1, keys: { '1': expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u) } });
    expect(existsSync(join(keysDir, 'flow_runtime_hmac_secret.txt'))).toBe(true);
    expect(existsSync(join(keysDir, 'plugin_encryption_key.txt'))).toBe(true);
    expect(existsSync(join(keysDir, 'plugin_mutation_hmac_key.txt'))).toBe(true);
    expect(
      existsSync(join(keysDir, 'notification_payload_decryption_jwk_slot_a.private.jwk.json'))
    ).toBe(true);
    expect(
      existsSync(join(keysDir, 'notification_payload_decryption_jwk_slot_b.private.jwk.json'))
    ).toBe(false);
    expect(existsSync(join(keysDir, 'notification_payload_encryption_public.jwks.json'))).toBe(
      true
    );
    expect(existsSync(join(keysDir, 'notification_intent_hmac_key.txt'))).toBe(true);
    expect(existsSync(join(keysDir, 'agent_elevation_encryption_key.txt'))).toBe(true);
    expect(existsSync(join(keysDir, 'setup_machine_private.pem'))).toBe(true);
    expect(existsSync(join(keysDir, 'setup_machine_public.jwk.json'))).toBe(true);
    expect(existsSync(join(keysDir, 'admin_ui_bff_private.pem'))).toBe(true);
    expect(existsSync(join(keysDir, 'admin_ui_bff_public.jwk.json'))).toBe(true);
    expect(existsSync(join(keysDir, 'tenant_runtime_registry_signing_private.jwk.json'))).toBe(
      true
    );
    expect(existsSync(join(keysDir, 'tenant_runtime_registry_verify.jwks.json'))).toBe(true);
    expect(existsSync(join(keysDir, 'tenant_runtime_registry_signing_key_id.txt'))).toBe(true);
    expect(existsSync(join(keysDir, 'smoke_rpc_signing_jwk_slot_a.private.jwk.json'))).toBe(true);
    expect(existsSync(join(keysDir, 'smoke_rpc_signing_jwk_slot_b.private.jwk.json'))).toBe(false);
    expect(existsSync(join(keysDir, 'control_smoke_verify.jwks.json'))).toBe(true);

    const setupJwk = JSON.parse(
      readFileSync(join(keysDir, 'setup_machine_public.jwk.json'), 'utf-8')
    );
    const adminUiBffJwk = JSON.parse(
      readFileSync(join(keysDir, 'admin_ui_bff_public.jwk.json'), 'utf-8')
    );
    const tenantRuntimeRegistryJwks = JSON.parse(
      readFileSync(join(keysDir, 'tenant_runtime_registry_verify.jwks.json'), 'utf-8')
    );
    const controlSmokePrivateJwk = JSON.parse(
      readFileSync(join(keysDir, 'smoke_rpc_signing_jwk_slot_a.private.jwk.json'), 'utf-8')
    );
    const controlSmokePublicJwks = JSON.parse(
      readFileSync(join(keysDir, 'control_smoke_verify.jwks.json'), 'utf-8')
    );
    const notificationPayloadPrivateJwk = JSON.parse(
      readFileSync(
        join(keysDir, 'notification_payload_decryption_jwk_slot_a.private.jwk.json'),
        'utf-8'
      )
    );
    const notificationPayloadPublicJwks = JSON.parse(
      readFileSync(join(keysDir, 'notification_payload_encryption_public.jwks.json'), 'utf-8')
    );
    expect(controlSmokePrivateJwk).toMatchObject({
      kty: 'OKP',
      crv: 'Ed25519',
      kid: 'legacy-key-control-smoke',
    });
    expect(controlSmokePrivateJwk.d).toEqual(expect.any(String));
    expect(controlSmokePublicJwks.keys).toHaveLength(1);
    expect(controlSmokePublicJwks.keys[0]).not.toHaveProperty('d');
    expect(notificationPayloadPrivateJwk).toMatchObject({
      kid: 'legacy-key-notification-payload',
      kty: 'RSA',
      alg: 'RSA-OAEP-256',
      key_ops: ['decrypt'],
    });
    expect(notificationPayloadPrivateJwk.d).toEqual(expect.any(String));
    expect(notificationPayloadPublicJwks.keys).toHaveLength(1);
    expect(notificationPayloadPublicJwks.keys[0]).toMatchObject({
      kid: 'legacy-key-notification-payload',
      kty: 'RSA',
      alg: 'RSA-OAEP-256',
      key_ops: ['encrypt'],
    });
    expect(notificationPayloadPublicJwks.keys[0]).not.toHaveProperty('d');
    const tenantRuntimeRegistryKeyId = readFileSync(
      join(keysDir, 'tenant_runtime_registry_signing_key_id.txt'),
      'utf-8'
    );
    expect(setupJwk.kid).toBe('legacy-key-setup');
    expect(setupJwk.alg).toBe('ES256');
    expect(adminUiBffJwk.kid).toBe('legacy-key-admin-ui-bff');
    expect(adminUiBffJwk.alg).toBe('ES256');
    expect(tenantRuntimeRegistryKeyId).toBe('legacy-key-tenant-runtime-registry');
    expect(tenantRuntimeRegistryJwks.keys[0]).toEqual(
      expect.objectContaining({
        kid: 'legacy-key-tenant-runtime-registry',
        kty: 'OKP',
        crv: 'Ed25519',
        alg: 'EdDSA',
      })
    );

    const staleMetadata = JSON.parse(readFileSync(join(keysDir, 'metadata.json'), 'utf-8'));
    delete staleMetadata.files.vcEvidenceHmacSecret;
    delete staleMetadata.files.vcProfileContractHmacSecret;
    writeFileSync(join(keysDir, 'metadata.json'), JSON.stringify(staleMetadata));
    const notificationPayloadSlotB = generateRsaOaepJwkKeyPair(
      'legacy-key-notification-payload-previous',
      2048
    );
    writeFileSync(
      join(keysDir, 'notification_payload_decryption_jwk_slot_b.private.jwk.json'),
      JSON.stringify(notificationPayloadSlotB.privateJwk)
    );
    writeFileSync(
      join(keysDir, 'notification_payload_encryption_public.jwks.json'),
      JSON.stringify({
        keys: [notificationPayloadPublicJwks.keys[0], notificationPayloadSlotB.publicJwk],
      })
    );

    const secondResult = await ensureSupplementalKeyFiles(keysDir);
    expect(secondResult.createdFiles).toHaveLength(0);
    const repairedMetadata = JSON.parse(readFileSync(join(keysDir, 'metadata.json'), 'utf-8'));
    expect(repairedMetadata.files.vcEvidenceHmacSecret).toContain('vc_evidence_hmac_secret.txt');
    expect(repairedMetadata.files.vcProfileContractHmacSecret).toContain(
      'vc_profile_contract_hmac_secret.txt'
    );
  });

  it('backfills the backup wrapping key once, keeps it private, and rejects corrupt existing keys', async () => {
    const keysDir = join(testDir, AUTHRIM_KEYS_DIR, 'backup');
    const secrets = generateAllSecrets('backup-fixture');
    await saveKeysToDirectory(secrets, { targetDir: keysDir });
    const file = join(keysDir, 'tenant_backup_wrapping_key.txt');
    expect(readFileSync(file, 'utf-8')).toBe(secrets.tenantBackupWrappingKey);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    rmSync(file);
    const metadataPath = join(keysDir, 'metadata.json');
    const oldMetadata = JSON.parse(readFileSync(metadataPath, 'utf-8'));
    delete oldMetadata.files.tenantBackupWrappingKey;
    writeFileSync(metadataPath, JSON.stringify(oldMetadata));
    expect((await loadKeysFromDirectory(keysDir)).keyPair?.keyId).toBe('backup-fixture');
    const first = await ensureSupplementalKeyFiles(keysDir);
    expect(first.createdFiles).toContain(file);
    const saved = readFileSync(file, 'utf-8');
    expect(saved).toMatch(/^[a-f0-9]{64}$/);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    await ensureSupplementalKeyFiles(keysDir);
    expect(readFileSync(file, 'utf-8')).toBe(saved);
    writeFileSync(file, 'truncated');
    await expect(ensureSupplementalKeyFiles(keysDir)).rejects.toThrow(
      'Invalid supplemental secret'
    );
    expect(readFileSync(file, 'utf-8')).toBe('truncated');
  });

  it('removes legacy static secret files and metadata references', async () => {
    const keysDir = join(testDir, AUTHRIM_KEYS_DIR, 'prod');
    mkdirSync(keysDir, { recursive: true });
    const keyPair = generateRsaKeyPair('legacy-key');
    writeFileSync(join(keysDir, 'private.pem'), keyPair.privateKeyPem);
    writeFileSync(join(keysDir, 'public.jwk.json'), JSON.stringify(keyPair.publicKeyJwk));
    for (const fileName of [
      'admin_api_secret.txt',
      'key_manager_secret.txt',
      'version_manager_secret.txt',
    ]) {
      writeFileSync(join(keysDir, fileName), 'legacy-secret');
    }
    writeFileSync(
      join(keysDir, 'metadata.json'),
      JSON.stringify({
        kid: 'legacy-key',
        files: {
          adminApiSecret: 'admin_api_secret.txt',
          keyManagerSecret: 'key_manager_secret.txt',
          versionManagerSecret: 'version_manager_secret.txt',
        },
      })
    );

    await ensureSupplementalKeyFiles(keysDir);

    expect(existsSync(join(keysDir, 'admin_api_secret.txt'))).toBe(false);
    expect(existsSync(join(keysDir, 'key_manager_secret.txt'))).toBe(false);
    expect(existsSync(join(keysDir, 'version_manager_secret.txt'))).toBe(false);
    const metadata = JSON.parse(readFileSync(join(keysDir, 'metadata.json'), 'utf-8'));
    expect(metadata.files).not.toHaveProperty('adminApiSecret');
    expect(metadata.files).not.toHaveProperty('keyManagerSecret');
    expect(metadata.files).not.toHaveProperty('versionManagerSecret');
  });

  it('does not create deploy-only setup credentials for a focused Worker deploy', async () => {
    const keysDir = join(testDir, AUTHRIM_KEYS_DIR, 'prod');
    mkdirSync(keysDir, { recursive: true });

    const result = await ensureSupplementalKeyFiles(keysDir, {
      includeSetupMachineKeyPair: false,
    });

    expect(result.createdFiles).not.toContain(join(keysDir, 'setup_machine_private.pem'));
    expect(existsSync(join(keysDir, 'setup_machine_private.pem'))).toBe(false);
    expect(existsSync(join(keysDir, 'setup_machine_public.jwk.json'))).toBe(false);
    expect(existsSync(join(keysDir, 'admin_ui_bff_private.pem'))).toBe(true);
  });

  it('rejects partial supplemental machine key pairs', async () => {
    const keysDir = join(testDir, AUTHRIM_KEYS_DIR, 'prod');
    mkdirSync(keysDir, { recursive: true });
    writeFileSync(join(keysDir, 'setup_machine_private.pem'), 'partial');

    await expect(ensureSupplementalKeyFiles(keysDir)).rejects.toThrow(
      /Incomplete machine key pair/
    );
  });

  it('rejects partial tenant runtime registry key sets', async () => {
    const keysDir = join(testDir, AUTHRIM_KEYS_DIR, 'prod');
    mkdirSync(keysDir, { recursive: true });
    writeFileSync(join(keysDir, 'tenant_runtime_registry_signing_private.jwk.json'), '{}');

    await expect(ensureSupplementalKeyFiles(keysDir)).rejects.toThrow(
      /Incomplete tenant runtime registry key set/
    );
  });

  it('rejects mismatched existing notification payload key material', async () => {
    const keysDir = join(testDir, AUTHRIM_KEYS_DIR, 'prod');
    mkdirSync(keysDir, { recursive: true });
    const privatePair = generateRsaOaepJwkKeyPair('notification-key-a', 2048);
    const publicPair = generateRsaOaepJwkKeyPair('notification-key-a', 2048);
    writeFileSync(
      join(keysDir, 'notification_payload_decryption_jwk_slot_a.private.jwk.json'),
      JSON.stringify(privatePair.privateJwk)
    );
    writeFileSync(
      join(keysDir, 'notification_payload_encryption_public.jwks.json'),
      JSON.stringify({ keys: [publicPair.publicJwk] })
    );

    await expect(ensureSupplementalKeyFiles(keysDir)).rejects.toThrow(
      'Invalid notification payload key set'
    );
  });

  it('converges after interruption at every supplemental multi-file key-set boundary', async () => {
    const keysDir = join(testDir, AUTHRIM_KEYS_DIR, 'crash-recovery');
    await saveKeysToDirectory(generateAllSecrets('supplemental-crash-key'), {
      targetDir: keysDir,
    });
    const interruptedFiles = [
      'setup_machine_public.jwk.json',
      'admin_ui_bff_public.jwk.json',
      'notification_payload_encryption_public.jwks.json',
      'tenant_runtime_registry_verify.jwks.json',
      'tenant_runtime_registry_signing_key_id.txt',
      'control_smoke_verify.jwks.json',
    ];
    for (const fileName of interruptedFiles) rmSync(join(keysDir, fileName));

    const recovered = await ensureSupplementalKeyFiles(keysDir);
    for (const fileName of interruptedFiles) {
      expect(existsSync(join(keysDir, fileName))).toBe(true);
      expect(recovered.createdFiles).toContain(join(keysDir, fileName));
    }
    await expect(loadKeysFromDirectory({ targetDir: keysDir })).resolves.toMatchObject({
      keyPair: { keyId: 'supplemental-crash-key' },
    });

    const retried = await ensureSupplementalKeyFiles(keysDir);
    expect(retried.createdFiles).toEqual([]);
  }, 20_000);

  it('fails closed for public-only supplemental key sets', async () => {
    const cases = [
      {
        name: 'machine',
        files: {
          'setup_machine_public.jwk.json': JSON.stringify(
            generateEs256KeyPair('public-only-machine').publicKeyJwk
          ),
        },
      },
      {
        name: 'notification',
        files: {
          'notification_payload_encryption_public.jwks.json': JSON.stringify({
            keys: [generateRsaOaepJwkKeyPair('public-only-notification').publicJwk],
          }),
        },
      },
      {
        name: 'runtime',
        files: {
          'tenant_runtime_registry_verify.jwks.json': JSON.stringify({
            keys: [generateEd25519JwkKeyPair('public-only-runtime').publicJwk],
          }),
        },
      },
      {
        name: 'smoke',
        files: {
          'control_smoke_verify.jwks.json': JSON.stringify({
            keys: [generateEd25519JwkKeyPair('public-only-smoke').publicJwk],
          }),
        },
      },
    ];

    for (const item of cases) {
      const keysDir = join(testDir, AUTHRIM_KEYS_DIR, `public-only-${item.name}`);
      mkdirSync(keysDir, { recursive: true });
      for (const [fileName, value] of Object.entries(item.files)) {
        writeFileSync(join(keysDir, fileName), value);
      }
      await expect(ensureSupplementalKeyFiles(keysDir)).rejects.toThrow(/Incomplete/);
    }
  }, 20_000);

  it('fails closed for mismatched runtime and smoke key sets', async () => {
    for (const kind of ['runtime', 'smoke'] as const) {
      const keysDir = join(testDir, AUTHRIM_KEYS_DIR, `mismatched-${kind}`);
      mkdirSync(keysDir, { recursive: true });
      const privatePair = generateEd25519JwkKeyPair(`mismatched-${kind}`);
      const publicPair = generateEd25519JwkKeyPair(`mismatched-${kind}`);
      const privateName =
        kind === 'runtime'
          ? 'tenant_runtime_registry_signing_private.jwk.json'
          : 'smoke_rpc_signing_jwk_slot_a.private.jwk.json';
      const publicName =
        kind === 'runtime'
          ? 'tenant_runtime_registry_verify.jwks.json'
          : 'control_smoke_verify.jwks.json';
      writeFileSync(join(keysDir, privateName), JSON.stringify(privatePair.privateJwk));
      writeFileSync(join(keysDir, publicName), JSON.stringify({ keys: [publicPair.publicJwk] }));
      if (kind === 'runtime') {
        writeFileSync(
          join(keysDir, 'tenant_runtime_registry_signing_key_id.txt'),
          privatePair.keyId
        );
      }
      await expect(ensureSupplementalKeyFiles(keysDir)).rejects.toThrow(/Mismatched/);
    }
  }, 20_000);

  it('fails closed instead of accepting a truncated supplemental secret', async () => {
    const keysDir = join(testDir, AUTHRIM_KEYS_DIR, 'truncated-secret');
    mkdirSync(keysDir, { recursive: true });
    writeFileSync(join(keysDir, 'otp_hmac_secret.txt'), 'truncated');

    await expect(ensureSupplementalKeyFiles(keysDir)).rejects.toThrow(
      'Invalid supplemental secret'
    );
  });
});

describe('generateWranglerSecretCommands', () => {
  it('includes PUBLIC_JWK_JSON upload command', () => {
    const secrets = generateAllSecrets('test-key');
    const commands = generateWranglerSecretCommands(secrets, '/tmp/keys', 'dev');

    expect(commands).toContain(
      'cat /tmp/keys/public.jwk.json | wrangler secret put PUBLIC_JWK_JSON --env dev'
    );
    expect(commands).toContain(
      'echo -n "$(cat /tmp/keys/object_encryption_root_key.txt)" | wrangler secret put OBJECT_ENCRYPTION_ROOT_KEY --env dev'
    );
    expect(commands).toContain(
      'echo -n "$(cat /tmp/keys/pii_encryption_key.txt)" | wrangler secret put PII_ENCRYPTION_KEY --env dev'
    );
    expect(commands).toContain(
      'echo -n "$(cat /tmp/keys/otp_hmac_secret.txt)" | wrangler secret put OTP_HMAC_SECRET --env dev'
    );
    expect(commands).toContain(
      'echo -n "$(cat /tmp/keys/logging_cursor_hmac_secret.txt)" | wrangler secret put LOGGING_CURSOR_HMAC_SECRET --env dev'
    );
    expect(commands).toContain(
      'echo -n "$(cat /tmp/keys/flow_runtime_hmac_secret.txt)" | wrangler secret put FLOW_RUNTIME_HMAC_SECRET --env dev'
    );
    expect(commands).toContain(
      'echo -n "$(cat /tmp/keys/vc_evidence_hmac_secret.txt)" | wrangler secret put VC_EVIDENCE_HMAC_SECRET --env dev'
    );
    expect(commands).toContain(
      'echo -n "$(cat /tmp/keys/vc_profile_contract_hmac_secret.txt)" | wrangler secret put VC_PROFILE_CONTRACT_HMAC_SECRET --env dev'
    );
    expect(commands).toContain(
      'echo -n "$(cat /tmp/keys/plugin_encryption_key.txt)" | wrangler secret put PLUGIN_ENCRYPTION_KEY --env dev'
    );
  });
});

describe('isValidHumanVerificationPowHmacKeyring', () => {
  const key = (fill: number) => Buffer.alloc(32, fill).toString('base64url');
  it('accepts what ar-auth accepts', () => {
    expect(isValidHumanVerificationPowHmacKeyring(generateHumanVerificationPowHmacKeyring())).toBe(
      true
    );
    expect(
      isValidHumanVerificationPowHmacKeyring(
        JSON.stringify({ current: '2', keys: { '1': key(1), '2': key(2) } })
      )
    ).toBe(true);
  });

  it.each([
    JSON.stringify({ current: 1, keys: { '1': Buffer.alloc(31).toString('base64url') } }),
    JSON.stringify({ current: 1, keys: { '1': Buffer.alloc(48).toString('base64url') } }),
    JSON.stringify({
      current: 1,
      keys: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [String(i + 1), key(i)])),
    }),
    JSON.stringify({ current: 3, keys: { '1': key(1) } }),
    JSON.stringify({ current: 1, keys: { '1': key(1) }, extra: 1 }),
    'not json',
  ])('refuses %s', (value) => {
    expect(isValidHumanVerificationPowHmacKeyring(value)).toBe(false);
  });
});

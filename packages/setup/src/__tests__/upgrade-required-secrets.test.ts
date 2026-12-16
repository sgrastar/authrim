import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertDistributedSecretValues,
  assertRequiredWorkerSecrets,
  findMissingRequiredWorkerSecrets,
  loadDeploySecretsFromKeys,
  lookupHmacDeployOptions,
  lookupHmacSlotsFromKeyState,
  REQUIRED_WORKER_SECRET_KINDS,
  requiredWorkerSecretNames,
  type DeployOptions,
} from '../core/deploy.js';
import { getSecretNamesForWorker } from '../core/secrets.js';

const bound = (...names: string[]) => vi.fn(async () => new Set(names));

describe('secrets a Worker cannot serve without', () => {
  it('requires the Lookup HMAC slots Control resolves with on Async', () => {
    expect(REQUIRED_WORKER_SECRET_KINDS['ar-async']).toEqual(['lookup_hmac']);
    expect(getSecretNamesForWorker('ar-async')).toEqual(
      expect.arrayContaining(['LOOKUP_HMAC_KEY_SLOT_A', 'LOOKUP_HMAC_KEY_SLOT_B'])
    );
    expect(requiredWorkerSecretNames('ar-async', ['B'])).toEqual({
      all: ['LOOKUP_HMAC_KEY_SLOT_B'],
      anyOf: [],
    });
    expect(requiredWorkerSecretNames('ar-async', ['B', 'A'])).toEqual({
      all: ['LOOKUP_HMAC_KEY_SLOT_B', 'LOOKUP_HMAC_KEY_SLOT_A'],
      anyOf: [],
    });
    expect(requiredWorkerSecretNames('ar-async', undefined)).toEqual({
      all: [],
      anyOf: [['LOOKUP_HMAC_KEY_SLOT_A', 'LOOKUP_HMAC_KEY_SLOT_B']],
    });
    expect(requiredWorkerSecretNames('ar-discovery', ['A'])).toEqual({ all: [], anyOf: [] });
  });

  it('requires the Lookup HMAC slots and the token keys on the policy service', async () => {
    expect(requiredWorkerSecretNames('ar-policy', ['B', 'A'])).toEqual({
      all: [
        'LOOKUP_HMAC_KEY_SLOT_B',
        'LOOKUP_HMAC_KEY_SLOT_A',
        'OBJECT_ENCRYPTION_ROOT_KEY',
        'PUBLIC_JWK_JSON',
      ],
      anyOf: [],
    });
    expect(requiredWorkerSecretNames('ar-policy', undefined)).toEqual({
      all: ['OBJECT_ENCRYPTION_ROOT_KEY', 'PUBLIC_JWK_JSON'],
      anyOf: [['LOOKUP_HMAC_KEY_SLOT_A', 'LOOKUP_HMAC_KEY_SLOT_B']],
    });
    for (const name of [
      'LOOKUP_HMAC_KEY_SLOT_A',
      'LOOKUP_HMAC_KEY_SLOT_B',
      'OBJECT_ENCRYPTION_ROOT_KEY',
      'PUBLIC_JWK_JSON',
    ]) {
      expect(getSecretNamesForWorker('ar-policy')).toContain(name);
    }
    // An update (with or without distributing secrets) refuses a policy Worker missing one.
    await expect(
      findMissingRequiredWorkerSecrets(
        { secrets: {}, existingComponents: ['ar-policy'], lookupHmacSlots: ['B'] },
        ['ar-policy'],
        bound('LOOKUP_HMAC_KEY_SLOT_B', 'PUBLIC_JWK_JSON')
      )
    ).resolves.toEqual([{ component: 'ar-policy', secret: 'OBJECT_ENCRYPTION_ROOT_KEY' }]);
    await expect(
      findMissingRequiredWorkerSecrets(
        {
          secrets: { OBJECT_ENCRYPTION_ROOT_KEY: 'k' },
          existingComponents: ['ar-policy'],
          lookupHmacSlots: ['B'],
        },
        ['ar-policy'],
        bound('LOOKUP_HMAC_KEY_SLOT_B', 'PUBLIC_JWK_JSON')
      )
    ).resolves.toEqual([]);
  });

  it("reads the slots and fingerprints from Control's published key state", () => {
    expect(lookupHmacSlotsFromKeyState(undefined)).toBeUndefined();
    expect(lookupHmacSlotsFromKeyState({ activeSlot: 'B' })).toEqual(['B']);
    expect(lookupHmacDeployOptions(undefined)).toEqual({});
    expect(
      lookupHmacDeployOptions({
        activeSlot: 'B',
        activeFingerprint: 'fb',
        previousSlot: 'A',
        previousFingerprint: 'fa',
      })
    ).toEqual({ lookupHmacSlots: ['B', 'A'], lookupHmacFingerprints: { B: 'fb', A: 'fa' } });
  });

  it('refuses an existing Worker that holds only the slot Control is not using', async () => {
    await expect(
      findMissingRequiredWorkerSecrets(
        { secrets: {}, existingComponents: ['ar-async'], lookupHmacSlots: ['B'] },
        ['ar-async'],
        bound('LOOKUP_HMAC_KEY_SLOT_A')
      )
    ).resolves.toEqual([{ component: 'ar-async', secret: 'LOOKUP_HMAC_KEY_SLOT_B' }]);
  });

  it('accepts an existing Worker that holds the slot Control uses, whichever it is', async () => {
    await expect(
      findMissingRequiredWorkerSecrets(
        { secrets: {}, existingComponents: ['ar-async'], lookupHmacSlots: ['B'] },
        ['ar-async'],
        bound('LOOKUP_HMAC_KEY_SLOT_B')
      )
    ).resolves.toEqual([]);
  });

  it('requires both slots during a rotation', async () => {
    await expect(
      findMissingRequiredWorkerSecrets(
        { secrets: {}, existingComponents: ['ar-async'], lookupHmacSlots: ['B', 'A'] },
        ['ar-async'],
        bound('LOOKUP_HMAC_KEY_SLOT_B')
      )
    ).resolves.toEqual([{ component: 'ar-async', secret: 'LOOKUP_HMAC_KEY_SLOT_A' }]);
  });

  it('distributes from the keys directory without asking the Worker', async () => {
    const list = bound();

    await expect(
      findMissingRequiredWorkerSecrets(
        {
          secrets: { LOOKUP_HMAC_KEY_SLOT_A: 'key-a' },
          existingComponents: ['ar-async'],
          lookupHmacSlots: ['A'],
        },
        ['ar-async'],
        list
      )
    ).resolves.toEqual([]);
    expect(list).not.toHaveBeenCalled();
  });

  it('refuses a new Worker that does not receive the secret now (it can hold none yet)', async () => {
    const list = bound('LOOKUP_HMAC_KEY_SLOT_A');

    await expect(
      findMissingRequiredWorkerSecrets(
        { secrets: {}, existingComponents: [], lookupHmacSlots: ['A'] },
        ['ar-async'],
        list
      )
    ).resolves.toEqual([{ component: 'ar-async', secret: 'LOOKUP_HMAC_KEY_SLOT_A' }]);
    expect(list).not.toHaveBeenCalled();
  });

  it('accepts either slot only for a Worker deployed before Control exists', async () => {
    await expect(
      findMissingRequiredWorkerSecrets(
        { secrets: { LOOKUP_HMAC_KEY_SLOT_B: 'key-b' }, existingComponents: [] },
        ['ar-async'],
        bound()
      )
    ).resolves.toEqual([]);
    await expect(
      findMissingRequiredWorkerSecrets(
        { secrets: {}, existingComponents: [] },
        ['ar-async'],
        bound()
      )
    ).resolves.toEqual([
      { component: 'ar-async', secret: 'LOOKUP_HMAC_KEY_SLOT_A|LOOKUP_HMAC_KEY_SLOT_B' },
    ]);
  });

  it("stops an existing Worker's deploy when Control's key state is unknown", async () => {
    await expect(
      findMissingRequiredWorkerSecrets(
        { secrets: {}, existingComponents: ['ar-async'] },
        ['ar-async'],
        bound('LOOKUP_HMAC_KEY_SLOT_A', 'LOOKUP_HMAC_KEY_SLOT_B')
      )
    ).resolves.toEqual([{ component: 'ar-async', secret: 'lookup_hmac_slots_unknown' }]);
  });

  it('stops a deploy (skip-secrets distributes nothing) before anything is deployed', async () => {
    const options: DeployOptions = {
      env: 'test',
      rootDir: '/nonexistent',
      secrets: {},
      existingComponents: ['ar-async'],
      lookupHmacSlots: ['A'],
      listWorkerSecretNames: bound(),
    };

    await expect(assertRequiredWorkerSecrets(options, ['ar-async'])).rejects.toThrow(
      'required_worker_secrets_missing:ar-async.LOOKUP_HMAC_KEY_SLOT_A'
    );
  });

  describe('distributed key values', () => {
    const key = `${'k'.repeat(43)}=`;
    const fingerprint = createHash('sha256').update(key).digest('hex');

    it('refuses a blank value, which would replace a working secret with nothing', () => {
      expect(() =>
        assertDistributedSecretValues({ secrets: { LOOKUP_HMAC_KEY_SLOT_B: ' \n' } }, ['ar-async'])
      ).toThrow('deploy_secret_value_blank:LOOKUP_HMAC_KEY_SLOT_B');
    });

    it('refuses a Lookup HMAC key that is not the one Control uses for the slot', () => {
      expect(() =>
        assertDistributedSecretValues(
          {
            secrets: { LOOKUP_HMAC_KEY_SLOT_B: `${'z'.repeat(43)}=` },
            lookupHmacFingerprints: { B: fingerprint },
          },
          ['ar-async']
        )
      ).toThrow('deploy_secret_value_mismatch:LOOKUP_HMAC_KEY_SLOT_B');
      expect(() =>
        assertDistributedSecretValues(
          {
            secrets: { LOOKUP_HMAC_KEY_SLOT_B: 'short' },
            lookupHmacFingerprints: { B: fingerprint },
          },
          ['ar-async']
        )
      ).toThrow('deploy_secret_value_invalid:LOOKUP_HMAC_KEY_SLOT_B');
    });

    it('accepts the key Control uses for the slot', () => {
      expect(() =>
        assertDistributedSecretValues(
          { secrets: { LOOKUP_HMAC_KEY_SLOT_B: key }, lookupHmacFingerprints: { B: fingerprint } },
          ['ar-async']
        )
      ).not.toThrow();
    });

    it('hashes the value exactly as distributed: a key with a trailing newline would break the runtime', () => {
      // The runtime hashes the secret as the Worker holds it, newline included, so a value that
      // only matches Control's fingerprint once trimmed must not be distributed as is.
      expect(() =>
        assertDistributedSecretValues(
          {
            secrets: { LOOKUP_HMAC_KEY_SLOT_B: `${key}\n` },
            lookupHmacFingerprints: { B: fingerprint },
          },
          ['ar-async']
        )
      ).toThrow('deploy_secret_value_mismatch:LOOKUP_HMAC_KEY_SLOT_B');
    });

    it('distributes a key file that ends in a newline without it, matching Control and the runtime', async () => {
      const keysDir = await mkdtemp(join(tmpdir(), 'authrim-newline-key-'));
      await writeFile(join(keysDir, 'lookup_hmac_key_slot_b.txt'), `  ${key}\r\n`);
      await writeFile(join(keysDir, 'object_encryption_root_key.txt'), 'root-key\n');

      const secrets = await loadDeploySecretsFromKeys(keysDir, ['ar-async']);

      expect(secrets.LOOKUP_HMAC_KEY_SLOT_B).toBe(key);
      expect(() =>
        assertDistributedSecretValues({ secrets, lookupHmacFingerprints: { B: fingerprint } }, [
          'ar-async',
        ])
      ).not.toThrow();
      // Other secrets are distributed exactly as stored.
      expect(secrets.OBJECT_ENCRYPTION_ROOT_KEY).toBe('root-key\n');
    });

    it('refuses an explicit but blank key file when loading the keys directory', async () => {
      const keysDir = await mkdtemp(join(tmpdir(), 'authrim-blank-key-'));
      await writeFile(join(keysDir, 'lookup_hmac_key_slot_b.txt'), '  \n');

      await expect(loadDeploySecretsFromKeys(keysDir, ['ar-async'])).rejects.toThrow(
        'deploy_secret_file_blank:lookup_hmac_key_slot_b.txt'
      );
    });
  });

  it('runs the check in the shared deploy path and before the first update deploy', async () => {
    const deploy = await readFile(new URL('../core/deploy.ts', import.meta.url), 'utf-8');
    const deployAll = deploy.slice(deploy.indexOf('export async function deployAll('));
    const sharedCheck = deployAll.indexOf('await assertRequiredWorkerSecrets(options, components)');
    expect(sharedCheck).toBeGreaterThan(0);
    expect(sharedCheck).toBeLessThan(
      deployAll.indexOf('resolveDeploymentStrategy(options, components)')
    );

    const update = await readFile(new URL('../cli/commands/update.ts', import.meta.url), 'utf-8');
    // Built per stage (ar-control alone ahead of the handoff, then the whole update), always
    // before the deployAll that uses the options.
    const check = update.indexOf(
      'await assertRequiredWorkerSecrets(deployOptions, [...components])'
    );
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(update.indexOf('await deployAll('));
    expect(update).toContain('...lookupHmacDeployOptions(workingLock.controlKeyState?.lookupHmac)');

    const deployCommand = await readFile(
      new URL('../cli/commands/deploy.ts', import.meta.url),
      'utf-8'
    );
    expect(deployCommand).toContain(
      '...lookupHmacDeployOptions(currentLock.controlKeyState?.lookupHmac)'
    );

    // The single-component upgrade and the Web update and component deploys read Control fresh.
    const upgrade = await readFile(new URL('../index.ts', import.meta.url), 'utf-8');
    expect(upgrade).toContain(
      'resolveDeployLookupHmacState({ lock: upgradeLock, environmentId: env })'
    );
    const web = await readFile(new URL('../web/api.ts', import.meta.url), 'utf-8');
    expect(web.split('await resolveDeployLookupHmacState(').length - 1).toBe(2);
  });
});

describe('a regenerated claims-digest keyring', () => {
  const NAME = 'VC_CLAIMS_DIGEST_HMAC_KEYRING';
  const FILE = 'vc_claims_digest_hmac_keyring.json';
  const made: string[] = [];
  afterEach(async () => {
    for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  async function keysDirectory(): Promise<string> {
    const dir = await mkdtemp(join(process.cwd(), '.test-keys-keyring-guard-'));
    made.push(dir);
    return dir;
  }
  /** One setup run: ensure the supplemental files, then load the secrets a deploy distributes. */
  async function run(keysDir: string) {
    const { ensureSupplementalKeyFiles } = await import('../core/keys.js');
    const result = await ensureSupplementalKeyFiles(keysDir);
    const secrets = await loadDeploySecretsFromKeys(keysDir, ['ar-vc']);
    return { created: result.createdFiles, secrets };
  }
  const deploy = (
    secrets: Record<string, string>,
    held: string[] | null,
    extra: Partial<DeployOptions> = {}
  ) =>
    assertRequiredWorkerSecrets(
      {
        env: 'prod',
        rootDir: '/tmp/none',
        secrets,
        existingComponents: held === null ? [] : ['ar-vc'],
        lookupHmacSlots: ['A'],
        onProgress: vi.fn(),
        listWorkerSecretNames: async () => new Set(held ?? []),
        ...extra,
      } as unknown as DeployOptions,
      ['ar-vc']
    ).catch((error: Error) => {
      // Other required secrets may be missing in this fixture; only the keyring guard matters.
      if (error.message.startsWith('vc_claims_digest_keyring')) throw error;
    });
  const marker = (dir: string) => join(dir, `${FILE}.unconfirmed`);
  const exists = (path: string) =>
    readFile(path, 'utf8').then(
      () => true,
      () => false
    );

  it('generated in run A, deployed in run B: stops although run B did not generate it', async () => {
    const dir = await keysDirectory();
    const a = await run(dir); // run A: e.g. --skip-secrets, nothing deployed
    expect(a.created).toContain(join(dir, FILE));
    expect(await exists(marker(dir))).toBe(true);
    const b = await run(dir); // run B: a fresh process finds the file, creates nothing
    expect(b.created).toEqual([]);
    await expect(deploy(b.secrets, [NAME])).rejects.toThrow(
      'vc_claims_digest_keyring_regenerated:ar-vc'
    );
    // Never deleted: the file and the marker are both still there.
    expect(await exists(join(dir, FILE))).toBe(true);
    expect(await exists(marker(dir))).toBe(true);
  });

  it('the first deploy (no Worker holds the secret) goes through and confirms the keyring', async () => {
    const dir = await keysDirectory();
    const { secrets } = await run(dir);
    await deploy(secrets, []);
    expect(await exists(marker(dir))).toBe(false);
    // The next deploy, with a Worker now holding it, is a normal update.
    const next = await run(dir);
    await deploy(next.secrets, [NAME]);
    expect(await exists(join(dir, FILE))).toBe(true);
  });

  it('a Worker that does not exist yet does not hold anything: first distribution', async () => {
    const dir = await keysDirectory();
    const { secrets } = await run(dir);
    await deploy(secrets, null);
    expect(await exists(marker(dir))).toBe(false);
  });

  it('a normal update with an existing confirmed file is not stopped', async () => {
    const dir = await keysDirectory();
    await run(dir);
    await rm(marker(dir)); // confirmed earlier
    const { secrets } = await run(dir);
    await deploy(secrets, [NAME]);
  });

  it('an operator who restored the original file: the stale marker is removed, deploy proceeds', async () => {
    const dir = await keysDirectory();
    await run(dir);
    const original = JSON.stringify({ current: 1, keys: { '1': 'o'.repeat(43) } });
    await writeFile(join(dir, FILE), original);
    const { secrets } = await run(dir);
    expect(secrets[NAME]).toBe(original);
    expect(await exists(marker(dir))).toBe(false);
    await deploy(secrets, [NAME]);
    expect(await readFile(join(dir, FILE), 'utf8')).toBe(original);
  });

  it('rotation as setup does it today (keys added to the file by hand) is not stopped', async () => {
    const dir = await keysDirectory();
    await run(dir);
    await rm(marker(dir)); // confirmed
    const current = JSON.parse(await readFile(join(dir, FILE), 'utf8')) as {
      current: number;
      keys: Record<string, string>;
    };
    current.keys['2'] = 'r'.repeat(43);
    current.current = 2;
    await writeFile(join(dir, FILE), JSON.stringify(current));
    const { secrets } = await run(dir);
    await deploy(secrets, [NAME]);
    expect(JSON.parse(await readFile(join(dir, FILE), 'utf8')).current).toBe(2);
  });

  it('two environments: one environment guard hit never touches the other', async () => {
    const a = await keysDirectory();
    const b = await keysDirectory();
    const runA = await run(a); // generated, not yet deployed
    const runB = await run(b);
    // B's deploy is a first distribution; A's marker and file are untouched.
    await deploy(runB.secrets, []);
    expect(await exists(marker(b))).toBe(false);
    expect(await exists(marker(a))).toBe(true);
    // A's deploy meets a Worker that holds the secret: refused, A's file stays, B's is untouched.
    await expect(deploy(runA.secrets, [NAME])).rejects.toThrow(
      'vc_claims_digest_keyring_regenerated'
    );
    expect(await exists(join(a, FILE))).toBe(true);
    expect(await exists(join(b, FILE))).toBe(true);
  });

  it('does not stop a deploy that does not distribute the keyring', async () => {
    const dir = await keysDirectory();
    await run(dir);
    await deploy({}, [NAME]);
    expect(await exists(marker(dir))).toBe(true);
  });

  it('needs to know which Workers exist before it clears the marker', async () => {
    const dir = await keysDirectory();
    const { secrets } = await run(dir);
    await expect(
      deploy(secrets, [], { existingComponents: undefined } as Partial<DeployOptions>)
    ).rejects.toThrow('vc_claims_digest_keyring_worker_inventory_required');
    expect(await exists(marker(dir))).toBe(true);
  });

  it('names the Workers that hold it, among existing Workers that take the secret', async () => {
    const { findClaimsDigestKeyringHolders } = await import('../core/deploy.js');
    const list = async (component: string) => new Set(component === 'ar-vc' ? [NAME] : ['OTHER']);
    expect(
      await findClaimsDigestKeyringHolders(
        { existingComponents: ['ar-vc', 'ar-management', 'ar-router'] },
        list as never
      )
    ).toEqual(['ar-vc']);
    expect(await findClaimsDigestKeyringHolders({ existingComponents: [] }, list as never)).toEqual(
      []
    );
  });
});

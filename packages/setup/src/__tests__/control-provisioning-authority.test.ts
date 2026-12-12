import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import {
  isTokenlessPendingControlProvisioningAuthority,
  readControlProvisioningAuthority,
  writeControlProvisioningAuthority,
} from '../core/control-provisioning-authority.js';

const ROOT_DIR = fileURLToPath(new URL('../../../../', import.meta.url));
const CHILD_TOKENS = [
  {
    resourceClass: 'd1' as const,
    tokenId: '1'.repeat(32),
    tokenName: 'authrim-test-control-d1',
    secretName: 'CLOUDFLARE_D1_API_TOKEN',
    tokenFingerprint: 'a'.repeat(64),
  },
  {
    resourceClass: 'workers' as const,
    tokenId: '2'.repeat(32),
    tokenName: 'authrim-test-control-workers',
    secretName: 'CLOUDFLARE_WORKERS_API_TOKEN',
    tokenFingerprint: 'b'.repeat(64),
  },
] as const;
const SECRET_GENERATION = {
  deploymentId: 'deployment:test-123',
  versionId: 'version:test-456',
} as const;
function applyControlBaseline(database: DatabaseSync): void {
  for (const sql of readCurrentStreamSql(resolve(ROOT_DIR, 'migrations/control/d1'))) {
    database.exec(sql);
  }
  database.exec('PRAGMA foreign_keys = ON');
}

describe('Control provisioning authority setup projection', () => {
  it('allows pending cancellation only before any child-token ownership is recorded', () => {
    const base = {
      environmentId: 'test',
      capabilityCheckedAt: null,
      tokenManagement: 'none' as const,
      bootstrapPhase: 'none' as const,
      bootstrapTokenOwnership: 'none' as const,
      bootstrapTokenId: null,
      bootstrapTokenFingerprint: null,
      childTokens: [],
      secretGeneration: null,
      updatedAt: 123,
    };
    expect(
      isTokenlessPendingControlProvisioningAuthority({
        ...base,
        automaticProvisioningEnabled: true,
        tokenOwnership: 'none',
        capabilityState: 'pending',
      })
    ).toBe(true);
    for (const authority of [
      null,
      {
        ...base,
        automaticProvisioningEnabled: false,
        tokenOwnership: 'none' as const,
        capabilityState: 'disabled' as const,
      },
      {
        ...base,
        automaticProvisioningEnabled: true,
        tokenOwnership: 'user' as const,
        capabilityState: 'ready' as const,
      },
      {
        ...base,
        automaticProvisioningEnabled: true,
        tokenOwnership: 'account' as const,
        capabilityState: 'blocked' as const,
      },
      {
        ...base,
        automaticProvisioningEnabled: true,
        tokenOwnership: 'none' as const,
        tokenManagement: 'setup' as const,
        capabilityState: 'pending' as const,
      },
      {
        ...base,
        automaticProvisioningEnabled: true,
        tokenOwnership: 'none' as const,
        capabilityState: 'pending' as const,
        tokenManagement: 'setup' as const,
        bootstrapPhase: 'pending_revocation' as const,
        bootstrapTokenOwnership: 'account' as const,
        bootstrapTokenId: '1'.repeat(32),
        bootstrapTokenFingerprint: '2'.repeat(64),
        childTokens: [],
      },
    ]) {
      expect(isTokenlessPendingControlProvisioningAuthority(authority)).toBe(false);
    }
  });

  it('writes and reflects ready ownership evidence without raw token material', async () => {
    const execute = vi.fn(async () => ({ success: true, stdout: '' }));
    const query = vi.fn(async () => [
      {
        environment_id: 'test',
        automatic_provisioning_enabled: 1,
        provisioning_token_ownership: 'account' as const,
        provisioning_token_management: 'setup' as const,
        provisioning_capability_state: 'ready' as const,
        provisioning_capability_checked_at: 123,
        provisioning_authority_json: JSON.stringify({
          bootstrapPhase: 'none',
          bootstrapTokenOwnership: 'none',
          bootstrapTokenId: null,
          bootstrapTokenFingerprint: null,
          childTokens: CHILD_TOKENS,
          secretGenerationDeploymentId: SECRET_GENERATION.deploymentId,
          secretGenerationVersionId: SECRET_GENERATION.versionId,
        }),
        updated_at: 123,
      },
    ]);
    await expect(
      writeControlProvisioningAuthority({
        controlDatabaseName: 'test-authrim-control-db',
        environmentId: 'test',
        automaticProvisioningEnabled: true,
        tokenOwnership: 'account',
        tokenManagement: 'setup',
        capabilityState: 'ready',
        childTokens: CHILD_TOKENS,
        secretGeneration: SECRET_GENERATION,
        now: 123,
        execute,
        query,
      })
    ).resolves.toMatchObject({
      capabilityState: 'ready',
      tokenOwnership: 'account',
      tokenManagement: 'setup',
      childTokens: CHILD_TOKENS,
      secretGeneration: SECRET_GENERATION,
    });
    const sql = execute.mock.calls[0]?.[1] ?? '';
    expect(sql).toContain('UPDATE control_environments');
    expect(sql).not.toContain('control_environment_provisioning_authority');
    expect(sql).not.toMatch(/token[_ ]?value|bearer|private[_ ]?key/iu);
  });

  it('rejects child-token labels or secret bindings that do not match their resource class', async () => {
    const base = {
      controlDatabaseName: 'test-authrim-control-db',
      environmentId: 'test',
      automaticProvisioningEnabled: true,
      tokenOwnership: 'account' as const,
      tokenManagement: 'setup' as const,
      capabilityState: 'ready' as const,
      secretGeneration: SECRET_GENERATION,
    };
    await expect(
      writeControlProvisioningAuthority({
        ...base,
        childTokens: [
          { ...CHILD_TOKENS[0], secretName: 'CLOUDFLARE_WORKERS_API_TOKEN' },
          CHILD_TOKENS[1],
        ],
      })
    ).rejects.toThrow('control_provisioning_authority_bootstrap_metadata_invalid');
    await expect(
      writeControlProvisioningAuthority({
        ...base,
        childTokens: [{ ...CHILD_TOKENS[0], tokenName: 'invalid name' }, CHILD_TOKENS[1]],
      })
    ).rejects.toThrow('control_provisioning_authority_bootstrap_metadata_invalid');
  });

  it('records OFF only as disabled with no token ownership', async () => {
    const execute = vi.fn(async () => ({ success: true, stdout: '' }));
    const query = vi.fn(async () => [
      {
        environment_id: 'test',
        automatic_provisioning_enabled: 0,
        provisioning_token_ownership: 'none' as const,
        provisioning_capability_state: 'disabled' as const,
        provisioning_capability_checked_at: 123,
        updated_at: 123,
      },
    ]);
    await expect(
      writeControlProvisioningAuthority({
        controlDatabaseName: 'test-authrim-control-db',
        environmentId: 'test',
        automaticProvisioningEnabled: false,
        tokenOwnership: 'none',
        capabilityState: 'disabled',
        now: 123,
        execute,
        query,
      })
    ).resolves.toMatchObject({ automaticProvisioningEnabled: false });
    await expect(
      writeControlProvisioningAuthority({
        controlDatabaseName: 'test-authrim-control-db',
        environmentId: 'test',
        automaticProvisioningEnabled: false,
        tokenOwnership: 'user',
        capabilityState: 'disabled',
        execute,
        query,
      })
    ).rejects.toThrow('control_provisioning_authority_state_invalid');
  });

  it('keeps pending authority tokenless until child secrets are registered', async () => {
    const execute = vi.fn(async () => ({ success: true, stdout: '' }));
    const query = vi.fn(async () => [
      {
        environment_id: 'test',
        automatic_provisioning_enabled: 1,
        provisioning_token_ownership: 'none' as const,
        provisioning_capability_state: 'pending' as const,
        provisioning_capability_checked_at: null,
        updated_at: 123,
      },
    ]);
    await expect(
      writeControlProvisioningAuthority({
        controlDatabaseName: 'test-authrim-control-db',
        environmentId: 'test',
        automaticProvisioningEnabled: true,
        tokenOwnership: 'none',
        capabilityState: 'pending',
        now: 123,
        execute,
        query,
      })
    ).resolves.toMatchObject({ tokenOwnership: 'none', capabilityState: 'pending' });
    await expect(
      writeControlProvisioningAuthority({
        controlDatabaseName: 'test-authrim-control-db',
        environmentId: 'test',
        automaticProvisioningEnabled: true,
        tokenOwnership: 'user',
        capabilityState: 'pending',
        execute,
        query,
      })
    ).rejects.toThrow('control_provisioning_authority_state_invalid');
  });

  it('returns null when no environment authority exists', async () => {
    await expect(
      readControlProvisioningAuthority({
        controlDatabaseName: 'test-authrim-control-db',
        environmentId: 'test',
        query: vi.fn(async () => []),
      })
    ).resolves.toBeNull();
  });

  it('reads the legacy authority projection before the cutover migration is applied', async () => {
    const query = vi
      .fn()
      .mockRejectedValueOnce(new Error('no such column: provisioning_authority_json'))
      .mockResolvedValueOnce([
        {
          environment_id: 'test',
          automatic_provisioning_enabled: 1,
          provisioning_token_ownership: 'account',
          provisioning_capability_state: 'ready',
          provisioning_capability_checked_at: 100,
          updated_at: 100,
        },
      ]);
    await expect(
      readControlProvisioningAuthority({
        controlDatabaseName: 'test-authrim-control-db',
        environmentId: 'test',
        query,
      })
    ).resolves.toMatchObject({
      capabilityState: 'ready',
      bootstrapPhase: 'none',
      bootstrapTokenOwnership: 'none',
      childTokens: [],
      secretGeneration: null,
    });
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('parses authority rows without child token fingerprints when secretGeneration is absent', async () => {
    const legacyChildTokens = CHILD_TOKENS.map(
      ({ tokenFingerprint: _fingerprint, ...token }) => token
    );
    const query = vi.fn().mockResolvedValueOnce([
      {
        environment_id: 'test',
        automatic_provisioning_enabled: 1,
        provisioning_token_ownership: 'none',
        provisioning_token_management: 'setup',
        provisioning_capability_state: 'pending',
        provisioning_capability_checked_at: null,
        provisioning_authority_json: JSON.stringify({
          bootstrapPhase: 'pending_revocation',
          bootstrapTokenOwnership: 'account',
          bootstrapTokenId: 'f'.repeat(32),
          bootstrapTokenFingerprint: 'e'.repeat(64),
          childTokens: legacyChildTokens,
        }),
        updated_at: 100,
      },
    ]);

    await expect(
      readControlProvisioningAuthority({
        controlDatabaseName: 'test-authrim-control-db',
        environmentId: 'test',
        query,
      })
    ).resolves.toMatchObject({
      capabilityState: 'pending',
      bootstrapPhase: 'pending_revocation',
      bootstrapTokenOwnership: 'account',
      childTokens: legacyChildTokens.map((token) => ({ ...token, tokenFingerprint: null })),
      secretGeneration: null,
    });
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('rejects reflected receipt or child-fingerprint drift', async () => {
    const execute = vi.fn(async () => ({ success: true, stdout: '' }));
    const baseAuthority = {
      bootstrapPhase: 'none',
      bootstrapTokenOwnership: 'none',
      bootstrapTokenId: null,
      bootstrapTokenFingerprint: null,
      childTokens: CHILD_TOKENS,
      secretGenerationDeploymentId: SECRET_GENERATION.deploymentId,
      secretGenerationVersionId: SECRET_GENERATION.versionId,
    };
    const reflectedRow = {
      environment_id: 'test',
      automatic_provisioning_enabled: 1,
      provisioning_token_ownership: 'account' as const,
      provisioning_token_management: 'setup' as const,
      provisioning_capability_state: 'ready' as const,
      provisioning_capability_checked_at: 123,
      provisioning_authority_json: JSON.stringify(baseAuthority),
      updated_at: 123,
    };
    for (const query of [
      vi.fn(async () => [
        {
          ...reflectedRow,
          provisioning_authority_json: JSON.stringify({
            ...baseAuthority,
            secretGenerationVersionId: 'version:other',
          }),
        },
      ]),
      vi.fn(async () => [
        {
          ...reflectedRow,
          provisioning_authority_json: JSON.stringify({
            ...baseAuthority,
            childTokens: [
              { ...CHILD_TOKENS[0], tokenFingerprint: '9'.repeat(64) },
              CHILD_TOKENS[1],
            ],
          }),
        },
      ]),
      vi.fn(async () => [
        {
          ...reflectedRow,
          provisioning_token_management: 'operator',
        },
      ]),
    ]) {
      await expect(
        writeControlProvisioningAuthority({
          controlDatabaseName: 'control-db',
          environmentId: 'test',
          automaticProvisioningEnabled: true,
          tokenOwnership: 'account',
          tokenManagement: 'setup',
          capabilityState: 'ready',
          childTokens: CHILD_TOKENS,
          secretGeneration: SECRET_GENERATION,
          now: 123,
          execute,
          query,
        })
      ).rejects.toThrow('control_provisioning_authority_reflection_failed');
    }
  });

  it('rejects every missing required child-token field on write and read in cutover and ready states', async () => {
    const requiredFields = [
      'resourceClass',
      'tokenId',
      'tokenName',
      'secretName',
      'tokenFingerprint',
    ] as const;

    for (const state of ['pending-cutover', 'ready'] as const) {
      for (const field of requiredFields) {
        const malformedFirst = { ...CHILD_TOKENS[0] } as Record<string, unknown>;
        delete malformedFirst[field];
        const malformedTokens = [
          malformedFirst as unknown as (typeof CHILD_TOKENS)[number],
          CHILD_TOKENS[1],
        ];
        await expect(
          writeControlProvisioningAuthority({
            controlDatabaseName: 'control-db',
            environmentId: 'test',
            automaticProvisioningEnabled: true,
            tokenOwnership: state === 'ready' ? 'account' : 'none',
            tokenManagement: 'setup',
            capabilityState: state === 'ready' ? 'ready' : 'pending',
            ...(state === 'pending-cutover'
              ? {
                  bootstrapPhase: 'pending_revocation' as const,
                  bootstrapTokenOwnership: 'account' as const,
                  bootstrapTokenId: 'f'.repeat(32),
                  bootstrapTokenFingerprint: 'e'.repeat(64),
                }
              : {}),
            childTokens: malformedTokens,
            secretGeneration: SECRET_GENERATION,
          })
        ).rejects.toThrow('control_provisioning_authority_bootstrap_metadata_invalid');

        await expect(
          readControlProvisioningAuthority({
            controlDatabaseName: 'control-db',
            environmentId: 'test',
            query: vi.fn(async () => [
              {
                environment_id: 'test',
                automatic_provisioning_enabled: 1,
                provisioning_token_ownership: state === 'ready' ? 'account' : 'none',
                provisioning_token_management: 'setup',
                provisioning_capability_state: state === 'ready' ? 'ready' : 'pending',
                provisioning_capability_checked_at: state === 'ready' ? 100 : null,
                provisioning_authority_json: JSON.stringify({
                  bootstrapPhase: state === 'ready' ? 'none' : 'pending_revocation',
                  bootstrapTokenOwnership: state === 'ready' ? 'none' : 'account',
                  bootstrapTokenId: state === 'ready' ? null : 'f'.repeat(32),
                  bootstrapTokenFingerprint: state === 'ready' ? null : 'e'.repeat(64),
                  childTokens: malformedTokens,
                  secretGenerationDeploymentId: SECRET_GENERATION.deploymentId,
                  secretGenerationVersionId: SECRET_GENERATION.versionId,
                }),
                updated_at: 100,
              },
            ]),
          })
        ).rejects.toThrow('control_provisioning_authority_bootstrap_metadata_invalid');
      }
    }
  });

  it('reads and updates the authoritative control_environments schema', async () => {
    const database = new DatabaseSync(':memory:');
    try {
      applyControlBaseline(database);
      database.exec(`
        INSERT INTO control_environments (
          environment_id, environment_name, issuer, lifecycle_state, created_at, updated_at
        ) VALUES ('test', 'test', 'urn:authrim:control:test', 'active', 1, 1)
      `);
      const execute = async (_databaseName: string, sql: string) => {
        database.exec(sql);
        return { success: true, stdout: '' };
      };
      const query = async <T extends Record<string, unknown>>(_databaseName: string, sql: string) =>
        database.prepare(sql).all() as T[];

      await expect(
        writeControlProvisioningAuthority({
          controlDatabaseName: 'control-db',
          environmentId: 'test',
          automaticProvisioningEnabled: true,
          tokenOwnership: 'none',
          capabilityState: 'pending',
          now: 100,
          execute,
          query,
        })
      ).resolves.toMatchObject({ capabilityState: 'pending', tokenOwnership: 'none' });
      await expect(
        writeControlProvisioningAuthority({
          controlDatabaseName: 'control-db',
          environmentId: 'test',
          automaticProvisioningEnabled: true,
          tokenOwnership: 'account',
          tokenManagement: 'setup',
          capabilityState: 'ready',
          now: 101,
          execute,
          query,
        })
      ).rejects.toThrow('control_provisioning_authority_state_invalid');
      await expect(
        readControlProvisioningAuthority({
          controlDatabaseName: 'control-db',
          environmentId: 'test',
          query,
        })
      ).resolves.toMatchObject({ automaticProvisioningEnabled: true });
      await expect(
        writeControlProvisioningAuthority({
          controlDatabaseName: 'control-db',
          environmentId: 'test',
          automaticProvisioningEnabled: true,
          tokenOwnership: 'none',
          tokenManagement: 'operator',
          capabilityState: 'pending',
          bootstrapPhase: 'pending_revocation',
          bootstrapTokenOwnership: 'account',
          bootstrapTokenId: 'f'.repeat(32),
          bootstrapTokenFingerprint: 'e'.repeat(64),
          childTokens: CHILD_TOKENS,
          secretGeneration: SECRET_GENERATION,
          now: 102,
          execute,
          query,
        })
      ).rejects.toThrow('control_provisioning_authority_state_invalid');
      await expect(
        writeControlProvisioningAuthority({
          controlDatabaseName: 'control-db',
          environmentId: 'test',
          automaticProvisioningEnabled: true,
          tokenOwnership: 'none',
          capabilityState: 'pending',
          tokenManagement: 'setup',
          bootstrapPhase: 'pending_revocation',
          bootstrapTokenOwnership: 'account',
          bootstrapTokenId: 'f'.repeat(32),
          bootstrapTokenFingerprint: 'e'.repeat(64),
          childTokens: CHILD_TOKENS,
          secretGeneration: SECRET_GENERATION,
          now: 102,
          execute,
          query,
        })
      ).resolves.toMatchObject({
        capabilityState: 'pending',
        bootstrapPhase: 'pending_revocation',
        bootstrapTokenOwnership: 'account',
        childTokens: CHILD_TOKENS,
        secretGeneration: SECRET_GENERATION,
      });
      await expect(
        writeControlProvisioningAuthority({
          controlDatabaseName: 'control-db',
          environmentId: 'test',
          automaticProvisioningEnabled: true,
          tokenOwnership: 'none',
          capabilityState: 'pending',
          tokenManagement: 'setup',
          bootstrapPhase: 'cutover_verified',
          bootstrapTokenOwnership: 'account',
          bootstrapTokenId: 'f'.repeat(32),
          bootstrapTokenFingerprint: 'e'.repeat(64),
          childTokens: CHILD_TOKENS,
          secretGeneration: SECRET_GENERATION,
          now: 103,
          execute,
          query,
        })
      ).resolves.toMatchObject({
        capabilityState: 'pending',
        bootstrapPhase: 'cutover_verified',
        childTokens: CHILD_TOKENS,
        secretGeneration: SECRET_GENERATION,
      });
      await expect(
        writeControlProvisioningAuthority({
          controlDatabaseName: 'control-db',
          environmentId: 'test',
          automaticProvisioningEnabled: true,
          tokenOwnership: 'account',
          tokenManagement: 'setup',
          capabilityState: 'ready',
          childTokens: CHILD_TOKENS,
          secretGeneration: SECRET_GENERATION,
          now: 104,
          execute,
          query,
        })
      ).resolves.toMatchObject({
        capabilityState: 'ready',
        bootstrapPhase: 'none',
        bootstrapTokenId: null,
        bootstrapTokenFingerprint: null,
        tokenManagement: 'setup',
        childTokens: CHILD_TOKENS,
        secretGeneration: SECRET_GENERATION,
      });
      await expect(
        writeControlProvisioningAuthority({
          controlDatabaseName: 'control-db',
          environmentId: 'test',
          automaticProvisioningEnabled: true,
          tokenOwnership: 'account',
          tokenManagement: 'operator',
          capabilityState: 'ready',
          childTokens: CHILD_TOKENS,
          secretGeneration: SECRET_GENERATION,
          now: 105,
          execute,
          query,
        })
      ).resolves.toMatchObject({ capabilityState: 'ready', tokenManagement: 'operator' });
      expect(() =>
        database.exec(
          "UPDATE control_environments SET provisioning_token_ownership = 'user' WHERE environment_id = 'test'"
        )
      ).toThrow();
      expect(() =>
        database.exec(
          "UPDATE control_environments SET provisioning_authority_json = 'not-json' WHERE environment_id = 'test'"
        )
      ).toThrow();
      expect(() =>
        database.exec(
          "UPDATE control_environments SET provisioning_authority_json = '[]' WHERE environment_id = 'test'"
        )
      ).toThrow();
    } finally {
      database.close();
    }
  });
});

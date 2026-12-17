import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '../../db/adapter';
import type { Env } from '../../types/env';
import type { ClientMetadata } from '../../types/oidc';

const mockApplyOIDCIdentityMapping = vi.hoisted(() => vi.fn());

vi.mock('../oidc-identity-mapping', async () => ({
  ...(await vi.importActual<typeof import('../oidc-identity-mapping')>('../oidc-identity-mapping')),
  applyOIDCIdentityMapping: mockApplyOIDCIdentityMapping,
}));

import {
  OIDCIdentityMappingRuntimeError,
  type ApplyOIDCIdentityMappingInput,
} from '../oidc-identity-mapping';
import { openSubjectReference } from '../subject-reference';
import * as failureRecording from '../identity-mapping-failures';
import {
  enforceIDTokenAttributeRelease,
  IDTokenSubjectReferenceUnavailableError,
  idTokenGrantClaims,
  issuedSubjectClaims,
  mapIDTokenClaims,
  releaseIDTokenClaims,
  type IDTokenReleaseContext,
} from '../oidc-id-token-release';

const ROOT_KEY = 'cd'.repeat(32);

const securityRegressionIt =
  process.env.AUTHRIM_SECURITY_REGRESSION_SUITE === 'true' ? it : it.skip;

function context(env: Partial<Env> = { OBJECT_ENCRYPTION_ROOT_KEY: ROOT_KEY }) {
  const log = { warn: vi.fn(), error: vi.fn() };
  const loadUserAttributes = vi.fn(async (_userId: string, _names: readonly string[]) => ({
    preferred_username: 'alice',
  }));
  const ctx: IDTokenReleaseContext = {
    env: env as Env,
    adapter: {} as DatabaseAdapter,
    tenantId: 'tenant-a',
    clientId: 'client-a',
    clientMetadata: {
      client_id: 'client-a',
      sector_identifier_uri: 'https://sector.example.com/uris.json',
      identity_mapping: { fieldMappingSetId: 'set-1' },
    } as unknown as ClientMetadata,
    loadUserAttributes,
    log,
  };
  return { ctx, log, loadUserAttributes };
}

const baseClaims = {
  iss: 'https://op.example.com',
  sub: 'user-1',
  aud: 'client-a',
  nonce: 'n',
  at_hash: 'ah',
};

describe('ID token release', () => {
  beforeEach(() => {
    mockApplyOIDCIdentityMapping.mockReset();
  });

  describe('mapIDTokenClaims', () => {
    it('schedules once with scalar coordinates and preserves failures if the scheduler throws', async () => {
      const scheduled = vi
        .spyOn(failureRecording, 'scheduleIdentityMappingFailure')
        .mockImplementation(() => {
          throw new Error('scheduler unavailable');
        });
      try {
        const { ctx } = context();
        mockApplyOIDCIdentityMapping.mockImplementation(
          async (input: ApplyOIDCIdentityMappingInput) => {
            if (input.failureContext)
              Object.assign(input.failureContext, {
                code: 'set_inactive',
                tier: 'tenant_default',
                setId: 'set-a',
              });
            throw new OIDCIdentityMappingRuntimeError('private-error-canary', {
              code: 'policy.missing_identity_mapping_binding',
            });
          }
        );
        const result = await mapIDTokenClaims(ctx, {
          ...baseClaims,
          email: 'private-value-canary',
        });
        expect(result).toMatchObject({
          ok: false,
          failure: { status: 400, error: 'invalid_client' },
        });
        expect(scheduled).toHaveBeenCalledExactlyOnceWith({
          env: ctx.env,
          tenantId: 'tenant-a',
          clientId: 'client-a',
          failure: { code: 'set_inactive', tier: 'tenant_default', setId: 'set-a' },
          waitUntil: undefined,
        });
        expect(JSON.stringify(scheduled.mock.calls.map(([input]) => input.failure))).not.toMatch(
          /private|claims|user|selector|trace/
        );
      } finally {
        scheduled.mockRestore();
      }
    });

    it('never schedules mapping failure accounting for success, consent refusal or a subject-reference failure', async () => {
      const scheduled = vi.spyOn(failureRecording, 'scheduleIdentityMappingFailure');
      try {
        const { ctx } = context({});
        mockApplyOIDCIdentityMapping.mockResolvedValue({
          claims: { ...baseClaims, sub: 'pairwise' },
          binding: null,
        });
        expect(await mapIDTokenClaims(ctx, baseClaims)).toMatchObject({ ok: true });
        expect(
          await releaseIDTokenClaims(ctx, {
            claims: baseClaims,
            grant: { userId: 'user-1', consentGeneration: 1, releaseApproval: ['*'] },
          })
        ).toMatchObject({ ok: false, failure: { kind: 'subject_reference_unavailable' } });
        // A required claim the grant's approval does not cover refuses the ID token.
        mockApplyOIDCIdentityMapping.mockResolvedValue({
          claims: { ...baseClaims, sub: 'user-1', email: 'a@example.com' },
          binding: null,
        });
        expect(
          await releaseIDTokenClaims(ctx, {
            claims: baseClaims,
            grant: { userId: 'user-1', consentGeneration: 1, releaseApproval: [] },
          })
        ).toMatchObject({ ok: false, failure: { kind: 'consent_required' } });
        expect(scheduled).not.toHaveBeenCalled();
      } finally {
        scheduled.mockRestore();
      }
    });
    it("passes the app's subject type to the mapping (a pairwise app's sub is always pairwise)", async () => {
      const { ctx } = context();
      ctx.clientMetadata = { ...ctx.clientMetadata, subject_type: 'pairwise' };
      mockApplyOIDCIdentityMapping.mockResolvedValue({
        claims: { ...baseClaims, sub: 'pairwise' },
        binding: null,
      });

      await mapIDTokenClaims(ctx, baseClaims, ['openid']);

      expect(mockApplyOIDCIdentityMapping).toHaveBeenCalledWith(
        expect.objectContaining({ subjectType: 'pairwise' })
      );
    });

    it("applies the app's identity mapping for the ID token surface", async () => {
      const { ctx, loadUserAttributes } = context();
      mockApplyOIDCIdentityMapping.mockResolvedValue({
        claims: { ...baseClaims, sub: 'pairwise' },
        binding: null,
      });

      const result = await mapIDTokenClaims(ctx, baseClaims, ['openid']);

      expect(result).toEqual({
        ok: true,
        claims: { ...baseClaims, sub: 'pairwise' },
        optional: new Set(),
      });
      expect(mockApplyOIDCIdentityMapping).toHaveBeenCalledWith({
        adapter: ctx.adapter,
        env: ctx.env,
        tenantId: 'tenant-a',
        clientId: 'client-a',
        failureContext: {},
        subjectType: 'public',
        sectorIdentifier: 'https://sector.example.com/uris.json',
        selector: { fieldMappingSetId: 'set-1' },
        destinationSurface: 'id_token',
        grantedScopes: ['openid'],
        claims: baseClaims,
        sourceAttributes: expect.any(Function),
        releaseOptionalOut: expect.any(Set) as unknown,
      });
      // The user's attributes are the mapping's source, loaded for the user, and only on demand.
      expect(loadUserAttributes).not.toHaveBeenCalled();
      const { sourceAttributes } = mockApplyOIDCIdentityMapping.mock.calls[0][0] as {
        sourceAttributes: (names: string[]) => Promise<unknown>;
      };
      await expect(sourceAttributes(['preferred_username', 'employee_id'])).resolves.toEqual({
        preferred_username: 'alice',
      });
      // The names the mapping reads go to the loader, which reads only the standard ones.
      expect(loadUserAttributes).toHaveBeenCalledWith('user-1', [
        'preferred_username',
        'employee_id',
      ]);
    });

    it('tells the mapping which claims the endpoint authorized and that the ID token is the only carrier', async () => {
      const { ctx } = context();
      mockApplyOIDCIdentityMapping.mockResolvedValue({ claims: baseClaims, binding: null });

      await mapIDTokenClaims(ctx, baseClaims, ['openid'], {
        authorizedByRequest: true,
        userInfoClaims: true,
      });

      expect(mockApplyOIDCIdentityMapping).toHaveBeenCalledWith(
        expect.objectContaining({
          destinationSurface: 'id_token',
          claimsAuthorizedByRequest: true,
          userInfoClaimsInIdToken: true,
        })
      );
    });

    it('reports a mapping the configuration makes unusable as invalid_client', async () => {
      const { ctx, log } = context();
      mockApplyOIDCIdentityMapping.mockRejectedValue(
        new OIDCIdentityMappingRuntimeError('reserved', {
          code: 'policy.identity_mapping_reserved_subject',
        })
      );

      const result = await mapIDTokenClaims(ctx, baseClaims);

      expect(result).toMatchObject({
        ok: false,
        failure: { kind: 'invalid_mapping', error: 'invalid_client', status: 400 },
      });
      expect(log.error).toHaveBeenCalled();
    });

    it('reports an unexpected failure as server_error', async () => {
      const { ctx } = context();
      mockApplyOIDCIdentityMapping.mockRejectedValue(new Error('db down'));

      await expect(mapIDTokenClaims(ctx, baseClaims)).resolves.toMatchObject({
        ok: false,
        failure: { kind: 'mapping_failed', error: 'server_error', status: 500 },
      });
    });
  });

  describe('enforceIDTokenAttributeRelease', () => {
    const claims = { ...baseClaims, sub: 'pairwise', name: 'Alice', email: 'a@example.com' };

    it('releases the claims the approval covers and leaves out unapproved optional ones', () => {
      const { ctx } = context();
      expect(enforceIDTokenAttributeRelease(ctx, ['name'], claims, new Set(['email']))).toEqual({
        ok: true,
        claims: { ...baseClaims, sub: 'pairwise', name: 'Alice' },
      });
    });

    it('refuses the ID token when a required claim is not approved', () => {
      const { ctx } = context();
      expect(enforceIDTokenAttributeRelease(ctx, ['name'], claims, new Set())).toMatchObject({
        ok: false,
        failure: { error: 'consent_required', status: 400 },
      });
    });

    it('releases only protocol claims for a grant without an approval', () => {
      const { ctx } = context();
      expect(enforceIDTokenAttributeRelease(ctx, null, claims, new Set(['name', 'email']))).toEqual(
        { ok: true, claims: { ...baseClaims, sub: 'pairwise' } }
      );
    });

    it('takes everything for a trusted grant and the required ones for one not asked', () => {
      const { ctx } = context();
      expect(enforceIDTokenAttributeRelease(ctx, ['*'], claims, new Set(['email']))).toEqual({
        ok: true,
        claims,
      });
      expect(
        enforceIDTokenAttributeRelease(ctx, ['@required'], claims, new Set(['email']))
      ).toEqual({ ok: true, claims: { ...baseClaims, sub: 'pairwise', name: 'Alice' } });
    });
  });

  describe('idTokenGrantClaims', () => {
    const grant = { userId: 'user-1', consentGeneration: 3, releaseApproval: ['name'] };

    it('carries the consent generation and marks the sub as the user id', async () => {
      const claims = await idTokenGrantClaims(
        { OBJECT_ENCRYPTION_ROOT_KEY: ROOT_KEY } as Env,
        'tenant-a',
        'client-a',
        baseClaims,
        grant
      );

      expect(claims.authrim_consent_generation).toBe(3);
      expect(claims.authrim_release).toEqual(['name']);
      expect(claims.authrim_subject_account).toBe(true);
      expect(claims.authrim_subject_ref).toBeUndefined();
    });

    it('marks the sub as the user id without the key to seal a reference', async () => {
      const claims = await idTokenGrantClaims({} as Env, 'tenant-a', 'client-a', baseClaims, grant);

      expect(claims.authrim_subject_account).toBe(true);
      expect(claims.authrim_subject_ref).toBeUndefined();
    });

    it("seals the user's account when the sub is another identifier", async () => {
      const env = { OBJECT_ENCRYPTION_ROOT_KEY: ROOT_KEY } as Env;
      const claims = await idTokenGrantClaims(
        env,
        'tenant-a',
        'client-a',
        { ...baseClaims, sub: 'pairwise' },
        grant
      );

      expect(claims.authrim_consent_generation).toBe(3);
      expect(claims.authrim_subject_account).toBeUndefined();
      await expect(
        openSubjectReference(
          env,
          { tenantId: 'tenant-a', clientId: 'client-a' },
          claims.authrim_subject_ref as string
        )
      ).resolves.toBe('user-1');
    });

    securityRegressionIt(
      'refuses a mapped sub without the key to seal its account reference',
      async () => {
        // The mapped sub equals another user's id: without the reference it would name them.
        await expect(
          idTokenGrantClaims(
            {} as Env,
            'tenant-a',
            'client-a',
            { ...baseClaims, sub: 'user-2' },
            grant
          )
        ).rejects.toBeInstanceOf(IDTokenSubjectReferenceUnavailableError);
      }
    );
  });

  describe('the tenant secret behind the account reference', () => {
    const grant = { userId: 'user-1', consentGeneration: 3 };
    // A runtime that reads tenant secrets through its key ports: the reference can be sealed only
    // when this tenant holds its secret, so the check asks for that tenant's secret.
    const portEnv = (secret: unknown) => {
      const getSecret = vi.fn(async (_input: { tenantId: string; secretRef: string }) => secret);
      return { env: { KEY_RUNTIME_PORTS: { getSecret } } as unknown as Env, getSecret };
    };

    it('refuses a mapped sub when the tenant holds no secret to seal its reference', async () => {
      const { env, getSecret } = portEnv(null);
      await expect(
        idTokenGrantClaims(env, 'tenant-a', 'client-a', { ...baseClaims, sub: 'pairwise' }, grant)
      ).rejects.toBeInstanceOf(IDTokenSubjectReferenceUnavailableError);
      expect(getSecret).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'tenant-a' }));
    });

    it('refuses an access token subject for the binding tenant without its secret', async () => {
      const { env, getSecret } = portEnv(null);
      await expect(
        issuedSubjectClaims(env, { tenantId: 'tenant-b', clientId: 'client-a' }, 'pairwise', 'u1')
      ).rejects.toBeInstanceOf(IDTokenSubjectReferenceUnavailableError);
      expect(getSecret).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'tenant-b' }));
    });

    it('refuses when the secret cannot be read', async () => {
      const getSecret = vi.fn(async () => {
        throw new Error('store down');
      });
      const env = { KEY_RUNTIME_PORTS: { getSecret } } as unknown as Env;
      await expect(
        issuedSubjectClaims(env, { tenantId: 'tenant-a', clientId: 'client-a' }, 'pairwise', 'u1')
      ).rejects.toBeInstanceOf(IDTokenSubjectReferenceUnavailableError);
    });

    it('reads no secret when the sub is the account itself', async () => {
      const { env, getSecret } = portEnv(null);
      await expect(
        issuedSubjectClaims(env, { tenantId: 'tenant-a', clientId: 'client-a' }, 'u1', 'u1')
      ).resolves.toEqual({ sub: 'u1' });
      expect(getSecret).not.toHaveBeenCalled();
    });

    it('seals with the root key exactly as before when no key ports are present', async () => {
      const env = { OBJECT_ENCRYPTION_ROOT_KEY: ROOT_KEY } as Env;
      const claims = await issuedSubjectClaims(
        env,
        { tenantId: 'tenant-a', clientId: 'client-a' },
        'pairwise',
        'u1'
      );
      await expect(
        openSubjectReference(
          env,
          { tenantId: 'tenant-a', clientId: 'client-a' },
          claims.authrim_subject_ref as string
        )
      ).resolves.toBe('u1');
      await expect(
        issuedSubjectClaims({} as Env, { tenantId: 't', clientId: 'c' }, 'pairwise', 'u1')
      ).rejects.toBeInstanceOf(IDTokenSubjectReferenceUnavailableError);
    });
  });

  describe('releaseIDTokenClaims', () => {
    it('maps, checks consent, then adds the grant claims over anything the mapping wrote', async () => {
      const { ctx } = context();
      mockApplyOIDCIdentityMapping.mockResolvedValue({
        claims: {
          ...baseClaims,
          sub: 'pairwise',
          department: 'research',
          authrim_consent_generation: 99,
          authrim_subject_ref: 'forged',
        },
        binding: null,
      });

      const result = await releaseIDTokenClaims(ctx, {
        claims: baseClaims,
        grantedScopes: ['openid'],
        grant: { userId: 'user-1', consentGeneration: 4, releaseApproval: ['*'] },
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.claims).toMatchObject({
        sub: 'pairwise',
        department: 'research',
        nonce: 'n',
        at_hash: 'ah',
        authrim_consent_generation: 4,
      });
      expect(result.claims.authrim_subject_ref).not.toBe('forged');
      await expect(
        openSubjectReference(
          ctx.env,
          { tenantId: 'tenant-a', clientId: 'client-a' },
          result.claims.authrim_subject_ref as string
        )
      ).resolves.toBe('user-1');
    });

    securityRegressionIt(
      'refuses to release a mapped sub without the key to seal its account reference',
      async () => {
        const { ctx, log } = context({});
        mockApplyOIDCIdentityMapping.mockResolvedValue({
          claims: { ...baseClaims, sub: 'user-2' },
          binding: null,
        });

        const result = await releaseIDTokenClaims(ctx, {
          claims: baseClaims,
          grant: { userId: 'user-1', consentGeneration: 1, releaseApproval: ['*'] },
        });

        expect(result).toEqual({
          ok: false,
          failure: {
            kind: 'subject_reference_unavailable',
            error: 'server_error',
            description: 'Failed to issue the ID token',
            status: 500,
          },
        });
        expect(log.error).toHaveBeenCalledWith(
          'ID token sub is mapped but its account reference cannot be sealed',
          { clientId: 'client-a' }
        );
      }
    );

    securityRegressionIt('drops a mapped claim saying a mapped sub is the user id', async () => {
      const { ctx } = context();
      mockApplyOIDCIdentityMapping.mockResolvedValue({
        claims: { ...baseClaims, sub: 'user-2', authrim_subject_account: true },
        binding: null,
      });

      const result = await releaseIDTokenClaims(ctx, {
        claims: baseClaims,
        grant: { userId: 'user-1', consentGeneration: 1, releaseApproval: ['*'] },
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.claims.authrim_subject_account).toBeUndefined();
      expect(typeof result.claims.authrim_subject_ref).toBe('string');
    });

    it('stops at the first refusal', async () => {
      const { ctx } = context();
      mockApplyOIDCIdentityMapping.mockRejectedValue(new Error('db down'));

      await expect(
        releaseIDTokenClaims(ctx, {
          claims: baseClaims,
          grant: { userId: 'user-1', consentGeneration: 1, releaseApproval: ['*'] },
        })
      ).resolves.toMatchObject({ ok: false });
    });
  });
});

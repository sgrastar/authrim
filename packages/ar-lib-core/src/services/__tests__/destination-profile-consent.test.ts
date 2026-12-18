import { describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '../../db/adapter';
import {
  DestinationProfileReleaseValidationError,
  filterIntrospectionClaimsByResourceServerProfile,
  filterOidcClaimsByDestinationConsent,
  filterOidcClaimsWithoutDestinationProfile,
  filterSamlAttributesByDestinationProfile,
  isOidcFieldApplicableToScopes,
  isProtectedIdentityMappingDestinationClaim,
  loadDestinationProfileConsentDescriptor,
  OIDC_PROTOCOL_ENVELOPE_CLAIMS,
  resolveOidcFieldRequiredScopes,
} from '../destination-profile-consent';

function adapter(input: { queryOne?: ReturnType<typeof vi.fn> }): DatabaseAdapter {
  return {
    queryOne: input.queryOne ?? vi.fn(),
    query: vi.fn(),
    execute: vi.fn(),
    transaction: vi.fn(),
    batch: vi.fn(),
    isHealthy: vi.fn(),
    getType: vi.fn(() => 'mock'),
    close: vi.fn(),
  } as unknown as DatabaseAdapter;
}

describe('destination profile field consent', () => {
  it('protects OIDC envelope claims regardless of the configured destination namespace', () => {
    for (const namespace of ['oidc.claim', 'custom', 'oidc.claims', 'tenant.ns']) {
      for (const claim of OIDC_PROTOCOL_ENVELOPE_CLAIMS) {
        expect(
          isProtectedIdentityMappingDestinationClaim(namespace, claim),
          `${namespace}:${claim}`
        ).toBe(true);
      }
      expect(isProtectedIdentityMappingDestinationClaim(namespace, 'sub')).toBe(false);
      expect(isProtectedIdentityMappingDestinationClaim(namespace, 'email')).toBe(false);
    }
  });

  it('lets no identity mapping write the claims recording a token grant', () => {
    for (const namespace of ['oidc.claim', 'introspection.claim', 'custom']) {
      for (const claim of [
        'authrim_consent_generation',
        'authrim_consent_client_id',
        'authrim_subject_issuer',
        'authrim_subject_ref',
        'original_issuer',
        'authrim_subject_principal',
        'token_use',
        'client_id',
        'actor_type',
        'actor_id',
        'actor_mode',
        'grant_id',
      ]) {
        expect(
          isProtectedIdentityMappingDestinationClaim(namespace, claim),
          `${namespace}:${claim}`
        ).toBe(true);
      }
    }
  });

  it('keeps standard OIDC claims but drops unprofiled Authrim and custom extensions', () => {
    expect(
      filterOidcClaimsWithoutDestinationProfile({
        iss: 'https://issuer.example',
        sub: 'user_1',
        email: 'user@example.com',
        '::age_over_18': true,
        authrim_roles: ['admin'],
        user_type: 'anonymous',
        upgrade_eligible: true,
        department: 'Finance',
      })
    ).toEqual({
      iss: 'https://issuer.example',
      sub: 'user_1',
      email: 'user@example.com',
      '::age_over_18': true,
    });
  });

  describe('the identity assurance claims', () => {
    const assurance = { eduperson_assurance: ['https://example.org/assurance/IAL2'] };

    it('lets no identity mapping write them, in any namespace (introspection included)', () => {
      for (const namespace of ['oidc.claim', 'custom', 'tenant.ns', 'introspection.claim']) {
        for (const claim of ['eduperson_assurance', 'verified_claims']) {
          expect(
            isProtectedIdentityMappingDestinationClaim(namespace, claim),
            `${namespace}:${claim}`
          ).toBe(true);
        }
      }
    });

    it('releases eduperson_assurance where the app has no Destination Profile, and never verified_claims', () => {
      expect(
        filterOidcClaimsWithoutDestinationProfile({
          sub: 'user_1',
          ...assurance,
          verified_claims: { claims: {} },
          groups: ['x'],
        })
      ).toEqual({ sub: 'user_1', ...assurance });
    });

    const profile = (claims: unknown[]) =>
      adapter({
        queryOne: vi.fn().mockResolvedValue({
          profile_id: 'profile_oidc',
          destination_type: 'oidc',
          version_id: 'version_1',
          schema_json: JSON.stringify({ claims }),
        }),
      });
    const release = (
      claims: unknown[],
      grantedScopes: string[],
      extra: { serverComputedPending?: boolean } = {}
    ) =>
      filterOidcClaimsByDestinationConsent({
        ...extra,
        // The user has agreed to release every field, so the profile and the scopes decide.
        coreAdapter: adapter({
          queryOne: vi.fn().mockResolvedValue({
            released_claims_json: JSON.stringify(
              claims.map((claim) => (claim as { claimName: string }).claimName)
            ),
            released_attributes_json: null,
          }),
        }),
        adminAdapter: profile(claims),
        tenantId: 'tenant_a',
        subjectId: 'user_1',
        clientId: 'client_1',
        profileId: 'profile_oidc',
        grantedScopes,
        claims: { sub: 'user_1', ...assurance },
      });

    it('holds them to the Destination Profile: dropped unless the profile lists them', async () => {
      await expect(
        release([{ claimName: 'sub', required: true }], ['openid', 'eduperson_assurance'])
      ).resolves.toEqual({ sub: 'user_1' });
    });

    it('does not fail the consent-candidate computation for a required server-computed claim it has not computed', async () => {
      const claims = [
        { claimName: 'sub', required: true },
        { claimName: 'authrim_groups', required: true },
        { claimName: 'authrim_roles', required: true },
      ];
      await expect(release(claims, ['openid'], { serverComputedPending: true })).resolves.toEqual({
        sub: 'user_1',
      });
    });

    it('keeps the required check strict for a real release', async () => {
      for (const name of ['authrim_user_type', 'authrim_groups']) {
        await expect(
          release(
            [
              { claimName: 'sub', required: true },
              { claimName: name, required: true },
            ],
            ['openid']
          )
        ).rejects.toMatchObject({ code: 'required_field_missing' });
      }
    });

    it('needs the eduperson_assurance scope for a listed eduperson_assurance field that names none', async () => {
      const claims = [{ claimName: 'sub', required: true }, { claimName: 'eduperson_assurance' }];
      expect(
        resolveOidcFieldRequiredScopes({ key: 'eduperson_assurance', requiredScopes: [] })
      ).toEqual(['eduperson_assurance']);
      await expect(release(claims, ['openid'])).resolves.toEqual({ sub: 'user_1' });
      await expect(release(claims, ['openid', 'eduperson_assurance'])).resolves.toEqual({
        sub: 'user_1',
        ...assurance,
      });
    });

    it('never releases them in an introspection response, even for a Resource Server profile that lists them', async () => {
      const adminAdapter = adapter({
        queryOne: vi.fn().mockResolvedValue({
          profile_id: 'profile_rs',
          destination_type: 'resource_server',
          version_id: 'version_1',
          schema_json: JSON.stringify({
            claims: [
              { claimName: 'active', required: true },
              { claimName: 'eduperson_assurance', required: true },
              { claimName: 'verified_claims' },
              { claimName: 'roles' },
            ],
          }),
        }),
      });
      await expect(
        filterIntrospectionClaimsByResourceServerProfile({
          adminAdapter,
          tenantId: 'tenant_a',
          resourceServerId: 'payments-api',
          grantedScopes: [],
          claims: {
            active: true,
            sub: 'user_1',
            roles: ['approver'],
            eduperson_assurance: ['https://example.org/assurance/IAL3'],
            verified_claims: { claims: {} },
          },
        })
      ).resolves.toEqual({ active: true, sub: 'user_1', roles: ['approver'] });
    });
  });

  it('fails closed for introspection extensions when the Resource Server has no active profile', async () => {
    const adminAdapter = adapter({ queryOne: vi.fn().mockResolvedValue(null) });
    const claims = await filterIntrospectionClaimsByResourceServerProfile({
      adminAdapter,
      tenantId: 'tenant_a',
      resourceServerId: 'payments-api',
      grantedScopes: ['roles'],
      claims: {
        active: true,
        sub: 'user_1',
        roles: ['admin'],
        authrim_elevation: { grant_id: 'must-not-leak' },
        private_note: 'no',
      },
    });

    expect(claims).toEqual({ active: true, sub: 'user_1' });
  });

  it('rejects ambiguous active Resource Server profiles instead of using update order', async () => {
    const queryOne = vi.fn().mockResolvedValue({
      profile_id: 'profile_rs_newest',
      destination_type: 'resource_server',
      version_id: 'version_2',
      schema_json: JSON.stringify({ claims: [{ claimName: 'active', required: true }] }),
      matching_profile_count: 2,
    });
    const adminAdapter = adapter({
      queryOne,
    });

    await expect(
      filterIntrospectionClaimsByResourceServerProfile({
        adminAdapter,
        tenantId: 'tenant_a',
        resourceServerId: 'payments-api',
        grantedScopes: [],
        claims: { active: true, sub: 'user_1' },
      })
    ).rejects.toMatchObject({ code: 'destination_profile_ambiguous' });
    expect(queryOne).toHaveBeenCalledWith(
      expect.stringContaining('COUNT(*) OVER () AS matching_profile_count'),
      expect.any(Array)
    );
  });

  it('releases only scoped extensions from the authenticated Resource Server profile', async () => {
    const adminAdapter = adapter({
      queryOne: vi.fn().mockResolvedValue({
        profile_id: 'profile_rs',
        destination_type: 'resource_server',
        version_id: 'version_1',
        schema_json: JSON.stringify({
          claims: [
            { claimName: 'active', required: true },
            { claimName: 'roles', requiredScopes: ['roles'] },
            { claimName: 'employee_number', requiredScopes: ['employee'] },
          ],
        }),
      }),
    });
    const claims = await filterIntrospectionClaimsByResourceServerProfile({
      adminAdapter,
      tenantId: 'tenant_a',
      resourceServerId: 'payments-api',
      grantedScopes: ['roles'],
      claims: {
        active: true,
        sub: 'user_1',
        roles: ['approver'],
        employee_number: '42',
        private_note: 'no',
      },
    });

    expect(claims).toEqual({ active: true, sub: 'user_1', roles: ['approver'] });
  });

  it('infers legacy OIDC sub as required and keeps explicit optional claims optional', async () => {
    const adminAdapter = adapter({
      queryOne: vi.fn().mockResolvedValue({
        profile_id: 'profile_oidc',
        destination_type: 'oidc',
        version_id: 'version_1',
        schema_json: JSON.stringify({
          claims: [
            { claimName: 'sub', label: 'Subject', surfaces: ['id_token'] },
            { claimName: 'email', label: 'Email', required: false, surfaces: ['userinfo'] },
          ],
        }),
      }),
    });

    const descriptor = await loadDestinationProfileConsentDescriptor(
      adminAdapter,
      'tenant_a',
      'profile_oidc'
    );

    expect(descriptor?.fields).toEqual([
      expect.objectContaining({ key: 'sub', required: true }),
      expect.objectContaining({ key: 'email', required: false }),
    ]);
  });

  it('releases every listed OIDC claim and reports the optional ones (the approval of the grant decides)', async () => {
    const adminAdapter = adapter({
      queryOne: vi.fn().mockResolvedValue({
        profile_id: 'profile_oidc',
        destination_type: 'oidc',
        version_id: 'version_1',
        schema_json: JSON.stringify({
          claims: [
            { claimName: 'sub', required: true },
            { claimName: 'email', required: false },
            { claimName: 'name', required: false },
          ],
        }),
      }),
    });
    const coreAdapter = adapter({
      queryOne: vi.fn().mockResolvedValue({
        released_claims_json: JSON.stringify(['sub', 'name']),
        released_attributes_json: null,
      }),
    });

    const optional = new Set<string>();
    const claims = await filterOidcClaimsByDestinationConsent({
      optionalOut: optional,
      coreAdapter,
      adminAdapter,
      tenantId: 'tenant_a',
      subjectId: 'user_1',
      clientId: 'client_1',
      profileId: 'profile_oidc',
      claims: {
        iss: 'https://issuer.example',
        sub: 'user_1',
        email: 'a@example.com',
        name: 'A',
        undisclosed: 'must-not-leak',
      },
    });

    expect(claims).toEqual({
      iss: 'https://issuer.example',
      sub: 'user_1',
      email: 'a@example.com',
      name: 'A',
    });
    expect(optional).toEqual(new Set(['email', 'name']));
    // The person's choice is no longer read from the Flow's consent records.
    expect(coreAdapter.queryOne).not.toHaveBeenCalled();
  });

  it('fails OIDC release when a required claim is missing or a non-nullable claim is null', async () => {
    const adminAdapter = adapter({
      queryOne: vi.fn().mockResolvedValue({
        profile_id: 'profile_oidc',
        destination_type: 'oidc',
        version_id: 'version_1',
        schema_json: JSON.stringify({
          claims: [
            { claimName: 'sub', required: true, nullable: false },
            { claimName: 'email', required: true, nullable: false },
          ],
        }),
      }),
    });
    const coreAdapter = adapter({ queryOne: vi.fn().mockResolvedValue(null) });

    await expect(
      filterOidcClaimsByDestinationConsent({
        coreAdapter,
        adminAdapter,
        tenantId: 'tenant_a',
        subjectId: 'user_1',
        clientId: 'client_1',
        profileId: 'profile_oidc',
        claims: { sub: 'user_1' },
      })
    ).rejects.toMatchObject<Partial<DestinationProfileReleaseValidationError>>({
      code: 'required_field_missing',
      field: 'email',
    });

    await expect(
      filterOidcClaimsByDestinationConsent({
        coreAdapter,
        adminAdapter,
        tenantId: 'tenant_a',
        subjectId: 'user_1',
        clientId: 'client_1',
        profileId: 'profile_oidc',
        claims: { sub: 'user_1', email: null },
      })
    ).rejects.toMatchObject<Partial<DestinationProfileReleaseValidationError>>({
      code: 'non_nullable_field_null',
      field: 'email',
    });

    await expect(
      filterOidcClaimsByDestinationConsent({
        coreAdapter,
        adminAdapter,
        tenantId: 'tenant_a',
        subjectId: 'user_1',
        clientId: 'client_1',
        profileId: 'profile_oidc',
        claims: { sub: null, email: 'a@example.com' },
      })
    ).rejects.toMatchObject<Partial<DestinationProfileReleaseValidationError>>({
      code: 'invalid_field_value',
      field: 'sub',
    });
  });

  it('keeps legacy OIDC sub unconditional while skipping other ungranted claims', async () => {
    const adminAdapter = adapter({
      queryOne: vi.fn().mockResolvedValue({
        profile_id: 'profile_oidc',
        destination_type: 'oidc',
        version_id: 'version_1',
        schema_json: JSON.stringify({
          claims: [
            {
              claimName: 'sub',
              required: true,
              surfaces: ['id_token'],
              requiredScopes: ['openid'],
            },
            { claimName: 'email', required: true, requiredScopes: ['email'] },
          ],
        }),
      }),
    });
    const coreAdapter = adapter({ queryOne: vi.fn().mockResolvedValue(null) });

    await expect(
      filterOidcClaimsByDestinationConsent({
        coreAdapter,
        adminAdapter,
        tenantId: 'tenant_a',
        subjectId: 'user_1',
        clientId: 'client_1',
        profileId: 'profile_oidc',
        surface: 'userinfo',
        grantedScopes: [],
        claims: { sub: 'user_1' },
      })
    ).resolves.toEqual({ sub: 'user_1' });
  });

  describe('standard claims whose profile field lists no scope', () => {
    const release = (
      claims: unknown[],
      grantedScopes: string[] | undefined,
      released: Record<string, unknown>
    ) =>
      filterOidcClaimsByDestinationConsent({
        // The user has agreed to release every field, so the scopes alone decide.
        coreAdapter: adapter({
          queryOne: vi.fn().mockResolvedValue({
            released_claims_json: JSON.stringify(
              claims.map((claim) => (claim as { claimName: string }).claimName)
            ),
            released_attributes_json: null,
          }),
        }),
        adminAdapter: adapter({
          queryOne: vi.fn().mockResolvedValue({
            profile_id: 'profile_oidc',
            destination_type: 'oidc',
            version_id: 'version_1',
            schema_json: JSON.stringify({ claims }),
          }),
        }),
        tenantId: 'tenant_a',
        subjectId: 'user_1',
        clientId: 'client_1',
        profileId: 'profile_oidc',
        grantedScopes,
        claims: { sub: 'user_1', ...released },
      });

    it('maps each standard claim to its OIDC Core 5.4 scope and leaves the rest unscoped', () => {
      const scopeOf = (key: string) => resolveOidcFieldRequiredScopes({ key, requiredScopes: [] });
      for (const key of ['email', 'email_verified']) expect(scopeOf(key)).toEqual(['email']);
      for (const key of [
        'name',
        'family_name',
        'given_name',
        'middle_name',
        'nickname',
        'preferred_username',
        'profile',
        'picture',
        'website',
        'gender',
        'birthdate',
        'zoneinfo',
        'locale',
        'updated_at',
      ]) {
        expect(scopeOf(key), key).toEqual(['profile']);
      }
      for (const key of ['phone_number', 'phone_number_verified']) {
        expect(scopeOf(key), key).toEqual(['phone']);
      }
      expect(scopeOf('address')).toEqual(['address']);
      for (const key of ['sub', 'iss', 'acr', 'nonce', 'department', 'constructor', '__proto__']) {
        expect(scopeOf(key), key).toEqual([]);
      }
      // A listed scope is never replaced.
      expect(resolveOidcFieldRequiredScopes({ key: 'email', requiredScopes: ['openid'] })).toEqual([
        'openid',
      ]);
    });

    const fields = [
      { claimName: 'sub', required: true },
      { claimName: 'email' },
      { claimName: 'email_verified' },
      { claimName: 'name' },
      { claimName: 'phone_number' },
      { claimName: 'address' },
      { claimName: 'department' },
    ];
    const released = {
      email: 'a@example.com',
      email_verified: true,
      name: 'A',
      phone_number: '+81',
      address: { country: 'JP' },
      department: 'Finance',
    };

    it('does not release them to a request without their scope', async () => {
      await expect(release(fields, ['openid'], released)).resolves.toEqual({
        sub: 'user_1',
        department: 'Finance',
      });
    });

    it('releases them to a request with their scope, and only theirs', async () => {
      await expect(release(fields, ['openid', 'email'], released)).resolves.toEqual({
        sub: 'user_1',
        email: 'a@example.com',
        email_verified: true,
        department: 'Finance',
      });
      await expect(release(fields, ['openid', 'profile', 'address'], released)).resolves.toEqual({
        sub: 'user_1',
        name: 'A',
        address: { country: 'JP' },
        department: 'Finance',
      });
    });

    it('releases them whatever the scopes when the field lists openid', async () => {
      const explicit = [
        { claimName: 'sub', required: true },
        { claimName: 'email', requiredScopes: ['openid'] },
        { claimName: 'name', requiredScopes: ['profile'] },
      ];
      await expect(release(explicit, ['openid'], released)).resolves.toEqual({
        sub: 'user_1',
        email: 'a@example.com',
      });
    });

    it('keeps a field that lists another scope on that scope', async () => {
      const listed = [
        { claimName: 'sub', required: true },
        { claimName: 'email', requiredScopes: ['directory'] },
      ];
      await expect(release(listed, ['openid', 'email'], released)).resolves.toEqual({
        sub: 'user_1',
      });
      await expect(release(listed, ['openid', 'directory'], released)).resolves.toEqual({
        sub: 'user_1',
        email: 'a@example.com',
      });
    });

    it('does not make a required field demand a scope the request lacks', async () => {
      const required = [
        { claimName: 'sub', required: true },
        { claimName: 'email', required: true },
      ];
      await expect(release(required, ['openid'], {})).resolves.toEqual({ sub: 'user_1' });
      await expect(release(required, ['openid', 'email'], {})).rejects.toMatchObject({
        code: 'required_field_missing',
        field: 'email',
      });
    });

    it('judges which fields are in play the way the consent step does', async () => {
      const profile = [
        { claimName: 'sub', required: true },
        { claimName: 'email' },
        { claimName: 'name' },
        { claimName: 'phone_number', requiredScopes: ['openid'] },
        { claimName: 'address', requiredScopes: ['directory'] },
        { claimName: 'department' },
      ];
      const everything = {
        email: 'a@example.com',
        name: 'A',
        phone_number: '+81',
        address: { country: 'JP' },
        department: 'Finance',
      };
      for (const scopes of [
        ['openid'],
        ['openid', 'email'],
        ['openid', 'profile', 'phone'],
        ['openid', 'directory'],
        ['openid', 'email', 'profile', 'phone', 'address', 'directory'],
      ]) {
        const granted = new Set(scopes);
        const askedAbout = profile
          .filter((field) =>
            isOidcFieldApplicableToScopes(
              { key: field.claimName, requiredScopes: field.requiredScopes ?? [] },
              granted
            )
          )
          .map((field) => field.claimName);
        const released = Object.keys(await release(profile, scopes, everything));
        expect(released.sort(), scopes.join(' ')).toEqual(
          askedAbout.filter((key) => key === 'sub' || key in everything).sort()
        );
      }
      // With no scope to judge by (a request that names none), every field is in play.
      expect(isOidcFieldApplicableToScopes({ key: 'email', requiredScopes: [] }, null)).toBe(true);
    });

    it('applies the same scopes on the userinfo surface', async () => {
      const result = await filterOidcClaimsByDestinationConsent({
        coreAdapter: adapter({ queryOne: vi.fn().mockResolvedValue(null) }),
        adminAdapter: adapter({
          queryOne: vi.fn().mockResolvedValue({
            profile_id: 'profile_oidc',
            destination_type: 'oidc',
            version_id: 'version_1',
            schema_json: JSON.stringify({
              claims: [
                { claimName: 'sub', required: true },
                { claimName: 'email', surfaces: ['userinfo'] },
              ],
            }),
          }),
        }),
        tenantId: 'tenant_a',
        subjectId: 'user_1',
        clientId: 'client_1',
        profileId: 'profile_oidc',
        surface: 'userinfo',
        grantedScopes: ['openid'],
        claims: { sub: 'user_1', email: 'a@example.com' },
      });
      expect(result).toEqual({ sub: 'user_1' });
    });

    describe('when the ID token is all the response gives the app, and the caller has authorized claims', () => {
      const profile = [
        { claimName: 'sub', required: true, surfaces: ['id_token', 'userinfo'] },
        { claimName: 'email', surfaces: ['userinfo'], requiredScopes: ['email'] },
        { claimName: 'name', surfaces: ['userinfo'], requiredScopes: ['profile'] },
        { claimName: 'nickname', surfaces: ['id_token'], requiredScopes: ['profile'] },
        { claimName: 'phone_number', surfaces: ['userinfo'], requiredScopes: ['phone'] },
        { claimName: 'locale', surfaces: ['userinfo'], requiredScopes: ['directory'] },
        { claimName: 'zoneinfo', surfaces: ['userinfo'], requiredScopes: ['profile', 'directory'] },
      ];
      const claims = {
        sub: 'user_1',
        email: 'a@example.com',
        name: 'A',
        nickname: 'a',
        phone_number: '+81',
        locale: 'ja',
        zoneinfo: 'Asia/Tokyo',
      };
      const idToken = (extra: {
        grantedScopes: string[];
        alsoSurfaces?: Array<'id_token' | 'userinfo'>;
        authorizedClaims?: Set<string>;
      }) =>
        filterOidcClaimsByDestinationConsent({
          // The user has agreed to release every field, so the surface and scopes alone decide.
          coreAdapter: adapter({
            queryOne: vi.fn().mockResolvedValue({
              released_claims_json: JSON.stringify(profile.map((field) => field.claimName)),
              released_attributes_json: null,
            }),
          }),
          adminAdapter: adapter({
            queryOne: vi.fn().mockResolvedValue({
              profile_id: 'profile_oidc',
              destination_type: 'oidc',
              version_id: 'version_1',
              schema_json: JSON.stringify({ claims: profile }),
            }),
          }),
          tenantId: 'tenant_a',
          subjectId: 'user_1',
          clientId: 'client_1',
          profileId: 'profile_oidc',
          surface: 'id_token',
          claims,
          ...extra,
        });

      it('leaves the fields listed for UserInfo out of an ID token by default', async () => {
        await expect(idToken({ grantedScopes: ['openid', 'email', 'profile'] })).resolves.toEqual({
          sub: 'user_1',
          nickname: 'a',
        });
      });

      it('releases the UserInfo fields of the scopes granted in an ID token that stands in for UserInfo', async () => {
        await expect(
          idToken({ grantedScopes: ['openid', 'email'], alsoSurfaces: ['userinfo'] })
        ).resolves.toEqual({ sub: 'user_1', email: 'a@example.com' });
      });

      it('releases a claim the caller authorized without asking the field for its scope again', async () => {
        await expect(
          idToken({
            grantedScopes: ['openid'],
            alsoSurfaces: ['userinfo'],
            authorizedClaims: new Set(['name']),
          })
        ).resolves.toEqual({ sub: 'user_1', name: 'A' });
      });

      it('still holds an authorized claim to the surfaces its field is listed for', async () => {
        await expect(
          idToken({ grantedScopes: ['openid'], authorizedClaims: new Set(['name', 'email']) })
        ).resolves.toEqual({ sub: 'user_1' });
      });

      it("still requires a scope of the profile's own for a claim the caller authorized", async () => {
        const released = await idToken({
          grantedScopes: ['openid', 'email'],
          alsoSurfaces: ['userinfo'],
          authorizedClaims: new Set(['email', 'locale', 'zoneinfo']),
        });
        expect(released).toMatchObject({ email: 'a@example.com' });
        // locale lists only 'directory'; the OIDC scope (profile) is not what it asks for.
        expect(released).not.toHaveProperty('locale');
        // zoneinfo lists profile among others: the OIDC scope the caller judged is enough.
        expect(released).toHaveProperty('zoneinfo');
        await expect(
          idToken({
            grantedScopes: ['openid', 'email', 'directory'],
            alsoSurfaces: ['userinfo'],
            authorizedClaims: new Set(['locale']),
          })
        ).resolves.toHaveProperty('locale', 'ja');
      });

      it('still holds a claim nobody authorized to the scopes', async () => {
        await expect(
          idToken({
            grantedScopes: ['openid'],
            alsoSurfaces: ['userinfo'],
            authorizedClaims: new Set(['name']),
          })
        ).resolves.not.toHaveProperty('phone_number');
      });
    });
  });

  it('rejects OIDC claims that violate configured type and allowed-value constraints', async () => {
    const adminAdapter = adapter({
      queryOne: vi.fn().mockResolvedValue({
        profile_id: 'profile_oidc',
        destination_type: 'oidc',
        version_id: 'version_1',
        schema_json: JSON.stringify({
          claims: [
            { claimName: 'sub', required: true, valueType: 'string' },
            {
              claimName: 'account_status',
              required: true,
              valueType: 'string',
              valueMultiplicity: 'single',
              allowedValues: ['active', 'suspended'],
            },
          ],
        }),
      }),
    });
    const coreAdapter = adapter({ queryOne: vi.fn().mockResolvedValue(null) });

    await expect(
      filterOidcClaimsByDestinationConsent({
        coreAdapter,
        adminAdapter,
        tenantId: 'tenant_a',
        subjectId: 'user_1',
        clientId: 'client_1',
        profileId: 'profile_oidc',
        claims: { sub: 'user_1', account_status: 1 },
      })
    ).rejects.toMatchObject({ code: 'invalid_field_value', field: 'account_status' });

    await expect(
      filterOidcClaimsByDestinationConsent({
        coreAdapter,
        adminAdapter,
        tenantId: 'tenant_a',
        subjectId: 'user_1',
        clientId: 'client_1',
        profileId: 'profile_oidc',
        claims: { sub: 'user_1', account_status: 'deleted' },
      })
    ).rejects.toMatchObject({ code: 'invalid_field_value', field: 'account_status' });
  });

  it('rejects introspection claims that violate configured multiplicity', async () => {
    const adminAdapter = adapter({
      queryOne: vi.fn().mockResolvedValue({
        profile_id: 'profile_rs',
        destination_type: 'resource_server',
        version_id: 'version_1',
        schema_json: JSON.stringify({
          claims: [
            { claimName: 'active', required: true },
            {
              claimName: 'roles',
              requiredScopes: ['roles'],
              valueType: 'string',
              valueMultiplicity: 'multi',
            },
          ],
        }),
      }),
    });

    await expect(
      filterIntrospectionClaimsByResourceServerProfile({
        adminAdapter,
        tenantId: 'tenant_a',
        resourceServerId: 'payments-api',
        grantedScopes: ['roles'],
        claims: { active: true, roles: 'approver' },
      })
    ).rejects.toMatchObject({ code: 'invalid_field_value', field: 'roles' });
  });

  it('uses per-SP SAML policies to preserve required and remove hidden attributes', async () => {
    const adminAdapter = adapter({
      queryOne: vi.fn().mockResolvedValue({
        profile_id: 'profile_saml',
        destination_type: 'saml',
        version_id: 'version_2',
        schema_json: JSON.stringify({
          attributes: [
            { name: 'mail', required: true },
            { name: 'displayName', required: false },
            { name: 'department', required: false },
          ],
        }),
      }),
    });
    const release = await filterSamlAttributesByDestinationProfile({
      adminAdapter,
      tenantId: 'tenant_a',
      profileId: 'profile_saml',
      fieldPolicies: {
        mail: 'required',
        displayName: 'hidden',
        department: 'optional',
      },
      attributes: [
        { name: 'mail', values: ['a@example.com'] },
        { name: 'displayName', values: ['A'] },
        { name: 'department', values: ['Engineering'] },
        { name: 'undisclosed', values: ['must-not-leak'] },
      ],
    });

    // Hidden and unlisted attributes are dropped; which optional ones go is the person's approval.
    expect(release.attributes.map((attribute) => attribute.name)).toEqual(['mail', 'department']);
    expect([...release.required]).toEqual(['mail']);
  });

  it('reports which SAML attributes the SP requires, and their labels', async () => {
    const adminAdapter = adapter({
      queryOne: vi.fn().mockResolvedValue({
        profile_id: 'profile_saml',
        destination_type: 'saml',
        version_id: 'version_2',
        schema_json: JSON.stringify({
          attributes: [
            { name: 'mail', required: true },
            { name: 'displayName', required: false },
          ],
        }),
      }),
    });
    const release = await filterSamlAttributesByDestinationProfile({
      adminAdapter,
      tenantId: 'tenant_a',
      profileId: 'profile_saml',
      fieldPolicies: { mail: 'required', displayName: 'optional' },
      attributes: [
        { name: 'mail', values: ['a@example.com'] },
        { name: 'displayName', values: ['A'] },
      ],
    });

    expect(release.attributes.map((attribute) => attribute.name)).toEqual(['mail', 'displayName']);
    expect(release.required.has('mail')).toBe(true);
    expect(release.required.has('displayName')).toBe(false);
    expect(release.labels.get('mail')).toBe('mail');
  });

  it('rejects SAML attribute values outside the destination profile contract', async () => {
    const adminAdapter = adapter({
      queryOne: vi.fn().mockResolvedValue({
        profile_id: 'profile_saml',
        destination_type: 'saml',
        version_id: 'version_2',
        schema_json: JSON.stringify({
          attributes: [
            {
              name: 'eduPersonAffiliation',
              valueType: 'string',
              valueMultiplicity: 'multi',
              allowedValues: ['faculty', 'student'],
            },
          ],
        }),
      }),
    });
    await expect(
      filterSamlAttributesByDestinationProfile({
        adminAdapter,
        tenantId: 'tenant_a',
        profileId: 'profile_saml',
        attributes: [{ name: 'eduPersonAffiliation', values: ['staff'] }],
      })
    ).rejects.toMatchObject({
      code: 'invalid_field_value',
      field: 'eduPersonAffiliation',
    });
  });

  it('rechecks SAML release classification safety at runtime', async () => {
    const adminAdapter = adapter({
      queryOne: vi.fn().mockResolvedValue({
        profile_id: 'profile_saml',
        destination_type: 'saml',
        version_id: 'version_2',
        schema_json: JSON.stringify({
          attributes: [{ name: 'mail', classification: 'internal' }],
        }),
      }),
    });
    await expect(
      filterSamlAttributesByDestinationProfile({
        adminAdapter,
        tenantId: 'tenant_a',
        profileId: 'profile_saml',
        releaseSafetyBinding: {
          catalog: {
            entries: [
              {
                id: 'field.profile.email',
                namespace: 'authrim.profile',
                path: 'email',
                valueType: 'string',
                cardinality: 'single',
                classification: 'pii',
              },
            ],
          },
          edges: [
            {
              id: 'edge_email',
              sourceRef: {
                side: 'source',
                namespace: 'authrim.profile',
                path: 'email',
                catalogEntryId: 'field.profile.email',
              },
              targetRef: { side: 'destination', namespace: 'saml.attribute', path: 'mail' },
            },
          ],
        } as never,
        attributes: [{ name: 'mail', values: ['user@example.com'] }],
      })
    ).rejects.toThrow(/cannot lower sensitive classification/i);
  });
});

describe('the claims the person is asked to release', () => {
  it('does not let a mapping produce the claims the server computes (RBAC, lifecycle)', () => {
    for (const claim of ['authrim_roles', 'authrim_groups', 'authrim_account_lifecycle']) {
      expect(isProtectedIdentityMappingDestinationClaim('oidc.claim', claim)).toBe(true);
    }
  });

  it('keeps a claim required when one applicable entry requires it and another does not', async () => {
    const adminAdapter = {
      queryOne: vi.fn().mockResolvedValue({
        profile_id: 'profile_oidc',
        destination_type: 'oidc',
        version_id: 'version_1',
        schema_json: JSON.stringify({
          claims: [
            { claimName: 'sub', required: true },
            { claimName: 'email', required: true, surfaces: ['id_token'] },
            { claimName: 'email', required: false, surfaces: ['userinfo'] },
          ],
        }),
      }),
    } as unknown as DatabaseAdapter;
    const optional = new Set<string>();
    await filterOidcClaimsByDestinationConsent({
      coreAdapter: {} as DatabaseAdapter,
      adminAdapter,
      tenantId: 'tenant_a',
      subjectId: 'user_1',
      clientId: 'client_1',
      profileId: 'profile_oidc',
      surface: 'id_token',
      alsoSurfaces: ['userinfo'],
      optionalOut: optional,
      claims: { sub: 'user_1', email: 'a@example.com' },
    });
    expect(optional.has('email')).toBe(false);
  });
});

describe('the release filter for an explanation', () => {
  const profileOf = (claims: unknown[]) =>
    adapter({
      queryOne: vi.fn().mockResolvedValue({
        profile_id: 'profile_oidc',
        destination_type: 'oidc',
        version_id: 'version_1',
        schema_json: JSON.stringify({ claims }),
      }),
    });
  const consentTo = (fields: string[]) =>
    adapter({
      queryOne: vi.fn().mockResolvedValue({
        released_claims_json: JSON.stringify(fields),
        released_attributes_json: null,
      }),
    });

  it('judges each entry of a claim the profile lists twice, as the release always did', async () => {
    // email listed for the ID token, then again for UserInfo only.
    const claims = [
      { claimName: 'sub', required: true },
      { claimName: 'email', surfaces: ['id_token'] },
      { claimName: 'email', surfaces: ['userinfo'] },
    ];
    for (const trace of [undefined, {}]) {
      const released = await filterOidcClaimsByDestinationConsent({
        coreAdapter: consentTo(['email']),
        adminAdapter: profileOf(claims),
        tenantId: 'tenant-a',
        subjectId: 'user_1',
        clientId: 'client-a',
        profileId: 'profile_oidc',
        surface: 'id_token',
        claims: { sub: 'user_1', email: 'a@example.test' },
        ...(trace ? { trace } : {}),
      });
      expect(released).toEqual({ sub: 'user_1', email: 'a@example.test' });
    }
  });

  it('takes the assumed consent without reading a consent record, and records each field', async () => {
    const coreAdapter = consentTo(['email']);
    const trace: { release?: unknown } = {};
    const base = {
      coreAdapter,
      adminAdapter: profileOf([
        { claimName: 'sub', required: true },
        { claimName: 'email', requiredScopes: ['email'] },
        { claimName: 'nickname', surfaces: ['userinfo'] },
      ]),
      tenantId: 'tenant-a',
      subjectId: 'tu_1',
      clientId: 'client-a',
      profileId: 'profile_oidc',
      surface: 'id_token' as const,
      grantedScopes: ['openid'],
      claims: { sub: 'tu_1', email: 'a@example.test', nickname: 'n' },
    };

    expect(
      await filterOidcClaimsByDestinationConsent({ ...base, assumedConsent: 'all', trace })
    ).toEqual({
      sub: 'tu_1',
    });
    expect(coreAdapter.queryOne).not.toHaveBeenCalled();
    expect(trace.release).toEqual({
      profileId: 'profile_oidc',
      fields: [
        { claim: 'sub', required: true, requiredScopes: [], consent: 'not_required' },
        {
          claim: 'email',
          required: false,
          requiredScopes: ['email'],
          excludedBy: 'scope',
          consent: 'granted',
        },
        {
          claim: 'nickname',
          required: false,
          requiredScopes: ['profile'],
          excludedBy: 'surface',
          consent: 'granted',
        },
      ],
    });
    expect(JSON.stringify(trace)).not.toContain('a@example.test');

    const none = await filterOidcClaimsByDestinationConsent({
      ...base,
      grantedScopes: ['openid', 'email'],
      assumedConsent: 'none',
    });
    expect(none).toEqual({ sub: 'tu_1' });
    expect(coreAdapter.queryOne).not.toHaveBeenCalled();
  });

  it('does not judge a placeholder for an identifier it did not derive against the profile', async () => {
    const claims = [
      { claimName: 'sub', required: true, allowedValues: ['pairwise-a', 'pairwise-b'] },
    ];
    const run = (unevaluated?: Set<string>) =>
      filterOidcClaimsByDestinationConsent({
        coreAdapter: consentTo([]),
        adminAdapter: profileOf(claims),
        tenantId: 'tenant-a',
        subjectId: 'tu_1',
        clientId: 'client-a',
        profileId: 'profile_oidc',
        claims: { sub: 'authrim:not-evaluated:persistent-identifier' },
        assumedConsent: 'all',
        ...(unevaluated ? { unevaluatedClaims: unevaluated } : {}),
      });

    await expect(run()).rejects.toMatchObject({ code: 'invalid_field_value' });
    await expect(run(new Set(['sub']))).resolves.toEqual({
      sub: 'authrim:not-evaluated:persistent-identifier',
    });
  });
});

describe('the Resource Server profile read through a reader', () => {
  const descriptor = {
    profileId: 'profile_rs',
    profileVersionId: 'version_1',
    destinationType: 'resource_server' as const,
    fields: [
      { key: 'active', required: true, requiredScopes: [] },
      { key: 'roles', required: false, requiredScopes: ['roles'] },
    ].map((field) => ({
      ...field,
      label: field.key,
      nullable: false,
      classification: 'internal',
      surfaces: [],
      valueType: null,
      valueMultiplicity: null,
      allowedValues: [],
    })),
  };

  it('filters as the Admin database read does, without reading it', async () => {
    const loadResourceServerProfile = vi.fn().mockResolvedValue(descriptor);
    const claims = await filterIntrospectionClaimsByResourceServerProfile({
      profileReader: { loadResourceServerProfile },
      tenantId: 'tenant_a',
      resourceServerId: 'payments-api',
      profileId: 'profile_rs',
      grantedScopes: ['roles'],
      claims: { active: true, sub: 'user_1', roles: ['approver'], private_note: 'no' },
    });
    expect(claims).toEqual({ active: true, sub: 'user_1', roles: ['approver'] });
    expect(loadResourceServerProfile).toHaveBeenCalledWith(
      'tenant_a',
      'payments-api',
      'profile_rs'
    );
  });

  it('keeps the protocol envelope only when the reader finds no profile', async () => {
    const claims = await filterIntrospectionClaimsByResourceServerProfile({
      profileReader: { loadResourceServerProfile: vi.fn().mockResolvedValue(null) },
      tenantId: 'tenant_a',
      resourceServerId: 'payments-api',
      grantedScopes: ['roles'],
      claims: { active: true, sub: 'user_1', roles: ['admin'] },
    });
    expect(claims).toEqual({ active: true, sub: 'user_1' });
  });

  it('passes a read failure on, and refuses with neither a reader nor an Admin database', async () => {
    const base = {
      tenantId: 'tenant_a',
      resourceServerId: 'payments-api',
      grantedScopes: [],
      claims: { active: true, sub: 'user_1' },
    };
    await expect(
      filterIntrospectionClaimsByResourceServerProfile({
        ...base,
        profileReader: {
          loadResourceServerProfile: vi.fn().mockRejectedValue(new Error('down')),
        },
      })
    ).rejects.toThrow('down');
    await expect(filterIntrospectionClaimsByResourceServerProfile(base)).rejects.toThrow(
      'DB_ADMIN is not configured'
    );
  });
});

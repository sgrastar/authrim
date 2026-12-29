import { describe, expect, it } from 'vitest';
import {
  classifyTenantRequestPath,
  extractTenantScopedPathTenantId,
  isAdminHomeSessionPath,
} from '../tenant-request-policy';

describe('tenant request path classification', () => {
  it('keeps the provisioning preset catalog independent of a destination tenant header', () => {
    expect(classifyTenantRequestPath('/api/admin/tenant-flow-presets')).toBe(
      'tenant_inventory_admin'
    );
    expect(classifyTenantRequestPath('/api/admin/tenant-flow-presets/')).toBe(
      'tenant_inventory_admin'
    );
    expect(classifyTenantRequestPath('/api/admin/tenant-flow-presets/other')).toBe(
      'tenant_scoped_admin'
    );
  });
  it.each([
    '/api/admin/auth/passkey/options',
    '/api/admin/auth/passkey/verify',
    '/api/admin/setup-token/verify',
    '/api/admin/setup-token/passkey/options',
    '/api/admin/setup-token/passkey/complete',
    '/api/admin/me/session',
    '/api/admin/me/api-surface',
    '/api/admin/sessions/me',
    '/api/admin/logout',
    '/api/admin/me/passkeys',
    '/api/admin/me/passkeys/options',
    '/api/admin/me/passkeys/complete',
    '/api/admin/me/passkeys/credential-id',
    '/api/admin/me/agent-consents',
    '/api/admin/me/agent-consents/consent-id',
    '/api/admin/me/reauth/passkey/options',
    '/api/admin/me/reauth/passkey/verify',
    '/api/admin/me/step-up/receipts',
    '/api/admin/me/step-up/approvals',
    '/api/admin/me/step-up/approvals/apr_request',
    '/api/admin/me/step-up/approvals/apr_request/cancel',
    '/api/admin/me/reauth/second-factor/options',
    '/api/admin/me/reauth/second-factor/verify',
    '/api/admin/me/second-factors',
    '/api/admin/me/second-factors/webauthn/options',
    '/api/admin/me/second-factors/webauthn/verify',
    '/api/admin/me/second-factors/totp/enroll',
    '/api/admin/me/second-factors/totp/enroll/verify',
    '/api/admin/me/second-factors/totp/verify',
    '/api/admin/me/second-factors/factor-id',
    '/api/admin/me/second-factor-recovery',
    '/api/admin/me/second-factor-recovery/complete',
    '/api/admin/me/second-factor-recovery/cancel',
    '/api/admin/me/keyring/step-up',
    '/api/admin/me/keyring/step-up/g1:apac:0:vp_x',
    '/api/admin/me/keyring/enroll',
    '/api/admin/me/keyring/enroll/g1:apac:0:vp_x',
    '/api/admin/me/keyring/step-up/g1:apac:0:vp_x/response',
    '/api/admin/me/keyring/enroll/g1:apac:0:vp_x/response',
    '/api/admin/me/wallet-credentials',
    '/api/admin/me/wallet-credentials/haip-offer',
    '/api/admin/me/wallet-credentials/refusals',
    '/api/admin/me/wallet-credentials/refusals/capture',
    '/api/admin/me/wallet-credentials/c-1/revoke',
  ])('keeps Admin identity operations platform-owned: %s', (path) => {
    expect(classifyTenantRequestPath(path)).toBe('platform_admin');
  });

  it.each([
    '/api/admin/users',
    '/api/admin/clients',
    '/api/admin/sessions',
    '/api/admin/sessions/session-id',
    '/api/admin/admins',
    '/api/admin/admin-roles',
    '/api/admin/me/passkeys/credential-id/unknown',
    '/api/admin/me/reauth/passkey/unknown',
    '/api/admin/me/step-up/receipts/asp_receipt',
    '/api/admin/me/step-up/approvals/apr_request/cancel/more',
    '/api/admin/me/step-up/approvals/apr_request/approve',
    // Step-up requirements depend on the selected tenant's settings.
    '/api/admin/me/step-up/requirements',
    '/api/admin/me/reauth/second-factor/unknown',
    '/api/admin/me/second-factors/factor-id/unknown',
    '/api/admin/me/second-factors/webauthn/unknown/extra',
    '/api/admin/me/second-factors/totp/unknown',
    '/api/admin/me/second-factors/totp/enroll/other',
    '/api/admin/me/second-factors/totp/verify/extra',
    '/api/admin/me/second-factor-recovery/other',
    '/api/admin/admin-second-factor-recoveries',
    '/api/admin/me/keyring',
    '/api/admin/me/keyring/other',
    '/api/admin/me/keyring/step-up/id/extra',
  ])('retains tenant isolation for tenant operations and adjacent routes: %s', (path) => {
    expect(classifyTenantRequestPath(path)).toBe('tenant_scoped_admin');
  });

  it.each([
    '/admin-init-setup',
    '/api/admin-init-setup/status',
    '/api/admin-init-setup/initialize',
    '/api/admin-init-setup/complete',
  ])('classifies exact initial administrator setup routes as platform-owned: %s', (path) => {
    expect(classifyTenantRequestPath(path)).toBe('platform_admin');
  });

  it.each([
    '/admin-init-setup-other',
    '/api/admin-init-setup/unknown',
    '/api/admin-init-setup/initialize/extra',
    '/authorize',
  ])('does not exempt adjacent or protocol routes from tenant runtime resolution: %s', (path) => {
    expect(classifyTenantRequestPath(path)).toBe('public_protocol_or_rest');
  });

  it.each([
    '/api/admin/invitations/redeem',
    '/api/admin/invitations/passkey/options',
    '/api/admin/invitations/passkey/register',
    '/api/admin/invitations/activate',
  ])('classifies exact invited-administrator enrollment routes as platform-owned: %s', (path) => {
    expect(classifyTenantRequestPath(path)).toBe('platform_admin');
  });

  it.each([
    '/api/admin/invitations',
    '/api/admin/invitations/unknown',
    '/api/admin/invitations/redeem/extra',
    '/api/admin/invitations/passkey',
    '/api/admin/invitations/passkey/options/extra',
    '/api/admin/invitations/activate/extra',
  ])('retains tenant isolation for adjacent invitation routes: %s', (path) => {
    expect(classifyTenantRequestPath(path)).toBe('tenant_scoped_admin');
  });

  it.each([
    '/.well-known/openid-configuration',
    '/.well-known/oauth-authorization-server',
    '/.well-known/oauth-protected-resource/mcp',
    '/.well-known/jwks.json',
    '/.well-known/webfinger',
  ])(
    'classifies public metadata as discovery UI without tenant database resolution: %s',
    (path) => {
      expect(classifyTenantRequestPath(path)).toBe('discovery_ui');
    }
  );

  it('keeps non-metadata protocol routes tenant-runtime scoped', () => {
    expect(classifyTenantRequestPath('/authorize')).toBe('public_protocol_or_rest');
  });

  it.each([
    '/api/admin/tenants/fapi2/lifecycle/jobs',
    '/api/admin/tenants/fapi2/lifecycle/jobs/job-1/retry',
    '/api/admin/tenants/fapi2/lifecycle/suspend',
    '/api/admin/tenants/fapi2/deletion/cancel',
  ])('keeps platform-owned tenant lifecycle routes in tenant inventory: %s', (path) => {
    expect(classifyTenantRequestPath(path)).toBe('tenant_inventory_admin');
    expect(extractTenantScopedPathTenantId(path)).toBe('fapi2');
  });

  it('extracts the explicit tenant from tenant-managed subresources', () => {
    const path = '/api/admin/tenants/fapi2/placement-migrations/latest';
    expect(classifyTenantRequestPath(path)).toBe('tenant_scoped_admin');
    expect(extractTenantScopedPathTenantId(path)).toBe('fapi2');
  });

  describe('where the session of an administrator-own route is checked', () => {
    const HOME = [
      '/api/admin/me/session',
      '/api/admin/me/api-surface',
      '/api/admin/logout',
      '/api/admin/me/reauth/passkey/options',
      '/api/admin/me/reauth/second-factor/verify',
      '/api/admin/me/step-up/receipts',
      '/api/admin/me/step-up/approvals',
      '/api/admin/me/step-up/approvals/apr_1',
      '/api/admin/me/step-up/approvals/apr_1/cancel',
      '/api/admin/me/second-factors',
      '/api/admin/me/second-factors/webauthn/options',
      '/api/admin/me/second-factors/totp/enroll/verify',
      '/api/admin/me/second-factors/factor-1',
      '/api/admin/me/second-factor-recovery',
      '/api/admin/me/second-factor-recovery/complete',
      '/api/admin/me/keyring/enroll',
      '/api/admin/me/keyring/step-up/g1:apac:0:vp_x/response',
      '/api/admin/me/passkeys',
      '/api/admin/me/passkeys/passkey-1',
      '/api/admin/me/wallet-credentials',
      '/api/admin/me/wallet-credentials/haip-offer',
      '/api/admin/me/wallet-credentials/refusals/capture',
      '/api/admin/me/wallet-credentials/cred-1/revoke',
      '/api/admin/me/notice-preferences',
      `/api/admin/agent-login-handoffs/alh_${'a'.repeat(32)}/approve`,
    ];
    // Platform paths whose session is still checked under the tenant of the request.
    const REQUEST = [
      '/api/admin/auth/passkey/options',
      '/api/admin/setup-token/verify',
      '/api/admin/sessions/me',
      '/api/admin/me/agent-consents',
      '/api/admin/me/agent-consents/consent-1',
    ];
    // Adjacent routes: neither the administrator's own nor under the home tenant.
    const TENANT = [
      '/api/admin/me',
      '/api/admin/me/onboarding',
      '/api/admin/me/session/other',
      '/api/admin/me/step-up/approvals/apr_1/approve',
      '/api/admin/me/step-up/requirements',
      '/api/admin/me/wallet-credentials/cred-1',
      '/api/admin/me/keyring/other',
      '/api/admin/logout/all',
      '/api/admin/agent-login-handoffs/alh_short/approve',
      '/api/admin/users',
    ];

    it.each(HOME)('%s: platform path, session under its home tenant', (path) => {
      for (const candidate of [path, `${path}/`]) {
        expect(isAdminHomeSessionPath(candidate)).toBe(true);
        expect(classifyTenantRequestPath(candidate)).toBe('platform_admin');
      }
    });

    it.each(REQUEST)('%s: platform path, session under the request tenant', (path) => {
      expect(isAdminHomeSessionPath(path)).toBe(false);
      expect(classifyTenantRequestPath(path)).toBe('platform_admin');
    });

    it.each(TENANT)('%s: tenant-scoped', (path) => {
      expect(isAdminHomeSessionPath(path)).toBe(false);
      expect(classifyTenantRequestPath(path)).toBe('tenant_scoped_admin');
    });
  });
});

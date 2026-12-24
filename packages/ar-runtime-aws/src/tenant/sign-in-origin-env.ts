/**
 * The plain values of a tenant's Env its sign-in settings are read with: who the tenant is, its
 * issuer and login UI origins, and the switches of a deployment that serves sign-in. One place, so
 * that the admin side judging a settings save reads the settings as the tenant runtime does.
 */
export interface AwsTenantOrigins {
  tenantId: string;
  issuerOrigin: string;
  loginUiOrigin: string;
}

export function awsTenantSignInOriginEnv({
  tenantId,
  issuerOrigin,
  loginUiOrigin,
}: AwsTenantOrigins) {
  const loginOnIssuer = loginUiOrigin === issuerOrigin;
  return {
    DEFAULT_TENANT_ID: tenantId,
    ISSUER_URL: issuerOrigin,
    UI_URL: loginUiOrigin,
    ALLOWED_ORIGINS: loginOnIssuer ? issuerOrigin : `${issuerOrigin},${loginUiOrigin}`,
    LOGIN_UI_ENABLED: 'true',
    LOGIN_UI_EXECUTION_HOST_MODE: loginOnIssuer ? 'issuer' : 'dedicated',
    ENABLE_LOGIN_RUNTIME_FLOW: 'true',
    ENVIRONMENT: 'production',
  };
}

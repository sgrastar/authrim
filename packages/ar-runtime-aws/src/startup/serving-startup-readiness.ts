/** Cold-start readiness of the Lambda serving entries only; never for verification or evidence. */
import type { AwsTenantRuntime } from '../http-runtime';

/** Same shape and safe-identifier rule as admin-http.ts's logFailure. */
function logToleratedFailure(tenantId: string, error: unknown): void {
  const name = error instanceof Error ? error.name : undefined;
  const message = error instanceof Error ? error.message : undefined;
  try {
    process.stderr.write(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: 'ERROR',
        event: 'authrim.aws_startup_tenant_readiness_failure',
        tenantId,
        errorName: name && /^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(name) ? name : 'unknown',
        ...(message && /^[a-z0-9_]{1,80}$/u.test(message) ? { errorCode: message } : {}),
      }) + '\n'
    );
  } catch {
    // A diagnostic failure must not change initialization.
  }
}

/**
 * A tenant without an Admin API must be fully ready, as before. A tenant with one must have
 * the admin side ready (snapshot, runtime schema, auth-state store); a failure of its own
 * readiness (SAML login flow, settings, event policy, providers) is logged and does not stop
 * the console. Tenant requests stay closed: http-runtime.ts checks assertReady on each one.
 */
export async function assertAwsServingStartupReady(tenant: AwsTenantRuntime): Promise<void> {
  if (!tenant.admin) {
    await tenant.assertReady();
    return;
  }
  await tenant.admin.assertReady();
  try {
    await tenant.assertReady();
  } catch (error) {
    logToleratedFailure(tenant.tenantId, error);
  }
}

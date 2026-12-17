/** The `/health/ready` answer of a fresh environment: the console's readiness, then the tenant's. */
import { fetchAwsAdminReadiness } from '../admin/admin-http';
import type { AwsFreshReadiness } from '../http-runtime';
import type { TenantPhase, TenantPhaseReader } from './tenant-phase';
import type { TenantReadiness } from './tenant-readiness';

function health(status: number, body: Record<string, string>): Response {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

/**
 * `GET /health/ready` on a host with the issuer role: the console's readiness first (its own
 * answer where the host is also the console's; a failure answers 503 as before), then the
 * tenant's:
 * - `bootstrapping` (no phase row yet): 200, `tenant: 'bootstrapping'`;
 * - a phase that cannot be read: 503, `tenant: 'unavailable'` (its routes refuse as not enabled);
 * - `prepared` and ready: 200, `tenant: 'bootstrapping'` (its routes still refuse);
 * - `enabled` and ready: 200, `tenant: 'ready'`;
 * - `prepared` or `enabled` and not ready: 503, `tenant: 'unavailable'`.
 * The body never says why; the reason is the readiness code, kept out of public answers.
 */
export function createAwsFreshHealthReadiness(tenant: {
  phase: TenantPhaseReader;
  readiness: TenantReadiness;
}): AwsFreshReadiness {
  return async ({ request, host, platformAdmin }) => {
    if (host.roles.has('admin')) {
      const admin = await fetchAwsAdminReadiness(request, platformAdmin);
      if (!admin.ok) return admin;
    } else {
      try {
        await platformAdmin.admin.assertReady();
      } catch {
        return health(503, { error: 'temporarily_unavailable' });
      }
    }
    let phase: TenantPhase;
    try {
      phase = await tenant.phase.read();
    } catch {
      // No row reads as `bootstrapping`; only a failed read lands here. The reader never keeps a
      // failure, so the next request reads again.
      return health(503, { status: 'unavailable', admin: 'ready', tenant: 'unavailable' });
    }
    if (phase === 'bootstrapping')
      return health(200, { status: 'ready', admin: 'ready', tenant: 'bootstrapping' });
    try {
      await tenant.readiness.check();
    } catch {
      return health(503, { status: 'unavailable', admin: 'ready', tenant: 'unavailable' });
    }
    return health(200, {
      status: 'ready',
      admin: 'ready',
      tenant: phase === 'enabled' ? 'ready' : 'bootstrapping',
    });
  };
}

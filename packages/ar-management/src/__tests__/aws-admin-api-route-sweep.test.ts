// Every route the real Admin API app registers, against the AWS profiles: deny by default. Under
// `m1_settings` the only change a request can reach is saving the platform environment banner;
// under `m0` none but signing out. A route added to the app later is refused unless a profile
// names it, and this sweep lists it if one does by accident.
import { describe, expect, it } from 'vitest';
import { app } from '../index';
import { AWS_ADMIN_API_PROFILES, isAwsAdminApiRoute } from '../aws-admin-api';

const WRITES = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const READS = new Set(['GET', 'HEAD']);

/** A registered path with each parameter (`:name`, `:name{re}`) and wildcard filled in. */
function concrete(path: string): string {
  return path
    .replace(/:([A-Za-z0-9_]+)(\{[^}]*\})?\??/gu, (_all, name: string) =>
      name === 'category' ? 'environment-banner' : `${name}-1`
    )
    .replace(/\*/gu, 'any');
}

function registered(methods: ReadonlySet<string>) {
  return [
    ...new Set(
      app.routes
        .filter((route) => methods.has(route.method))
        .map((route) => `${route.method} ${concrete(route.path)}`)
    ),
  ].sort();
}

function reachable(entries: readonly string[], profile: keyof typeof AWS_ADMIN_API_PROFILES) {
  return entries.filter((entry) => {
    const space = entry.indexOf(' ');
    return isAwsAdminApiRoute(entry.slice(0, space), entry.slice(space + 1), profile);
  });
}

describe('the AWS Admin API profiles against every registered route', () => {
  const writes = registered(WRITES);

  it('sweeps the whole app', () => {
    expect(writes.length).toBeGreaterThan(300);
    expect(writes).toContain('PATCH /api/admin/platform/settings/environment-banner');
  });

  it('reaches no write under m0 but signing out', () => {
    expect(reachable(writes, 'm0')).toEqual(['POST /api/admin/logout']);
  });

  it('reaches no write under m1_settings but signing out and saving the environment banner', () => {
    expect(reachable(writes, 'm1_settings')).toEqual([
      'PATCH /api/admin/platform/settings/environment-banner',
      'POST /api/admin/logout',
    ]);
  });

  it('reaches the reads of m0 under m1_settings, plus the admin audit list (not its detail)', () => {
    const reads = registered(READS);
    expect(reachable(reads, 'm1_settings')).toEqual(
      [...reachable(reads, 'm0'), 'GET /api/admin/admin-audit-log'].sort()
    );
    expect(reads).toContain('GET /api/admin/admin-audit-log/id-1');
    expect(reachable(reads, 'm1_settings')).not.toContain('GET /api/admin/admin-audit-log/id-1');
  });
});

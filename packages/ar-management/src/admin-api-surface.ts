import type { Context } from 'hono';
import type { Env } from '@authrim/ar-lib-core';

/**
 * GET /api/admin/me/api-surface
 *
 * Which Admin API routes this deployment serves: all of them, or the ones an ingress in front of
 * the app says it lets through. It only informs the console; the ingress enforces its own list.
 */
export function adminApiSurfaceHandler(c: Context<{ Bindings: Env }>) {
  const surface = c.env.ADMIN_API_SURFACE;
  if (!surface) return c.json({ surface: 'full' });
  return c.json({ surface: 'listed', exact: surface.exact, patterns: surface.patterns });
}

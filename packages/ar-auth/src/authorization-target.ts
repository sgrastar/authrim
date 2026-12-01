/** Resolve the single access-token target before the authorization grant is created. */
export function resolveAuthorizationTarget(
  client: {
    default_resource?: unknown;
    default_audience?: unknown;
    allowed_token_exchange_resources?: string[];
  },
  resource: unknown,
  audience: unknown
): { ok: true; resource?: string } | { ok: false; description: string } {
  const resources = resource === undefined ? [] : Array.isArray(resource) ? resource : [resource];
  if (Array.isArray(resource) && resource.length === 0)
    return { ok: false, description: 'Invalid target resource' };
  if (resources.some((value) => typeof value !== 'string' || !value || value.trim() !== value))
    return { ok: false, description: 'Invalid target resource' };
  const targets = [...new Set(resources as string[])];
  if (targets.length > 1)
    return {
      ok: false,
      description: 'Only one target resource is supported per authorization grant',
    };
  if (targets.length) {
    try {
      const url = new URL(targets[0]);
      if (url.hash || targets[0].includes('#')) throw new Error('fragment');
    } catch {
      return { ok: false, description: 'resource must be an absolute URI without a fragment' };
    }
  }
  if (
    audience !== undefined &&
    (typeof audience !== 'string' || !audience || audience.trim() !== audience)
  )
    return { ok: false, description: 'Invalid target audience' };
  if (targets.length && audience !== undefined && targets[0] !== audience)
    return {
      ok: false,
      description: 'resource and audience identify different access token targets',
    };
  const target =
    targets[0] ??
    audience ??
    (typeof client.default_resource === 'string' && client.default_resource
      ? client.default_resource
      : undefined) ??
    (typeof client.default_audience === 'string' && client.default_audience
      ? client.default_audience
      : undefined);
  const allowed = client.allowed_token_exchange_resources ?? [];
  if (target && allowed.length && !allowed.includes(target))
    return { ok: false, description: 'Requested audience/resource is not allowed' };
  return { ok: true, resource: target };
}

/**
 * Side effects of a request that a port-based runtime must report instead of swallowing.
 *
 * An effect is `required` (the request must not succeed without it) or `telemetry` (the request
 * never fails because of it, but the failure is logged and counted). On a runtime without ports
 * (Cloudflare) neither helper changes behaviour: the effect runs exactly as the caller wrote it.
 *
 * Nothing calls these helpers yet. Planned adopters: session-client and `sid` alias (token and
 * authorize), passkey success (direct auth), consent items and consent record (consent), family
 * index and `token.*` events (token refresh).
 */

import type { Env } from '../types/env';
import { createLogger } from './logger';
import { RuntimePortUnavailableError } from './runtime-ports';

export type EffectClass = 'required' | 'telemetry';

export type ReportedEffectName =
  | 'family_index'
  | 'session_client'
  | 'sid_alias'
  | 'token_events'
  | 'passkey_success'
  | 'consent_items'
  | 'consent_record';

export const EFFECT_CLASSIFICATION: Readonly<Record<ReportedEffectName, EffectClass>> =
  Object.freeze({
    family_index: 'required',
    session_client: 'required',
    sid_alias: 'required',
    token_events: 'telemetry',
    passkey_success: 'telemetry',
    consent_items: 'telemetry',
    consent_record: 'required',
  });

const log = createLogger().module('REPORTED-EFFECT');

const failures = new Map<ReportedEffectName, number>();

/** How many failures of an effect were reported by this isolate. */
export function reportedEffectFailureCount(effect: ReportedEffectName): number {
  return failures.get(effect) ?? 0;
}

function hasPorts(env: Pick<Env, 'AUTH_RUNTIME_PORTS'>): boolean {
  return Boolean(env.AUTH_RUNTIME_PORTS);
}

/**
 * Run a telemetry effect. With ports: it never throws, and a failure is logged as
 * `effect_failed` and counted. Without ports the effect is handed to `waitUntil` (or started)
 * unchanged.
 */
export function reportedEffect(
  env: Pick<Env, 'AUTH_RUNTIME_PORTS'>,
  effect: ReportedEffectName,
  run: () => Promise<unknown>,
  ctx?: { waitUntil(promise: Promise<unknown>): void }
): void {
  if (!hasPorts(env)) {
    const pending = run();
    if (ctx) ctx.waitUntil(pending);
    return;
  }
  const reported = (async () => run())().catch((error: unknown) => {
    failures.set(effect, reportedEffectFailureCount(effect) + 1);
    log.error(
      'effect_failed',
      { metric: 'effect_failed', effect, classification: EFFECT_CLASSIFICATION[effect] },
      error instanceof Error ? error : new Error(String(error))
    );
  });
  if (ctx) ctx.waitUntil(reported);
}

/**
 * Run a required effect. With ports a failure throws `<effect>_unavailable` (the caller answers
 * 503); without ports the effect's own result or error passes through.
 */
export async function requiredEffect<T>(
  env: Pick<Env, 'AUTH_RUNTIME_PORTS'>,
  effect: ReportedEffectName,
  run: () => Promise<T>
): Promise<T> {
  if (!hasPorts(env)) return run();
  try {
    return await run();
  } catch (error) {
    failures.set(effect, reportedEffectFailureCount(effect) + 1);
    log.error(
      'effect_failed',
      { metric: 'effect_failed', effect, classification: EFFECT_CLASSIFICATION[effect] },
      error instanceof Error ? error : new Error(String(error))
    );
    throw new RuntimePortUnavailableError(effect);
  }
}

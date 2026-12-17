import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EFFECT_CLASSIFICATION,
  reportedEffect,
  reportedEffectFailureCount,
  requiredEffect,
} from '../reported-effect';
import { RuntimePortUnavailableError } from '../runtime-ports';

const withPorts = { AUTH_RUNTIME_PORTS: {} as never };
const withoutPorts = {};

afterEach(() => vi.restoreAllMocks());

describe('effect classification', () => {
  it('lists each effect with its class', () => {
    expect(EFFECT_CLASSIFICATION).toEqual({
      family_index: 'required',
      session_client: 'required',
      oidc_sid_alias: 'required',
      token_events: 'telemetry',
      passkey_success: 'telemetry',
      consent_items: 'telemetry',
      consent_record: 'required',
    });
  });
});

describe('reportedEffect (telemetry)', () => {
  it('with ports, a failing effect never throws, is counted and hands a settled promise to waitUntil', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const waitUntil = vi.fn();
    const before = reportedEffectFailureCount('token_events');
    expect(() =>
      reportedEffect(
        withPorts,
        'token_events',
        async () => {
          throw new Error('store down');
        },
        { waitUntil }
      )
    ).not.toThrow();
    expect(waitUntil).toHaveBeenCalledOnce();
    await expect(waitUntil.mock.calls[0][0]).resolves.toBeUndefined();
    expect(reportedEffectFailureCount('token_events')).toBe(before + 1);
  });

  it('with ports, a synchronous throw inside the effect is also contained', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const waitUntil = vi.fn();
    reportedEffect(
      withPorts,
      'consent_items',
      () => {
        throw new Error('sync');
      },
      { waitUntil }
    );
    await expect(waitUntil.mock.calls[0][0]).resolves.toBeUndefined();
  });

  it('with ports, a succeeding effect is not counted', async () => {
    const waitUntil = vi.fn();
    const before = reportedEffectFailureCount('passkey_success');
    reportedEffect(withPorts, 'passkey_success', async () => 'ok', { waitUntil });
    await waitUntil.mock.calls[0][0];
    expect(reportedEffectFailureCount('passkey_success')).toBe(before);
  });

  it('without ports, the effect runs as written: its own promise goes to waitUntil, failures untouched', async () => {
    const waitUntil = vi.fn();
    const failure = new Error('raw');
    reportedEffect(withoutPorts, 'token_events', () => Promise.reject(failure), { waitUntil });
    await expect(waitUntil.mock.calls[0][0]).rejects.toBe(failure);
  });
});

describe('requiredEffect', () => {
  it('with ports, a failure becomes <effect>_unavailable and is counted', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const before = reportedEffectFailureCount('family_index');
    const error = await requiredEffect(withPorts, 'family_index', async () => {
      throw new Error('store down');
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RuntimePortUnavailableError);
    expect((error as RuntimePortUnavailableError).code).toBe('family_index_unavailable');
    expect(reportedEffectFailureCount('family_index')).toBe(before + 1);
  });

  it('with ports, a success returns the result', async () => {
    await expect(requiredEffect(withPorts, 'consent_record', async () => 42)).resolves.toBe(42);
  });

  it('without ports, the effect result and error pass through unchanged', async () => {
    await expect(requiredEffect(withoutPorts, 'session_client', async () => 'x')).resolves.toBe(
      'x'
    );
    const failure = new Error('raw');
    await expect(
      requiredEffect(withoutPorts, 'session_client', () => Promise.reject(failure))
    ).rejects.toBe(failure);
  });
});

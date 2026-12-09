import { describe, expect, it } from 'vitest';
import type { CloudflareApiCallResult } from '../core/cloudflare.js';
import {
  emailSendingDomainMessage,
  ensureEmailSendingDomain,
  ensureEmailSendingDomainForDeploy,
  ensureEmailSendingDomainSafely,
  inspectEmailSendingDomain,
  inspectEmailSendingDomainSafely,
  readEmailSendingLimits,
  sendingDomainOf,
  zoneCandidates,
  type EmailSendingDomainDependencies,
} from '../core/email-sending-domain.js';

const ZONE_ID = 'zone-1';
const ACCOUNT_ID = 'acct-1';
const zonePath = (name: string) => `zones?name=${name}&account.id=${ACCOUNT_ID}`;
const LIST = `zones/${ZONE_ID}/email/sending/subdomains`;
const PREVIEW = `${LIST}/preview`;

interface Call {
  method: string;
  path: string;
  body?: unknown;
  retryMode: string;
}

type Reply = CloudflareApiCallResult<unknown> | Error;

function response(result: unknown, status = 200, errors?: unknown[]): Reply {
  return {
    kind: 'response',
    status,
    ok: status >= 200 && status < 300,
    data: { success: status >= 200 && status < 300, result, ...(errors ? { errors } : {}) },
  };
}

/** What the zone lookup sees: an account id (or none) and one reply per candidate name. */
interface ZoneSetup {
  accountId: string | null;
  zones: Record<string, Reply[]>;
}

const zoneRecord = (name: string, status = 'active', accountId = ACCOUNT_ID) => ({
  id: ZONE_ID,
  name,
  status,
  account: { id: accountId },
});

function zoneFound(status = 'active'): ZoneSetup {
  return {
    accountId: ACCOUNT_ID,
    zones: { [`GET ${zonePath('example.com')}`]: [response([zoneRecord('example.com', status)])] },
  };
}

/** Replies are consumed in order per `METHOD path`; a missing reply fails the test. */
function fakeDeps(
  zone: ZoneSetup,
  extra: Record<string, Reply[]>
): { deps: EmailSendingDomainDependencies; calls: Call[] } {
  const calls: Call[] = [];
  const replies: Record<string, Reply[]> = { ...zone.zones, ...extra };
  const deps: EmailSendingDomainDependencies = {
    accountId: async () => zone.accountId,
    api: async <T>(
      path: string,
      request: { method?: string; body?: unknown },
      options: { retryMode: string }
    ) => {
      const method = request.method ?? 'GET';
      if (!path.startsWith('zones?')) {
        calls.push({ method, path, body: request.body, retryMode: options.retryMode });
      }
      const next = replies[`${method} ${path}`]?.shift();
      if (!next) throw new Error(`unexpected call: ${method} ${path}`);
      if (next instanceof Error) throw next;
      return next as CloudflareApiCallResult<T>;
    },
  };
  return { deps, calls };
}

/** As the API reference describes it: the identifier is `tag`. */
const subdomain = (name: string, enabled = true) => ({ tag: `id-${name}`, name, enabled });
const healthy = () => response({ records: [], errors: [] });

describe('zoneCandidates', () => {
  it('lists the domain and each parent with two labels or more', () => {
    expect(zoneCandidates('a.b.example.com')).toEqual([
      'a.b.example.com',
      'b.example.com',
      'example.com',
    ]);
    expect(zoneCandidates('example.com')).toEqual(['example.com']);
  });
});

describe('sendingDomainOf', () => {
  it('returns the lower-case domain of the address', () => {
    expect(sendingDomainOf('NoReply@Mail.Example.COM')).toBe('mail.example.com');
    expect(sendingDomainOf('a@b@example.com.')).toBe('example.com');
  });

  it('rejects addresses without a usable domain', () => {
    for (const value of ['', 'noreply', '@example.com', 'a@localhost', 'a@exa mple.com', 'a@']) {
      expect(sendingDomainOf(value)).toBeNull();
    }
  });
});

describe('inspectEmailSendingDomain', () => {
  it('reports ready for an enabled domain whose DNS check is clean, without writing', async () => {
    const { deps, calls } = fakeDeps(zoneFound(), {
      [`GET ${LIST}`]: [response([subdomain('other.example.com'), subdomain('Example.com')])],
      [`POST ${PREVIEW}`]: [healthy()],
    });
    await expect(inspectEmailSendingDomain('noreply@example.com', deps)).resolves.toEqual({
      domain: 'example.com',
      zoneId: ZONE_ID,
      zoneName: 'example.com',
      subdomainId: 'id-Example.com',
      status: 'ready',
      dnsChecked: true,
    });
    expect(calls.map((call) => `${call.method} ${call.path} ${call.retryMode}`)).toEqual([
      `GET ${LIST} read`,
      `POST ${PREVIEW} read`,
    ]);
    expect(calls[1].body).toEqual({ name: 'example.com' });
  });

  it('matches the exact domain only: a parent or child domain does not count', async () => {
    const zone = zoneFound();
    zone.zones[`GET ${zonePath('mail.example.com')}`] = [response([])];
    const { deps } = fakeDeps(zone, {
      [`GET ${LIST}`]: [response([subdomain('example.com'), subdomain('a.mail.example.com')])],
    });
    const state = await inspectEmailSendingDomain('noreply@mail.example.com', deps);
    expect(state.status).toBe('not_onboarded');
    expect(state.subdomainId).toBeUndefined();
  });

  it('reports the DNS records Cloudflare says are missing', async () => {
    const missing = { name: 'cf-bounce.example.com', content: 'route1.', type: 'MX', priority: 22 };
    const { deps } = fakeDeps(zoneFound(), {
      [`GET ${LIST}`]: [response([subdomain('example.com')])],
      [`POST ${PREVIEW}`]: [
        response({ errors: [{ code: 'mx.missing', missing }, { code: 'dkim.missing' }] }),
      ],
    });
    const state = await inspectEmailSendingDomain('noreply@example.com', deps);
    expect(state.status).toBe('dns_incomplete');
    expect(state.dnsIssues).toEqual([
      { code: 'mx.missing', record: missing },
      { code: 'dkim.missing' },
    ]);
  });

  it('stays ready but unchecked when the DNS check cannot be read', async () => {
    for (const preview of [new Error('timeout'), response(null, 500), response({})]) {
      const { deps } = fakeDeps(zoneFound(), {
        [`GET ${LIST}`]: [response([subdomain('example.com')])],
        [`POST ${PREVIEW}`]: [preview],
      });
      const state = await inspectEmailSendingDomain('noreply@example.com', deps);
      expect(state).toMatchObject({ status: 'ready', dnsChecked: false });
    }
  });

  it('reads the identifier from `id` when a reply has no `tag`', async () => {
    const { deps } = fakeDeps(zoneFound(), {
      [`GET ${LIST}`]: [response([{ id: 'live-id', name: 'example.com', enabled: true }])],
      [`POST ${PREVIEW}`]: [healthy()],
    });
    const state = await inspectEmailSendingDomain('noreply@example.com', deps);
    expect(state).toMatchObject({ status: 'ready', subdomainId: 'live-id' });
  });

  it('reports a listed domain without any identifier as unavailable', async () => {
    const { deps } = fakeDeps(zoneFound(), {
      [`GET ${LIST}`]: [response([{ name: 'example.com', enabled: true }])],
    });
    const state = await inspectEmailSendingDomain('noreply@example.com', deps);
    expect(state.status).toBe('unavailable');
  });

  it('reports a domain whose sending is turned off, without a DNS check', async () => {
    const { deps, calls } = fakeDeps(zoneFound(), {
      [`GET ${LIST}`]: [response([subdomain('example.com', false)])],
    });
    const state = await inspectEmailSendingDomain('noreply@example.com', deps);
    expect(state.status).toBe('disabled');
    expect(calls).toHaveLength(1);
  });

  it('looks in the deploy account only, from the domain up to its parents', async () => {
    const seen: string[] = [];
    const deps: EmailSendingDomainDependencies = {
      accountId: async () => ACCOUNT_ID,
      api: async <T>(path: string) => {
        seen.push(path);
        return response([]) as CloudflareApiCallResult<T>;
      },
    };
    const state = await inspectEmailSendingDomain('noreply@a.mail.example.com', deps);
    expect(state).toEqual({ domain: 'a.mail.example.com', status: 'zone_not_found' });
    expect(seen).toEqual([
      zonePath('a.mail.example.com'),
      zonePath('mail.example.com'),
      zonePath('example.com'),
    ]);
  });

  it('uses the most specific zone: a subdomain that is a zone of its own', async () => {
    const { deps } = fakeDeps(
      {
        accountId: ACCOUNT_ID,
        zones: {
          [`GET ${zonePath('mail.example.com')}`]: [response([zoneRecord('mail.example.com')])],
        },
      },
      {
        [`GET ${LIST}`]: [response([subdomain('mail.example.com')])],
        [`POST ${PREVIEW}`]: [healthy()],
      }
    );
    const state = await inspectEmailSendingDomain('noreply@mail.example.com', deps);
    expect(state).toMatchObject({ status: 'ready', zoneName: 'mail.example.com' });
  });

  it('ignores a zone of another account even when the lookup returns it', async () => {
    const { deps, calls } = fakeDeps(
      {
        accountId: ACCOUNT_ID,
        zones: {
          [`GET ${zonePath('example.com')}`]: [
            response([zoneRecord('example.com', 'active', 'acct-other')]),
          ],
        },
      },
      {}
    );
    const result = await ensureEmailSendingDomain('noreply@example.com', deps);
    expect(result).toMatchObject({ status: 'zone_not_found', action: 'none' });
    expect(calls).toHaveLength(0);
  });

  it('does not look for a zone when the deploy account is not known', async () => {
    for (const accountId of [
      async () => null,
      async () => {
        throw new Error('whoami failed');
      },
    ]) {
      let called = 0;
      const deps: EmailSendingDomainDependencies = {
        accountId,
        api: async () => {
          called++;
          throw new Error('must not be called');
        },
      };
      const result = await ensureEmailSendingDomain('noreply@example.com', deps);
      expect(result).toMatchObject({ status: 'not_signed_in', action: 'none' });
      expect(called).toBe(0);
    }
  });

  it.each([
    [response(null, 403), 'forbidden'],
    [response(null, 401), 'forbidden'],
    [response(null, 500, [{ code: 7, message: 'down' }]), 'unavailable'],
    [new Error('network failure'), 'unavailable'],
    [{ kind: 'no_token' } as const, 'not_signed_in'],
  ])('maps a failed zone lookup to a status (%#)', async (reply, status) => {
    const { deps, calls } = fakeDeps(
      { accountId: ACCOUNT_ID, zones: { [`GET ${zonePath('example.com')}`]: [reply] } },
      {}
    );
    const state = await inspectEmailSendingDomain('noreply@example.com', deps);
    expect(state.status).toBe(status);
    expect(calls).toHaveLength(0);
  });

  it('does not use a zone that is not active yet', async () => {
    const { deps, calls } = fakeDeps(zoneFound('pending'), {});
    const state = await inspectEmailSendingDomain('noreply@example.com', deps);
    expect(state).toMatchObject({ status: 'zone_not_active', zoneId: ZONE_ID });
    expect(calls).toHaveLength(0);
  });

  it.each([
    [response(null, 403), 'forbidden'],
    [response(null, 401), 'forbidden'],
    [response(null, 500, [{ code: 1, message: 'boom' }]), 'unavailable'],
    [response({ not: 'a list' }), 'unavailable'],
    [new Error('network failure'), 'unavailable'],
    [{ kind: 'no_token' } as const, 'not_signed_in'],
  ])('maps a failed list to a status (%#)', async (list, status) => {
    const { deps } = fakeDeps(zoneFound(), { [`GET ${LIST}`]: [list] });
    const state = await inspectEmailSendingDomain('noreply@example.com', deps);
    expect(state.status).toBe(status);
  });

  it('includes Cloudflare error codes in the detail', async () => {
    const { deps } = fakeDeps(zoneFound(), {
      [`GET ${LIST}`]: [response(null, 400, [{ code: 2001, message: 'not entitled' }])],
    });
    const state = await inspectEmailSendingDomain('noreply@example.com', deps);
    expect(state.detail).toBe('HTTP 400: [2001] not entitled');
  });

  it('reports an invalid From address without calling Cloudflare', async () => {
    const { deps, calls } = fakeDeps(zoneFound(), {});
    const state = await inspectEmailSendingDomain('not-an-address', deps);
    expect(state.status).toBe('unavailable');
    expect(calls).toHaveLength(0);
  });
});

describe('ensureEmailSendingDomain', () => {
  it('onboards a missing domain once and reads it back', async () => {
    const { deps, calls } = fakeDeps(zoneFound(), {
      [`GET ${LIST}`]: [response([]), response([subdomain('example.com')])],
      [`POST ${LIST}`]: [response(subdomain('example.com'))],
      [`POST ${PREVIEW}`]: [healthy()],
    });
    const result = await ensureEmailSendingDomain('noreply@example.com', deps);
    expect(result).toMatchObject({
      action: 'created',
      status: 'ready',
      dnsChecked: true,
      subdomainId: 'id-example.com',
    });
    const create = calls.filter((call) => call.method === 'POST' && call.path === LIST);
    expect(create).toHaveLength(1);
    expect(create[0]).toMatchObject({
      body: { name: 'example.com' },
      retryMode: 'non_idempotent_mutation',
    });
  });

  it.each(['ready', 'dns_incomplete', 'disabled'])(
    'never creates when the domain exists (%s)',
    async (status) => {
      const { deps, calls } = fakeDeps(zoneFound(), {
        [`GET ${LIST}`]: [response([subdomain('example.com', status !== 'disabled')])],
        [`POST ${PREVIEW}`]: [
          status === 'dns_incomplete' ? response({ errors: [{ code: 'spf.missing' }] }) : healthy(),
        ],
      });
      const result = await ensureEmailSendingDomain('noreply@example.com', deps);
      expect(result).toMatchObject({ action: 'existing', status });
      expect(calls.some((call) => call.method === 'POST' && call.path === LIST)).toBe(false);
    }
  );

  it('does nothing when no zone is found', async () => {
    const { deps, calls } = fakeDeps(
      { accountId: ACCOUNT_ID, zones: { [`GET ${zonePath('example.com')}`]: [response([])] } },
      {}
    );
    const result = await ensureEmailSendingDomain('noreply@example.com', deps);
    expect(result).toMatchObject({ status: 'zone_not_found', action: 'none' });
    expect(calls).toHaveLength(0);
  });

  it('adopts a domain that another run created in the meantime', async () => {
    const { deps } = fakeDeps(zoneFound(), {
      [`GET ${LIST}`]: [response([]), response([subdomain('example.com')])],
      [`POST ${LIST}`]: [
        response(null, 409, [{ code: 2040, message: 'Subdomain already exists' }]),
      ],
      [`POST ${PREVIEW}`]: [healthy()],
    });
    const result = await ensureEmailSendingDomain('noreply@example.com', deps);
    expect(result).toMatchObject({ action: 'existing', status: 'ready' });
  });

  it('treats a lost create reply as created when the domain is listed afterwards', async () => {
    const { deps, calls } = fakeDeps(zoneFound(), {
      [`GET ${LIST}`]: [response([]), response([subdomain('example.com')])],
      [`POST ${LIST}`]: [new Error('request timeout')],
      [`POST ${PREVIEW}`]: [healthy()],
    });
    const result = await ensureEmailSendingDomain('noreply@example.com', deps);
    expect(result).toMatchObject({ action: 'created', status: 'ready' });
    expect(calls.filter((call) => call.method === 'POST' && call.path === LIST)).toHaveLength(1);
  });

  it('reports a lost create reply as unavailable when the domain is still absent', async () => {
    const { deps } = fakeDeps(zoneFound(), {
      [`GET ${LIST}`]: [response([]), response([])],
      [`POST ${LIST}`]: [new Error('request timeout')],
    });
    const result = await ensureEmailSendingDomain('noreply@example.com', deps);
    expect(result).toMatchObject({
      action: 'none',
      status: 'unavailable',
      detail: 'request timeout',
    });
  });

  it('reports a refused create with Cloudflare’s reason', async () => {
    const { deps } = fakeDeps(zoneFound(), {
      [`GET ${LIST}`]: [response([]), response([])],
      [`POST ${LIST}`]: [response(null, 400, [{ code: 2007, message: 'plan required' }])],
    });
    const result = await ensureEmailSendingDomain('noreply@example.com', deps);
    expect(result).toMatchObject({
      action: 'none',
      status: 'unavailable',
      detail: 'HTTP 400: [2007] plan required',
    });
  });

  it('reports a create the credential may not make as forbidden', async () => {
    const { deps } = fakeDeps(zoneFound(), {
      [`GET ${LIST}`]: [response([]), response([])],
      [`POST ${LIST}`]: [response(null, 403)],
    });
    const result = await ensureEmailSendingDomain('noreply@example.com', deps);
    expect(result).toMatchObject({ action: 'none', status: 'forbidden' });
  });

  it('keeps the create failure when the read-back fails too', async () => {
    const { deps } = fakeDeps(zoneFound(), {
      [`GET ${LIST}`]: [response([]), response(null, 500)],
      [`POST ${LIST}`]: [new Error('request timeout')],
    });
    const result = await ensureEmailSendingDomain('noreply@example.com', deps);
    expect(result).toMatchObject({
      action: 'none',
      status: 'unavailable',
      detail: 'request timeout',
    });
  });

  it('reports dns_incomplete after creating when records are still missing', async () => {
    const { deps } = fakeDeps(zoneFound(), {
      [`GET ${LIST}`]: [response([]), response([subdomain('example.com')])],
      [`POST ${LIST}`]: [response(subdomain('example.com'))],
      [`POST ${PREVIEW}`]: [response({ errors: [{ code: 'dkim.missing' }] })],
    });
    const result = await ensureEmailSendingDomain('noreply@example.com', deps);
    expect(result).toMatchObject({ action: 'created', status: 'dns_incomplete' });
  });
});

describe('emailSendingDomainMessage for an unread DNS check', () => {
  it('warns instead of reporting the domain as ready', () => {
    for (const action of ['created', 'existing'] as const) {
      expect(
        emailSendingDomainMessage({
          domain: 'example.com',
          status: 'ready',
          dnsChecked: false,
          action,
        })
      ).toEqual({
        level: 'warning',
        key: 'emailSendingDomain.dnsUnchecked',
        params: { domain: 'example.com' },
      });
    }
  });
});

describe('callers that must not fail', () => {
  const boom = async () => {
    throw new Error('unexpected bug');
  };

  it('turns a throwing inspect or ensure into an unavailable result', async () => {
    await expect(inspectEmailSendingDomainSafely('noreply@example.com', boom)).resolves.toEqual({
      domain: 'example.com',
      status: 'unavailable',
      detail: 'unexpected bug',
    });
    await expect(ensureEmailSendingDomainSafely('noreply@example.com', boom)).resolves.toEqual({
      domain: 'example.com',
      status: 'unavailable',
      detail: 'unexpected bug',
      action: 'none',
    });
  });

  const email = { provider: 'cloudflare', fromAddress: ' noreply@example.com ' };

  it('runs the deploy step once with the trimmed From address', async () => {
    const seen: string[] = [];
    const result = await ensureEmailSendingDomainForDeploy(
      { email, dryRun: false, resume: false },
      async (fromAddress) => {
        seen.push(fromAddress);
        return { domain: 'example.com', status: 'ready', dnsChecked: true, action: 'created' };
      }
    );
    expect(seen).toEqual(['noreply@example.com']);
    expect(result).toMatchObject({ action: 'created', status: 'ready' });
  });

  it('does not stop a deployment when the step throws', async () => {
    await expect(
      ensureEmailSendingDomainForDeploy({ email, dryRun: false, resume: false }, boom)
    ).resolves.toMatchObject({ status: 'unavailable', action: 'none' });
  });

  it.each([
    ['a dry run', { email, dryRun: true, resume: false }],
    ['a resumed deployment', { email, dryRun: false, resume: true }],
    ['another provider', { email: { ...email, provider: 'resend' }, dryRun: false, resume: false }],
    ['no From address', { email: { provider: 'cloudflare' }, dryRun: false, resume: false }],
    [
      'a blank From address',
      { email: { ...email, fromAddress: '  ' }, dryRun: false, resume: false },
    ],
    ['no email settings', { email: undefined, dryRun: false, resume: false }],
  ])('does nothing for %s', async (_name, input) => {
    let called = 0;
    const result = await ensureEmailSendingDomainForDeploy(input, async () => {
      called++;
      throw new Error('must not be called');
    });
    expect(result).toBeNull();
    expect(called).toBe(0);
  });
});

describe('readEmailSendingLimits', () => {
  it('reads the quota, usage and recipient mode', async () => {
    const { deps, calls } = fakeDeps(zoneFound(), {
      'GET accounts/acct-1/email/sending/limits': [
        response({
          quota: { value: 1000, unit: 'day' },
          usage: { sent: 3, over_quota: false, resets_at: 'later' },
          recipient_mode: 'verified_only',
        }),
      ],
    });
    await expect(readEmailSendingLimits('acct-1', deps)).resolves.toEqual({
      quota: { value: 1000, unit: 'day' },
      sent: 3,
      overQuota: false,
      recipientMode: 'verified_only',
    });
    expect(calls[0].retryMode).toBe('read');
  });

  it('returns null when the limits cannot be read', async () => {
    for (const reply of [new Error('down'), response(null, 403), { kind: 'no_token' } as const]) {
      const { deps } = fakeDeps(zoneFound(), {
        'GET accounts/acct-1/email/sending/limits': [reply],
      });
      await expect(readEmailSendingLimits('acct-1', deps)).resolves.toBeNull();
    }
  });
});

describe('emailSendingDomainMessage', () => {
  const base = { domain: 'example.com' };

  it('says ready for an existing ready domain and created when setup registered it', () => {
    expect(emailSendingDomainMessage({ ...base, status: 'ready' })).toEqual({
      level: 'ok',
      key: 'emailSendingDomain.ready',
      params: { domain: 'example.com' },
    });
    expect(emailSendingDomainMessage({ ...base, status: 'ready', action: 'existing' }).key).toBe(
      'emailSendingDomain.ready'
    );
    expect(emailSendingDomainMessage({ ...base, status: 'ready', action: 'created' })).toEqual({
      level: 'ok',
      key: 'emailSendingDomain.created',
      params: { domain: 'example.com' },
    });
  });

  it('lists the DNS issue codes', () => {
    const state = {
      ...base,
      status: 'dns_incomplete' as const,
      dnsIssues: [{ code: 'mx.missing' }, { code: 'dkim.missing' }],
    };
    expect(emailSendingDomainMessage(state)).toEqual({
      level: 'warning',
      key: 'emailSendingDomain.dnsIncomplete',
      params: { domain: 'example.com', codes: 'mx.missing, dkim.missing' },
    });
    expect(emailSendingDomainMessage({ ...state, action: 'created' }).key).toBe(
      'emailSendingDomain.createdDnsIncomplete'
    );
  });

  it('covers every other status with a warning', () => {
    const keys: Record<string, string> = {
      disabled: 'disabled',
      not_onboarded: 'notOnboarded',
      zone_not_found: 'zoneNotFound',
      zone_not_active: 'zoneNotActive',
      forbidden: 'forbidden',
      not_signed_in: 'notSignedIn',
      unavailable: 'unavailable',
    };
    for (const [status, key] of Object.entries(keys)) {
      const message = emailSendingDomainMessage({
        ...base,
        status: status as never,
      });
      expect(message.level).toBe('warning');
      expect(message.key).toBe(`emailSendingDomain.${key}`);
      expect(message.params.domain).toBe('example.com');
    }
  });

  it('passes the zone name and the detail on', () => {
    expect(
      emailSendingDomainMessage({ ...base, status: 'zone_not_active', zoneName: 'example.com' })
        .params.zone
    ).toBe('example.com');
    expect(
      emailSendingDomainMessage({ ...base, status: 'unavailable', detail: 'HTTP 500' })
    ).toEqual({
      level: 'warning',
      key: 'emailSendingDomain.unavailableDetail',
      params: { domain: 'example.com', detail: 'HTTP 500' },
    });
  });
});

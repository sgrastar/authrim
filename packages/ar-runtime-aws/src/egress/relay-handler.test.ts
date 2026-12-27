// The relay against a real local HTTP server. Everything production does is kept but the last hop:
// `open` takes the options meant for `https.request` and sends them to the server's port, so the
// tests see exactly what the connection would have been told.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest, type Server, type ServerResponse } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { createServer as createTlsServer, request as httpsRequest } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createEgressRelayHandler,
  type EgressRelayDependencies,
  type RelayRequestOptions,
  type ResolvedAddress,
} from './relay-handler';
import { EGRESS_RELAY_LIMITS } from './relay-contract';

const PUBLIC: ResolvedAddress[] = [{ address: '93.184.215.14', family: 4 }];
const REQUEST = {
  url: 'https://idp.example.test/userinfo?token=query-secret',
  method: 'GET',
  headers: { authorization: 'Bearer header-secret', accept: 'application/json' },
  timeoutMs: 5_000,
  // Far away, except where a test is about them.
  sendByMs: 9_000_000_000_000,
  deadlineMs: 9_000_000_000_000,
  maxResponseBytes: 1_024,
};

let server: Server;
let respond: (request: IncomingMessage, response: ServerResponse, body: string) => void;
let requests: {
  method?: string;
  url?: string;
  headers: IncomingMessage['headers'];
  body: string;
}[];
let opened: RelayRequestOptions[];
let lines: string[];

function relay(dependencies: EgressRelayDependencies = {}) {
  return createEgressRelayHandler({
    resolve: async () => PUBLIC,
    open: (options, onResponse) => {
      opened.push(options);
      return httpRequest(
        {
          method: options.method,
          path: options.path,
          headers: options.headers,
          agent: false,
          host: '127.0.0.1',
          port: (server.address() as AddressInfo).port,
        },
        onResponse
      );
    },
    log: (line) => lines.push(line),
    ...dependencies,
  });
}

beforeEach(async () => {
  requests = [];
  opened = [];
  lines = [];
  respond = (_request, response) => response.end('{}');
  server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => (body += chunk.toString()));
    request.on('end', () => {
      requests.push({ method: request.method, url: request.url, headers: request.headers, body });
      respond(request, response, body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

const decoded = (answer: unknown) => atob((answer as { bodyBase64: string }).bodyBase64);

describe('destination', () => {
  it.each([
    ['loopback', '127.0.0.1'],
    ['private', '10.1.2.3'],
    ['the metadata service', '169.254.169.254'],
    ['carrier-grade NAT', '100.64.1.1'],
    ['IPv6 loopback', '::1'],
    ['IPv4-mapped IPv6', '::ffff:169.254.169.254'],
    ['unique local IPv6', 'fd00:ec2::254'],
  ])('refuses a host at a %s address before anything is opened', async (_name, address) => {
    const answer = await relay({ resolve: async () => [{ address, family: 4 }] })(REQUEST);
    expect(answer).toEqual({ error: 'destination_refused' });
    expect(opened).toEqual([]);
  });

  it('refuses a host when only one of its addresses is not public', async () => {
    const answer = await relay({
      resolve: async () => [...PUBLIC, { address: '10.0.0.5', family: 4 }],
    })(REQUEST);
    expect(answer).toEqual({ error: 'destination_refused' });
    expect(opened).toEqual([]);
  });

  it.each([
    'https://93.184.215.14/',
    'https://127.0.0.1/',
    'https://2130706433/',
    'https://0x7f.1/',
    'https://[::1]/',
    'https://[2606:4700::1111]/',
  ])('refuses an address in place of a host name: %s', async (url) => {
    const resolve = vi.fn(async () => PUBLIC);
    expect(await relay({ resolve })({ ...REQUEST, url })).toEqual({ error: 'destination_refused' });
    expect(resolve).not.toHaveBeenCalled();
    expect(opened).toEqual([]);
  });

  it('connects on port 443 only', async () => {
    const resolve = vi.fn(async () => PUBLIC);
    for (const port of ['80', '8443', '22'])
      expect(
        await relay({ resolve })({ ...REQUEST, url: `https://idp.example.test:${port}/` })
      ).toEqual({ error: 'destination_refused' });
    expect(resolve).not.toHaveBeenCalled();
    await relay()({ ...REQUEST, url: 'https://idp.example.test:443/' });
    expect(opened[0]).toMatchObject({ protocol: 'https:', port: 443, rejectUnauthorized: true });
  });

  it('refuses http and anything else the contract does not allow', async () => {
    for (const change of [
      { url: 'http://idp.example.test/' },
      { method: 'PUT' },
      { extra: true },
      { timeoutMs: 0 },
      { headers: { host: 'other.example.test' } },
      { headers: { 'content-length': '3' } },
      { headers: { connection: 'close' } },
      { headers: { 'transfer-encoding': 'chunked' } },
    ])
      expect(await relay()({ ...REQUEST, ...change })).toEqual({ error: 'request_invalid' });
    expect(await relay()(null)).toEqual({ error: 'request_invalid' });
    expect(opened).toEqual([]);
  });

  it('holds the connection to the checked addresses: the name is resolved once', async () => {
    // A resolver that would give the metadata service to anyone who asks a second time.
    const resolve = vi
      .fn<() => Promise<ResolvedAddress[]>>()
      .mockResolvedValue([{ address: '169.254.169.254', family: 4 }])
      .mockResolvedValueOnce([{ address: '2606:4700::1111', family: 6 }, ...PUBLIC]);
    expect(await relay({ resolve })(REQUEST)).toMatchObject({ status: 200 });
    expect(resolve).toHaveBeenCalledTimes(1);
    const { lookup, hostname, agent, autoSelectFamily } = opened[0];
    // The certificate is still checked against the name; no pooled connection is used.
    expect({ hostname, agent, autoSelectFamily }).toEqual({
      hostname: 'idp.example.test',
      agent: false,
      autoSelectFamily: true,
    });
    const all = vi.fn();
    lookup?.('idp.example.test', { all: true }, all);
    expect(all).toHaveBeenCalledWith(null, [...PUBLIC, { address: '2606:4700::1111', family: 6 }]);
    const one = vi.fn();
    lookup?.('idp.example.test', {}, one);
    expect(one).toHaveBeenCalledWith(null, '93.184.215.14', 4);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('is really connected through that lookup: a checked address is where the socket goes', async () => {
    const lookups: string[] = [];
    await relay({
      open: (options, onResponse) =>
        httpRequest(
          {
            method: options.method,
            path: options.path,
            headers: options.headers,
            agent: options.agent,
            hostname: options.hostname,
            port: (server.address() as AddressInfo).port,
            // The checked address, replaced by the local server's at the last moment.
            lookup: (hostname, lookupOptions, callback) =>
              options.lookup?.(hostname, lookupOptions, (error, address) => {
                lookups.push(JSON.stringify(address));
                if (lookupOptions.all) callback(error, [{ address: '127.0.0.1', family: 4 }]);
                else callback(error, '127.0.0.1', 4);
              }),
          },
          onResponse
        ),
    })(REQUEST);
    expect(lookups).toHaveLength(1);
    expect(lookups[0]).toContain('93.184.215.14');
    expect(requests[0].headers.host).toMatch(/^idp\.example\.test/u);
  });

  it('answers connection_failed for a name that does not resolve', async () => {
    const resolve = () => Promise.reject(Object.assign(new Error('x'), { code: 'ENOTFOUND' }));
    expect(await relay({ resolve })(REQUEST)).toEqual({ error: 'connection_failed' });
    expect(await relay({ resolve: async () => [] })(REQUEST)).toEqual({
      error: 'connection_failed',
    });
  });
});

describe('request and response', () => {
  it('sends the request once, as asked, and answers what the provider answered', async () => {
    respond = (_request, response) => {
      response.writeHead(201, { 'content-type': 'application/json', 'x-kept': 'a' });
      response.end('{"ok":true}');
    };
    const answer = await relay()({
      ...REQUEST,
      url: 'https://idp.example.test/token?x=1',
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'accept-encoding': 'gzip' },
      bodyBase64: btoa('code=a&b=c'),
    });
    expect(answer).toMatchObject({
      status: 201,
      headers: { 'content-type': 'application/json', 'x-kept': 'a' },
    });
    expect(decoded(answer)).toBe('{"ok":true}');
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ method: 'POST', url: '/token?x=1', body: 'code=a&b=c' });
    expect(requests[0].headers).toMatchObject({
      'content-length': '10',
      'accept-encoding': 'identity',
      'user-agent': 'authrim-egress-relay',
    });
  });

  it('keeps the caller’s own user agent', async () => {
    await relay()({ ...REQUEST, headers: { 'user-agent': 'authrim-test' } });
    expect(requests[0].headers['user-agent']).toBe('authrim-test');
  });

  it.each([301, 302, 303, 307, 308])('returns a %i as it is', async (status) => {
    respond = (_request, response) => {
      response.writeHead(status, { location: 'https://169.254.169.254/latest/' });
      response.end();
    };
    expect(await relay()(REQUEST)).toEqual({
      status,
      headers: expect.objectContaining({ location: 'https://169.254.169.254/latest/' }) as unknown,
      bodyBase64: '',
    });
    expect(requests).toHaveLength(1);
    expect(opened).toHaveLength(1);
  });

  it('drops the headers of the connection, the encoding and cookies', async () => {
    respond = (_request, response) => {
      response.writeHead(200, {
        connection: 'close, x-hop',
        'x-hop': '1',
        'keep-alive': 'timeout=5',
        'set-cookie': ['a=1', 'b=2'],
        'content-length': '2',
        'x-kept': 'yes',
      });
      response.end('{}');
    };
    const { headers } = (await relay()(REQUEST)) as { headers: Record<string, string> };
    expect(Object.keys(headers).sort()).toEqual(['date', 'x-kept']);
  });

  it.each([
    ['gzip', gzipSync],
    ['x-gzip', gzipSync],
    ['deflate', deflateSync],
    ['br', brotliCompressSync],
  ])('decodes a %s body a server sends unasked', async (encoding, encode) => {
    respond = (_request, response) => {
      response.writeHead(200, { 'content-encoding': encoding });
      response.end(encode(new TextEncoder().encode('{"a":1}')));
    };
    const answer = await relay()(REQUEST);
    expect(decoded(answer)).toBe('{"a":1}');
    expect(answer).not.toHaveProperty('headers.content-encoding');
  });

  it('answers connection_failed for an encoding it cannot decode, or a broken body', async () => {
    respond = (_request, response) => {
      response.writeHead(200, { 'content-encoding': 'zstd' });
      response.end('x');
    };
    expect(await relay()(REQUEST)).toEqual({ error: 'connection_failed' });
    respond = (_request, response) => {
      response.writeHead(200, { 'content-encoding': 'gzip' });
      response.end('not gzip');
    };
    expect(await relay()(REQUEST)).toEqual({ error: 'connection_failed' });
    respond = (_request, response) => {
      response.writeHead(200, { 'content-length': '10' });
      response.write('abc', () => response.destroy());
    };
    expect(await relay()(REQUEST)).toEqual({ error: 'connection_failed' });
    respond = (request) => request.socket.destroy();
    expect(await relay()(REQUEST)).toEqual({ error: 'connection_failed' });
  });

  it('answers an empty body for a status without one', async () => {
    respond = (_request, response) => {
      response.writeHead(204, { 'content-encoding': 'gzip' });
      response.end();
    };
    expect(await relay()(REQUEST)).toMatchObject({ status: 204, bodyBase64: '' });
  });
});

describe('limits', () => {
  it('stops reading as soon as the response is too long', async () => {
    let sent = 0;
    let closed: Promise<void> | undefined;
    respond = (_request, response) => {
      closed = new Promise((resolve) => response.on('close', () => resolve()));
      // Never ends on its own.
      const more = () => {
        while (!response.destroyed && response.write(new Uint8Array(16_384))) sent += 16_384;
      };
      response.on('drain', more);
      more();
    };
    expect(await relay()({ ...REQUEST, maxResponseBytes: 100_000 })).toEqual({
      error: 'response_too_large',
    });
    await closed;
    expect(sent).toBeLessThan(50_000_000);
  });

  it('takes a response of exactly the limit and refuses one byte more', async () => {
    respond = (_request, response) => response.end('x'.repeat(1_024));
    expect(await relay()(REQUEST)).toMatchObject({ status: 200 });
    respond = (_request, response) => response.end('x'.repeat(1_025));
    expect(await relay()(REQUEST)).toEqual({ error: 'response_too_large' });
  });

  it('returns a response of the largest size the contract allows', async () => {
    const maxResponseBytes = EGRESS_RELAY_LIMITS.responseBytes;
    respond = (_request, response) => response.end(new Uint8Array(maxResponseBytes).fill(120));
    const answer = await relay()({ ...REQUEST, maxResponseBytes });
    expect(answer).toMatchObject({ status: 200 });
    expect(decoded(answer) === 'x'.repeat(maxResponseBytes)).toBe(true);
    respond = (_request, response) => response.end(new Uint8Array(maxResponseBytes + 1));
    expect(await relay()({ ...REQUEST, maxResponseBytes })).toEqual({
      error: 'response_too_large',
    });
  });

  it('counts the bytes a compressed body grows to', async () => {
    respond = (_request, response) => {
      response.writeHead(200, { 'content-encoding': 'gzip' });
      response.end(gzipSync(new Uint8Array(5_000_000)));
    };
    expect(await relay()({ ...REQUEST, maxResponseBytes: 100_000 })).toEqual({
      error: 'response_too_large',
    });
  });

  it('answers response_too_large for headers over the parser’s limit', async () => {
    respond = (_request, response) => {
      response.writeHead(200, { 'x-long': 'a'.repeat(40_000) });
      response.end();
    };
    expect(await relay()(REQUEST)).toEqual({ error: 'response_too_large' });
  });

  it('times out while resolving, while waiting and in the middle of a body', async () => {
    const short = { ...REQUEST, timeoutMs: 60 };
    expect(await relay({ resolve: () => new Promise(() => undefined) })(short)).toEqual({
      error: 'timeout',
    });
    expect(opened).toEqual([]);
    respond = () => undefined;
    expect(await relay()(short)).toEqual({ error: 'timeout' });
    let closed: Promise<void> | undefined;
    respond = (_request, response) => {
      closed = new Promise((resolve) => response.on('close', () => resolve()));
      response.write('a');
    };
    expect(await relay()(short)).toEqual({ error: 'timeout' });
    await closed;
  });

  it('opens nothing when the name resolves after the time is up', async () => {
    let release: (addresses: ResolvedAddress[]) => void = () => undefined;
    const resolve = () => new Promise<ResolvedAddress[]>((done) => (release = done));
    expect(await relay({ resolve })({ ...REQUEST, timeoutMs: 20 })).toEqual({ error: 'timeout' });
    release(PUBLIC);
    await new Promise((done) => setTimeout(done, 20));
    expect(opened).toEqual([]);
  });
});

describe('over TLS, as deployed', () => {
  const directory = mkdtempSync(join(tmpdir(), 'authrim-relay-tls-'));
  const [key, cert] = [join(directory, 'key.pem'), join(directory, 'cert.pem')];
  execFileSync(
    'openssl',
    [
      ...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2'],
      ...['-subj', '/CN=idp.example.test', '-addext', 'subjectAltName=DNS:idp.example.test'],
      ...['-keyout', key, '-out', cert],
    ],
    { stdio: 'ignore' }
  );
  const tls = { key: readFileSync(key), cert: readFileSync(cert) };
  rmSync(directory, { recursive: true });

  it('sends the request once the connection is verified, and nothing on one that is not', async () => {
    const bodies: string[] = [];
    const secure = createTlsServer(tls, (request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => (body += chunk.toString()));
      request.on('end', () => {
        bodies.push(body);
        response.end('{}');
      });
    });
    await new Promise<void>((resolve) => secure.listen(0, '127.0.0.1', resolve));
    const { port } = secure.address() as AddressInfo;
    // The relay's own options, with the last hop led to the local server.
    const over = (ca?: Buffer) =>
      relay({
        open: (options, onResponse) =>
          httpsRequest(
            {
              ...options,
              port,
              ca,
              lookup: (_name, asked, callback) =>
                asked.all
                  ? callback(null, [{ address: '127.0.0.1', family: 4 }])
                  : callback(null, '127.0.0.1', 4),
            },
            onResponse
          ),
      })({ ...REQUEST, method: 'POST', bodyBase64: btoa('code=one') });
    try {
      expect(await over(tls.cert)).toMatchObject({ status: 200 });
      expect(await over()).toEqual({ error: 'connection_failed' });
      expect(bodies).toEqual(['code=one']);
    } finally {
      secure.closeAllConnections();
      await new Promise((resolve) => secure.close(resolve));
    }
  });
});

describe('a late start', () => {
  const NOW = 1_800_000_000_000;
  const at = (...times: number[]) => {
    let last = NOW;
    return () => (last = times.shift() ?? last);
  };

  it('sends nothing when the time to send by has passed', async () => {
    const resolve = vi.fn(async () => PUBLIC);
    const late = { ...REQUEST, sendByMs: NOW - 1, deadlineMs: NOW + 2_000 };
    expect(await relay({ resolve, now: () => NOW })(late)).toEqual({ error: 'timeout' });
    expect(resolve).not.toHaveBeenCalled();
    expect(await relay({ now: () => NOW })({ ...late, sendByMs: NOW })).toMatchObject({
      status: 200,
    });
  });

  it('looks again after resolving, and once more on the ready connection', async () => {
    const request = { ...REQUEST, sendByMs: NOW + 100, deadlineMs: NOW + 5_000 };
    // Started, first look, after resolving.
    expect(await relay({ now: at(NOW, NOW, NOW + 101) })(request)).toEqual({ error: 'timeout' });
    expect(opened).toHaveLength(0);
    expect(await relay({ now: at(NOW, NOW, NOW, NOW + 101) })(request)).toEqual({
      error: 'timeout',
    });
    expect(opened).toHaveLength(1);
    expect(requests).toEqual([]);
  });

  it('ends at the deadline, and never takes longer than its own limit', async () => {
    respond = () => undefined;
    for (const [timeoutMs, deadlineMs] of [
      [5_000, NOW + 60],
      // A clock an hour behind the caller's.
      [60, NOW + 3_600_000],
    ]) {
      const started = Date.now();
      expect(
        await relay({ now: () => NOW })({ ...REQUEST, timeoutMs, sendByMs: NOW, deadlineMs })
      ).toEqual({ error: 'timeout' });
      expect(Date.now() - started).toBeLessThan(2_000);
    }
  });
});

describe('log', () => {
  it('has the host, the outcome and the duration only', async () => {
    respond = (_request, response) => {
      response.writeHead(200, { 'x-reply': 'reply-secret' });
      response.end('body-secret');
    };
    // Started, three looks at the time to send by, and the end.
    const clock = [0, 5, 10, 15, 25];
    await relay({ now: () => clock.shift() ?? 25 })({
      ...REQUEST,
      method: 'POST',
      bodyBase64: btoa('form-secret'),
    });
    await relay({ resolve: async () => [{ address: '10.0.0.1', family: 4 }] })(REQUEST);
    await relay()({ ...REQUEST, url: 'ftp://idp.example.test/url-secret' });
    expect(lines.map((line) => JSON.parse(line) as Record<string, unknown>)).toEqual([
      {
        timestamp: expect.any(String) as unknown,
        level: 'INFO',
        event: 'authrim.egress_relay',
        host: 'idp.example.test',
        status: 200,
        durationMs: 25,
      },
      expect.objectContaining({ host: 'idp.example.test', error: 'destination_refused' }),
      expect.not.objectContaining({ host: expect.anything() as unknown }),
    ]);
    expect(lines.join('')).not.toMatch(/secret|userinfo|token|10\.0\.0\.1/u);
  });
});

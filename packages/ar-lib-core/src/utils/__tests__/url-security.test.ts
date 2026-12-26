import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  isInternalUrl,
  readResponseTextPreview,
  readResponseTextWithLimit,
  safeFetch,
  safeFetchJson,
  safeFetchText,
} from '../url-security';

describe('url-security response limits', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('limits streamed text responses without Content-Length', async () => {
    const response = new Response('x'.repeat(12), { status: 200 });

    await expect(readResponseTextWithLimit(response, 8)).rejects.toThrow(
      'Response body exceeds limit'
    );
  });

  it('uses size-limited parsing for JSON responses without Content-Length', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ value: 'x'.repeat(32) }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      )
    );

    await expect(
      safeFetchJson('https://example.com/metadata.json', { maxResponseSize: 16 })
    ).rejects.toThrow('Response body exceeds limit');
  });

  it('uses size-limited parsing for text responses without Content-Length', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response('<xml>' + 'x'.repeat(32) + '</xml>', {
          status: 200,
          headers: { 'Content-Type': 'application/xml' },
        })
      )
    );

    await expect(
      safeFetchText('https://example.com/metadata.xml', { maxResponseSize: 16 })
    ).rejects.toThrow('Response body exceeds limit');
  });

  it('can return a bounded text preview without buffering the full response', async () => {
    const response = new Response('x'.repeat(12), { status: 200 });

    await expect(readResponseTextPreview(response, 8)).resolves.toBe('x'.repeat(8));
  });

  it('does not follow redirects by default after SSRF validation', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('', { status: 302 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(safeFetch('https://example.com/webhook')).resolves.toMatchObject({
      status: 302,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.com/webhook',
      expect.objectContaining({ redirect: 'manual' })
    );
  });

  it('implements redirect error semantics without passing unsupported mode to Workers', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('', { status: 302 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      safeFetch('https://example.com/client-jwks', { redirect: 'error' })
    ).rejects.toThrow('Redirect response blocked: HTTP 302');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.com/client-jwks',
      expect.objectContaining({ redirect: 'manual' })
    );
  });

  it('allows a successful response when callers request redirect error semantics', async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ keys: [] }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      safeFetchJson('https://example.com/client-jwks', { redirect: 'error' })
    ).resolves.toEqual({ keys: [] });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.com/client-jwks',
      expect.objectContaining({ redirect: 'manual' })
    );
  });

  it('aborts slow streamed response bodies when timeoutMs elapses after headers arrive', async () => {
    const encoder = new TextEncoder();
    const slowBody = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(encoder.encode('<md:EntityDescriptor>'));
      },
      async pull() {
        await new Promise((resolve) => setTimeout(resolve, 200));
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(slowBody, {
          status: 200,
          headers: { 'Content-Type': 'application/xml' },
        })
      )
    );

    await expect(
      safeFetchText('https://example.com/slow-metadata.xml', { timeoutMs: 30 })
    ).rejects.toThrow('Request timeout after 30ms');
  });
});

describe('url-security SSRF host classification', () => {
  it('blocks shared, documentation, multicast, and IPv4-mapped internal addresses', () => {
    expect(isInternalUrl('https://100.64.0.1/')).toBe(true);
    expect(isInternalUrl('https://168.63.129.16/')).toBe(true);
    expect(isInternalUrl('https://192.0.2.10/')).toBe(true);
    expect(isInternalUrl('https://224.0.0.1/')).toBe(true);
    expect(isInternalUrl('https://[::ffff:127.0.0.1]/')).toBe(true);
    expect(isInternalUrl('https://[::ffff:7f00:1]/')).toBe(true);
    expect(isInternalUrl('https://[::127.0.0.1]/')).toBe(true);
    expect(isInternalUrl('https://[::169.254.169.254]/')).toBe(true);
    expect(isInternalUrl('https://[::ffff:0:127.0.0.1]/')).toBe(true);
    expect(isInternalUrl('https://[64:ff9b::127.0.0.1]/')).toBe(true);
    expect(isInternalUrl('https://[64:ff9b:1::1]/')).toBe(true);
    expect(isInternalUrl('https://[2002:7f00:1::1]/')).toBe(true);
    expect(isInternalUrl('https://[fec0::1]/')).toBe(true);
    expect(isInternalUrl('https://[2001:0::1]/')).toBe(true);
    expect(isInternalUrl('https://[0:0:0:0:0:0:0000:0001]/')).toBe(true);
    expect(isInternalUrl('https://[fc00::1]/')).toBe(true);
    expect(isInternalUrl('https://[2606:4700:4700::1111]/')).toBe(false);
    expect(isInternalUrl('https://[::ffff:93.184.216.34]/')).toBe(false);
    expect(isInternalUrl('https://localhost.localdomain/')).toBe(true);
    expect(isInternalUrl('https://service.internal/')).toBe(true);
    expect(isInternalUrl('https://service.local/')).toBe(true);
    expect(isInternalUrl('https://example.com/')).toBe(false);
  });
});

describe('safeFetch with a transport', () => {
  it('sends through it, after the address check, without following a redirect', async () => {
    const transport = vi.fn(async () => new Response('ok'));
    vi.stubGlobal('fetch', vi.fn());
    const response = await safeFetch('https://idp.example.com/token', {
      method: 'POST',
      body: 'a=b',
      timeoutMs: 1_000,
      maxResponseSize: 10,
      transport,
    });
    expect(await response.text()).toBe('ok');
    expect(transport).toHaveBeenCalledExactlyOnceWith(
      'https://idp.example.com/token',
      expect.objectContaining({ method: 'POST', body: 'a=b', redirect: 'manual' }),
      { timeoutMs: 1_000, maxResponseSize: 10 }
    );
    await expect(safeFetch('https://169.254.169.254/', { transport })).rejects.toThrow();
    expect(transport).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('refuses a redirect it answers, and an answer over the size', async () => {
    const redirect = async () =>
      new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/' } });
    await expect(
      safeFetch('https://idp.example.com/', { redirect: 'error', transport: redirect })
    ).rejects.toThrow();
    const large = async () => new Response('x', { headers: { 'content-length': '11' } });
    await expect(
      safeFetch('https://idp.example.com/', { maxResponseSize: 10, transport: large })
    ).rejects.toThrow();
  });
});

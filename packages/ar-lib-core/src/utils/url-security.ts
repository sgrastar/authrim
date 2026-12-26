/**
 * URL Security Utilities
 * Provides protection against SSRF (Server-Side Request Forgery) attacks
 *
 * SSRF attacks occur when an attacker can make a server issue requests to
 * internal/private resources. This module provides validation to prevent
 * requests to internal addresses.
 */

import type { SafeFetchTransport } from '../types/external-idp-http';

/**
 * Internal/private IP patterns that should be blocked for SSRF protection
 *
 * Includes:
 * - localhost (127.x.x.x, ::1)
 * - Private IPv4 ranges (10.x.x.x, 172.16-31.x.x, 192.168.x.x)
 * - Link-local addresses (169.254.x.x, fe80::)
 * - Unique local addresses (fc00::, fd00::)
 * - Zero address (0.x.x.x)
 * - Special domains (.local, .internal)
 */
const BLOCKED_HOSTNAME_PATTERNS = [
  // localhost
  'localhost',
  '127.',
  // Private IPv4 (Class A)
  '10.',
  // Private IPv4 (Class B) - 172.16.0.0 to 172.31.255.255
  '172.16.',
  '172.17.',
  '172.18.',
  '172.19.',
  '172.20.',
  '172.21.',
  '172.22.',
  '172.23.',
  '172.24.',
  '172.25.',
  '172.26.',
  '172.27.',
  '172.28.',
  '172.29.',
  '172.30.',
  '172.31.',
  // Private IPv4 (Class C)
  '192.168.',
  // Link-local IPv4
  '169.254.',
  // Zero address
  '0.',
  // IPv6 localhost
  '::1',
  // IPv6 link-local
  'fe80::',
  // IPv6 unique local
  'fc00::',
  'fd00::',
];

/**
 * Domain suffixes that should be blocked for SSRF protection
 */
const BLOCKED_DOMAIN_SUFFIXES = ['.local', '.internal', '.localhost', '.localdomain'];

function parseIPv4(hostname: string): number[] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(hostname);
  if (!match) {
    return null;
  }
  const octets = match.slice(1).map((part) => Number.parseInt(part, 10));
  return octets.every((octet) => Number.isInteger(octet) && octet >= 0 && octet <= 255)
    ? octets
    : null;
}

function isBlockedIPv4(hostname: string): boolean {
  const octets = parseIPv4(hostname);
  if (!octets) {
    return false;
  }
  const [a, b] = octets;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 168 && b === 63 && octets[2] === 129 && octets[3] === 16) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && octets[2] === 2) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && octets[2] === 100))) ||
    (a === 203 && b === 0 && octets[2] === 113) ||
    a >= 224
  );
}

function wordsToIPv4(highWord: number, lowWord: number): string {
  return `${(highWord >> 8) & 0xff}.${highWord & 0xff}.${(lowWord >> 8) & 0xff}.${lowWord & 0xff}`;
}

function parseIPv6Half(groups: string[], allowTrailingIPv4: boolean): number[] | null {
  if (groups.length === 0) {
    return [];
  }
  const words: number[] = [];
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i];
    if (group === undefined) {
      return null;
    }
    if (allowTrailingIPv4 && i === groups.length - 1 && group.includes('.')) {
      const octets = parseIPv4(group);
      if (!octets) {
        return null;
      }
      const [o0 = 0, o1 = 0, o2 = 0, o3 = 0] = octets;
      words.push(((o0 << 8) | o1) & 0xffff);
      words.push(((o2 << 8) | o3) & 0xffff);
      continue;
    }
    if (!/^[0-9a-f]{1,4}$/u.test(group)) {
      return null;
    }
    words.push(Number.parseInt(group, 16));
  }
  return words;
}

function parseIPv6Words(hostname: string): number[] | null {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!normalized || normalized.includes('%')) {
    return null;
  }
  const halves = normalized.split('::');
  if (halves.length > 2) {
    return null;
  }
  if (halves.length === 1) {
    const onlyHalf = halves[0] ?? '';
    const words = parseIPv6Half(onlyHalf.split(':'), true);
    return words && words.length === 8 ? words : null;
  }
  const leftGroups = halves[0] ? halves[0].split(':') : [];
  const rightGroups = halves[1] ? halves[1].split(':') : [];
  const leftWords = parseIPv6Half(leftGroups, rightGroups.length === 0);
  const rightWords = parseIPv6Half(rightGroups, true);
  if (!leftWords || !rightWords) {
    return null;
  }
  const totalWords = leftWords.length + rightWords.length;
  if (totalWords > 7) {
    return null;
  }
  const zeroFill = Array.from({ length: 8 - totalWords }, () => 0);
  return [...leftWords, ...zeroFill, ...rightWords];
}

function isBlockedIPv6(hostname: string): boolean {
  const w = parseIPv6Words(hostname);
  if (!w) {
    // Malformed or zone-scoped IPv6 literals fail closed.
    return true;
  }
  const [w0, w1, w2, w3, w4, w5, w6, w7] = w as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];

  // 0000::/8 (unspecified ::, loopback ::1, IPv4-compatible ::a.b.c.d, SIIT ::ffff:0:a.b.c.d, IPv4-mapped ::ffff:a.b.c.d)
  if ((w0 & 0xff00) === 0x0000) {
    if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0xffff) {
      return isBlockedIPv4(wordsToIPv4(w6, w7));
    }
    return true;
  }
  // Discard-only 0100::/64 (RFC 6666)
  if (w0 === 0x0100 && w1 === 0 && w2 === 0 && w3 === 0) {
    return true;
  }
  // NAT64 Well-Known 64:ff9b::/96 (RFC 6052) and Local-Use 64:ff9b:1::/48 (RFC 8215)
  if (
    w0 === 0x0064 &&
    w1 === 0xff9b &&
    ((w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0) || w2 === 0x0001)
  ) {
    return true;
  }
  // Teredo 2001:0000::/32, Benchmarking 2001:0002::/48, ORCHIDv2 2001:0020::/28, Documentation 2001:0db8::/32
  if (w0 === 0x2001) {
    if (
      w1 === 0x0000 ||
      (w1 === 0x0002 && w2 === 0x0000) ||
      (w1 & 0xfff0) === 0x0020 ||
      w1 === 0x0db8
    ) {
      return true;
    }
  }
  // 6to4 2002::/16 (RFC 3056 / RFC 7526)
  if (w0 === 0x2002) {
    return true;
  }
  // Documentation 3fff::/20 (RFC 9637)
  if ((w0 & 0xfff0) === 0x3fff) {
    return true;
  }
  // Unique Local fc00::/7, Link-Local fe80::/10, Site-Local fec0::/10, Multicast ff00::/8
  if (
    (w0 & 0xfe00) === 0xfc00 ||
    (w0 & 0xffc0) === 0xfe80 ||
    (w0 & 0xffc0) === 0xfec0 ||
    (w0 & 0xff00) === 0xff00
  ) {
    return true;
  }

  return false;
}

/**
 * Check if a URL hostname points to an internal/private address
 *
 * @param url - The URL to check (string or URL object)
 * @returns true if the URL points to an internal address (should be blocked)
 *
 * @example
 * ```typescript
 * isInternalUrl('https://localhost/api');  // true
 * isInternalUrl('https://192.168.1.1/api');  // true
 * isInternalUrl('https://example.com/api');  // false
 * ```
 */
export function isInternalUrl(url: string | URL): boolean {
  let parsed: URL;
  try {
    parsed = typeof url === 'string' ? new URL(url) : url;
  } catch {
    // Invalid URL - treat as potentially dangerous
    return true;
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '');

  if (isBlockedIPv4(hostname) || (hostname.includes(':') && isBlockedIPv6(hostname))) {
    return true;
  }

  // Check against blocked hostname patterns and domain suffixes
  const matchesBlockedPattern = BLOCKED_HOSTNAME_PATTERNS.some(
    (pattern) => hostname === pattern || hostname.startsWith(pattern)
  );
  const matchesBlockedSuffix = BLOCKED_DOMAIN_SUFFIXES.some((suffix) => hostname.endsWith(suffix));

  if (matchesBlockedPattern || matchesBlockedSuffix) {
    return true;
  }

  return false;
}

/**
 * Validate a URL for SSRF protection
 *
 * Returns an error object if the URL is invalid or points to an internal address.
 *
 * @param url - The URL to validate
 * @param options - Validation options
 * @returns null if valid, error object if invalid
 *
 * @example
 * ```typescript
 * const error = validateExternalUrl('https://localhost/api');
 * if (error) {
 *   return c.json({ error: error.error, error_description: error.error_description }, 400);
 * }
 * ```
 */
export function validateExternalUrl(
  url: string,
  options: {
    /** Require HTTPS protocol (default: true) */
    requireHttps?: boolean;
    /** Allow http://localhost for development (default: false) */
    allowLocalhost?: boolean;
    /** Error type to return (default: 'invalid_request') */
    errorType?: string;
    /** Field name for error messages */
    fieldName?: string;
  } = {}
): { error: string; error_description: string } | null {
  const {
    requireHttps = true,
    allowLocalhost = false,
    errorType = 'invalid_request',
    fieldName = 'URL',
  } = options;

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return {
      error: errorType,
      error_description: `${fieldName} must be a valid URL`,
    };
  }

  // Protocol validation
  if (requireHttps) {
    const isAllowedHttp =
      allowLocalhost && parsed.protocol === 'http:' && parsed.hostname === 'localhost';
    if (parsed.protocol !== 'https:' && !isAllowedHttp) {
      return {
        error: errorType,
        error_description: `${fieldName} must use HTTPS`,
      };
    }
  }

  // SSRF protection: Block internal addresses
  // Even with HTTPS, internal addresses should be blocked to prevent SSRF
  if (isInternalUrl(parsed)) {
    // Special case: Allow localhost if explicitly permitted
    if (allowLocalhost && parsed.hostname === 'localhost') {
      return null;
    }

    return {
      error: errorType,
      error_description: `${fieldName} cannot point to internal addresses`,
    };
  }

  return null;
}

/** Default timeout for safe fetch in milliseconds (10 seconds) */
const DEFAULT_FETCH_TIMEOUT_MS = 10000;

/** Default maximum response size in bytes (1 MB) */
const DEFAULT_MAX_RESPONSE_SIZE = 1024 * 1024;

/**
 * Safe fetch options extending RequestInit
 */
export interface SafeFetchOptions extends RequestInit {
  /** Require HTTPS protocol (default: true) */
  requireHttps?: boolean;
  /** Allow http://localhost for development (default: false) */
  allowLocalhost?: boolean;
  /** Request timeout in milliseconds (default: 10000) */
  timeoutMs?: number;
  /** Maximum response size in bytes (default: 1MB). Set to 0 to disable. */
  maxResponseSize?: number;
  /** Sends the request instead of the global `fetch`, after the same checks. */
  transport?: SafeFetchTransport;
}

/**
 * Safe fetch wrapper with SSRF protection, timeout, and response size limits
 *
 * Validates the URL before making the request and prevents requests to internal addresses.
 * Includes timeout to prevent hanging requests and response size limits to prevent DoS.
 *
 * @param url - The URL to fetch
 * @param options - Fetch options plus SSRF validation options
 * @returns Fetch response
 * @throws Error if URL is invalid, points to an internal address, times out, or exceeds size limit
 *
 * @example
 * ```typescript
 * try {
 *   const response = await safeFetch('https://example.com/api', {
 *     requireHttps: true,
 *     timeoutMs: 5000,
 *     headers: { Accept: 'application/json' }
 *   });
 *   const data = await response.json();
 * } catch (error) {
 *   // Handle SSRF block, timeout, or fetch error
 * }
 * ```
 */
function wrapResponseBodyWithTimeout(
  response: Response,
  controller: AbortController,
  timeoutId: ReturnType<typeof setTimeout>,
  timeoutMs: number,
  didTimeout: () => boolean
): Response {
  const sourceBody = response.body;
  if (
    !sourceBody ||
    (response.status >= 300 && response.status < 400) ||
    response.status === 204 ||
    response.status === 304
  ) {
    clearTimeout(timeoutId);
    return response;
  }

  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    clearTimeout(timeoutId);
  };

  const timedStream = new ReadableStream<Uint8Array>({
    async pull(streamController) {
      if (!reader) {
        reader = sourceBody.getReader();
      }
      if (controller.signal.aborted) {
        cleanup();
        void reader.cancel?.()?.catch?.(() => {});
        throw didTimeout()
          ? new Error(`Request timeout after ${timeoutMs}ms`)
          : (controller.signal.reason ?? new Error('Aborted'));
      }

      let onAbort: (() => void) | undefined;
      const abortPromise = new Promise<never>((_, reject) => {
        onAbort = () => {
          const reason: unknown = controller.signal.reason;
          reject(
            didTimeout()
              ? new Error(`Request timeout after ${timeoutMs}ms`)
              : reason instanceof Error
                ? reason
                : new Error('Aborted')
          );
        };
        controller.signal.addEventListener('abort', onAbort, { once: true });
      });

      try {
        const { done, value } = await Promise.race([reader.read(), abortPromise]);
        if (done) {
          cleanup();
          reader.releaseLock?.();
          reader = null;
          streamController.close();
          return;
        }
        if (value) {
          streamController.enqueue(value);
        }
      } catch (err) {
        cleanup();
        if (reader) {
          void reader.cancel?.()?.catch?.(() => {});
          try {
            reader.releaseLock?.();
          } catch {
            // Ignore lock release failure after cancel
          }
          reader = null;
        }
        if (didTimeout() || (err instanceof Error && err.name === 'AbortError' && didTimeout())) {
          throw new Error(`Request timeout after ${timeoutMs}ms`);
        }
        throw err;
      } finally {
        if (onAbort) {
          controller.signal.removeEventListener('abort', onAbort);
        }
      }
    },
    async cancel(reason) {
      cleanup();
      if (reader) {
        try {
          await reader.cancel?.(reason);
        } finally {
          try {
            reader.releaseLock?.();
          } catch {
            // Ignore
          }
          reader = null;
        }
      } else {
        await sourceBody.cancel?.(reason);
      }
    },
  });

  const wrapped = new Response(timedStream, {
    status: response.status ?? (response.ok ? 200 : 500),
    statusText: response.statusText ?? '',
    headers: response.headers,
  });
  if (typeof response.url === 'string' && response.url.length > 0) {
    Object.defineProperty(wrapped, 'url', { value: response.url, configurable: true });
  }
  return wrapped;
}

export async function safeFetch(url: string, options: SafeFetchOptions = {}): Promise<Response> {
  const {
    requireHttps,
    allowLocalhost,
    timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
    maxResponseSize = DEFAULT_MAX_RESPONSE_SIZE,
    transport,
    ...fetchOptions
  } = options;

  // SSRF validation
  const validationError = validateExternalUrl(url, {
    requireHttps,
    allowLocalhost,
    errorType: 'ssrf_blocked',
    fieldName: 'Target URL',
  });

  if (validationError) {
    throw new Error(`SSRF protection: ${validationError.error_description}`);
  }

  // Setup timeout with AbortController (kept active across body streaming)
  const controller = new AbortController();
  const callerSignal = fetchOptions.signal;
  let timedOut = false;
  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort(callerSignal.reason);
    } else {
      callerSignal.addEventListener('abort', () => controller.abort(callerSignal.reason), {
        once: true,
      });
    }
  }
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  (timeoutId as unknown as { unref?: () => void }).unref?.();
  const rejectRedirects = fetchOptions.redirect === 'error';

  try {
    const init: RequestInit = {
      ...fetchOptions,
      // Cloudflare Workers intentionally does not implement RequestRedirect "error". Always use
      // manual handling so the runtime never follows an unvalidated redirect, then reproduce
      // "error" semantics below for callers that explicitly requested it.
      redirect: 'manual',
      signal: controller.signal,
    };
    const response = transport
      ? await transport(url, init, { timeoutMs, maxResponseSize })
      : await fetch(url, init);

    if (rejectRedirects && response.status >= 300 && response.status < 400) {
      clearTimeout(timeoutId);
      throw new Error(`Redirect response blocked: HTTP ${response.status}`);
    }

    // Check response size if Content-Length header is present
    if (maxResponseSize > 0) {
      const contentLength = response.headers?.get?.('Content-Length');
      if (contentLength && parseInt(contentLength, 10) > maxResponseSize) {
        clearTimeout(timeoutId);
        throw new Error(
          `Response size exceeds limit: ${contentLength} bytes > ${maxResponseSize} bytes`
        );
      }
    }

    return wrapResponseBodyWithTimeout(response, controller, timeoutId, timeoutMs, () => timedOut);
  } catch (error) {
    clearTimeout(timeoutId);
    if (
      timedOut ||
      (error instanceof Error && error.name === 'AbortError' && !callerSignal?.aborted)
    ) {
      throw new Error(`Request timeout after ${timeoutMs}ms`);
    }
    throw error;
  }
}

/**
 * Safe fetch for JSON responses with size-limited parsing
 *
 * Fetches a URL and parses the response as JSON, with SSRF protection,
 * timeout, and response size limits.
 *
 * @param url - The URL to fetch
 * @param options - Safe fetch options
 * @returns Parsed JSON response
 * @throws Error if URL is invalid, fetch fails, or JSON parsing fails
 *
 * @example
 * ```typescript
 * const data = await safeFetchJson<{ id: string }>('https://example.com/api');
 * ```
 */
export async function safeFetchJson<T = unknown>(
  url: string,
  options: SafeFetchOptions = {}
): Promise<T> {
  const response = await safeFetch(url, {
    ...options,
    headers: {
      Accept: 'application/json',
      ...options.headers,
    },
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${response.statusText}`);
  }

  const maxSize = options.maxResponseSize ?? DEFAULT_MAX_RESPONSE_SIZE;
  if (maxSize > 0) {
    const text = await readResponseTextWithLimit(response, maxSize);
    return JSON.parse(text) as T;
  }

  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- scripts/control-plane type-checks this file with Node types, where Response.json() returns Promise<unknown>
  return response.json() as Promise<T>;
}

/**
 * Safe fetch for text responses with size-limited body reading.
 *
 * Use this for externally supplied XML, metadata, or other text payloads where
 * `response.text()` would otherwise buffer an unbounded response body.
 */
export async function safeFetchText(url: string, options: SafeFetchOptions = {}): Promise<string> {
  const response = await safeFetch(url, options);

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${response.statusText}`);
  }

  const maxSize = options.maxResponseSize ?? DEFAULT_MAX_RESPONSE_SIZE;
  if (maxSize > 0) {
    return readResponseTextWithLimit(response, maxSize);
  }

  return response.text();
}

/**
 * Read a response body as text while enforcing a byte limit.
 *
 * This caps streamed responses even when the peer omits Content-Length.
 */
export async function readResponseTextWithLimit(
  response: Response,
  maxBytes: number
): Promise<string> {
  if (maxBytes <= 0) {
    return response.text();
  }

  if (!response.body) {
    const text =
      typeof response.text === 'function'
        ? await response.text()
        : typeof response.json === 'function'
          ? JSON.stringify(await response.json())
          : '';
    const byteLength = new TextEncoder().encode(text).byteLength;
    if (byteLength > maxBytes) {
      throw new Error(`Response body exceeds limit: ${byteLength} > ${maxBytes} bytes`);
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new Error(`Response body exceeds limit: ${totalBytes} > ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new TextDecoder().decode(body);
}

/**
 * Read at most `maxBytes` of a response body as text and cancel the remaining
 * stream. Use for diagnostic previews where oversized responses should be
 * truncated instead of rejected.
 */
export async function readResponseTextPreview(
  response: Response,
  maxBytes: number
): Promise<string> {
  if (maxBytes <= 0) {
    return '';
  }

  if (!response.body) {
    const text =
      typeof response.text === 'function'
        ? await response.text()
        : typeof response.json === 'function'
          ? JSON.stringify(await response.json())
          : '';
    return text.length > maxBytes ? text.slice(0, maxBytes) : text;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let truncated = false;

  try {
    while (totalBytes < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;

      const remaining = maxBytes - totalBytes;
      if (value.byteLength > remaining) {
        chunks.push(value.slice(0, remaining));
        totalBytes += remaining;
        truncated = true;
        break;
      }

      chunks.push(value);
      totalBytes += value.byteLength;
    }
    if (totalBytes >= maxBytes) {
      truncated = true;
    }
    if (truncated) {
      void reader.cancel().catch(() => {});
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new TextDecoder().decode(body);
}

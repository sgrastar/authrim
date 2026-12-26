/**
 * The relay outside the VPC (relay-contract.ts): one HTTPS request to a public host per invocation.
 *
 * It holds no secret and may read nothing, and it does not know which hosts belong to a provider
 * (the caller checks that). What it guarantees itself: HTTPS on port 443 only, a connection only to
 * addresses it has checked to be public, one attempt, no redirect followed, and bounded time and
 * size. Its log line has the host, the outcome and the duration, never a path, header or body.
 */
import { lookup as resolveName } from 'node:dns/promises';
import { request as httpsRequest, type RequestOptions } from 'node:https';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { isIP, type LookupFunction, type TcpNetConnectOpts } from 'node:net';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import {
  decodeEgressBody,
  encodeEgressBody,
  isEgressRelayFailure,
  parseEgressRelayRequest,
  parseEgressRelayResponse,
  type EgressRelayErrorCode,
  type EgressRelayRequest,
  type EgressRelayResponse,
} from './relay-contract';
import { isPublicAddress } from './public-address';

export interface ResolvedAddress {
  address: string;
  family: number;
}

/** Address selection is the socket's option; the types of a request leave it out. */
export type RelayRequestOptions = RequestOptions &
  Pick<TcpNetConnectOpts, 'autoSelectFamily' | 'autoSelectFamilyAttemptTimeout'>;

export interface EgressRelayDependencies {
  /** Every address of a host; production asks the system resolver. */
  resolve?: (hostname: string) => Promise<ResolvedAddress[]>;
  /** Opens the request; production is `https.request`. */
  open?: (
    options: RelayRequestOptions,
    onResponse: (response: IncomingMessage) => void
  ) => ClientRequest;
  log?: (line: string) => void;
  now?: () => number;
}

class RelayFailure extends Error {
  constructor(readonly code: EgressRelayErrorCode) {
    super(code);
    this.name = 'RelayFailure';
  }
}

/** Not passed on: they describe the connection or the encoded bytes, or set state on this side. */
const DROPPED_REPLY_HEADERS: ReadonlySet<string> = new Set([
  'connection',
  'content-encoding',
  'content-length',
  'keep-alive',
  'proxy-authenticate',
  'proxy-connection',
  'set-cookie',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function replyHeaders(response: IncomingMessage): Record<string, string> {
  // What a `connection` header names is the connection's too.
  const named = new Set(
    String(response.headers.connection ?? '')
      .toLowerCase()
      .split(',')
      .map((name) => name.trim())
  );
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(response.headers))
    if (value !== undefined && !DROPPED_REPLY_HEADERS.has(name) && !named.has(name))
      headers[name] = Array.isArray(value) ? value.join(', ') : value;
  return headers;
}

/** The content as decoded. Identity is asked for; a server that encodes anyway is decoded here. */
function decodedBody(response: IncomingMessage): Readable {
  const encoding = (response.headers['content-encoding'] ?? '').trim().toLowerCase();
  // These have no body, whatever their headers say about one.
  const empty = [204, 205, 304].includes(response.statusCode ?? 0);
  if (encoding === '' || encoding === 'identity' || empty) return response;
  const decoder =
    encoding === 'gzip' || encoding === 'x-gzip'
      ? createGunzip()
      : encoding === 'deflate'
        ? createInflate()
        : encoding === 'br'
          ? createBrotliDecompress()
          : undefined;
  if (!decoder) throw new RelayFailure('connection_failed');
  // Its errors reach the reader through the decoder, which pipeline destroys with them.
  pipeline(response, decoder, () => undefined);
  return decoder;
}

/** Counts decoded bytes as they arrive, so a small compressed body cannot grow past the limit. */
async function readBounded(body: Readable, maxBytes: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of body as AsyncIterable<Uint8Array>) {
    length += chunk.length;
    if (length > maxBytes) throw new RelayFailure('response_too_large');
    chunks.push(chunk);
  }
  const bytes = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return bytes;
}

/** Every address of the host, all of them public, IPv4 first (Lambda may have no way out by IPv6). */
async function checkedAddresses(
  hostname: string,
  resolve: NonNullable<EgressRelayDependencies['resolve']>
): Promise<ResolvedAddress[]> {
  // A provider has a name. An address would also skip the lookup the connection is held to.
  if (isIP(hostname.replace(/^\[|\]$/gu, '')) !== 0) throw new RelayFailure('destination_refused');
  const addresses = await resolve(hostname);
  if (addresses.length === 0) throw new RelayFailure('connection_failed');
  if (!addresses.every(({ address }) => isPublicAddress(address)))
    throw new RelayFailure('destination_refused');
  return addresses
    .map(({ address }) => ({ address, family: isIP(address) }))
    .sort((a, b) => a.family - b.family);
}

/** Answers the connection's lookup with the checked addresses: the name is not resolved again. */
function fixedLookup(addresses: readonly ResolvedAddress[]): LookupFunction {
  return (_hostname, options, callback) => {
    if (options.all) callback(null, [...addresses]);
    else callback(null, addresses[0].address, addresses[0].family);
  };
}

function failureCode(error: unknown): EgressRelayErrorCode {
  if (error instanceof RelayFailure) return error.code;
  return (error as { code?: unknown } | null)?.code === 'HPE_HEADER_OVERFLOW'
    ? 'response_too_large'
    : 'connection_failed';
}

async function send(
  request: EgressRelayRequest,
  url: URL,
  started: number,
  dependencies: Required<Pick<EgressRelayDependencies, 'resolve' | 'open' | 'now'>>
): Promise<EgressRelayResponse> {
  // The caller's wait began before this function started, which may have taken long.
  const tooLate = () => dependencies.now() > request.sendByMs;
  if (tooLate()) return { error: 'timeout' };
  const timeLeft = Math.min(request.timeoutMs, request.deadlineMs - started);
  let outgoing: ClientRequest | undefined;
  let timer: NodeJS.Timeout | undefined;
  let expired = false;
  // One bound over resolving, connecting and reading.
  const expiry = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      expired = true;
      outgoing?.destroy();
      reject(new RelayFailure('timeout'));
    }, timeLeft);
  });
  const exchange = async (): Promise<EgressRelayResponse> => {
    const addresses = await checkedAddresses(url.hostname, dependencies.resolve);
    if (expired || tooLate()) throw new RelayFailure('timeout');
    const body =
      request.bodyBase64 === undefined ? undefined : decodeEgressBody(request.bodyBase64);
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const sent = dependencies.open(
        {
          protocol: 'https:',
          hostname: url.hostname,
          port: 443,
          path: `${url.pathname}${url.search}`,
          method: request.method,
          headers: {
            // Some provider APIs refuse a request without one.
            'user-agent': 'authrim-egress-relay',
            accept: '*/*',
            ...request.headers,
            'accept-encoding': 'identity',
            ...(body ? { 'content-length': String(body.length) } : {}),
          },
          lookup: fixedLookup(addresses),
          // Trying the next checked address happens before anything is sent.
          autoSelectFamily: true,
          autoSelectFamilyAttemptTimeout: 2_000,
          // A connection of its own: no pooled socket of an earlier host or invocation.
          agent: false,
          rejectUnauthorized: true,
          minVersion: 'TLSv1.2',
        },
        resolve
      );
      outgoing = sent;
      sent.on('error', reject);
      // Without this a connection closed before any response would be noticed by the timer only.
      sent.on('close', () => reject(new RelayFailure('connection_failed')));
      // Connecting takes time too, and a code that is sent is spent: the last look at the clock is
      // on the ready connection, before the first byte of the request.
      sent.on('socket', (socket) => {
        socket.once('encrypted' in socket ? 'secureConnect' : 'connect', () => {
          if (expired || tooLate()) {
            reject(new RelayFailure('timeout'));
            sent.destroy();
          } else sent.end(body);
        });
      });
    });
    const bytes = await readBounded(decodedBody(response), request.maxResponseBytes);
    const reply = parseEgressRelayResponse(
      {
        status: response.statusCode,
        headers: replyHeaders(response),
        bodyBase64: encodeEgressBody(bytes),
      },
      request.maxResponseBytes
    );
    if (!reply) throw new RelayFailure('connection_failed');
    return reply;
  };
  const work = exchange();
  // Once the time is up nobody waits for it any more.
  work.catch(() => undefined);
  try {
    return await Promise.race([work, expiry]);
  } catch (error) {
    return { error: expired ? 'timeout' : failureCode(error) };
  } finally {
    clearTimeout(timer);
    outgoing?.destroy();
  }
}

export function createEgressRelayHandler(
  dependencies: EgressRelayDependencies = {}
): (event: unknown) => Promise<EgressRelayResponse> {
  const resolve =
    dependencies.resolve ??
    ((hostname: string) => resolveName(hostname, { all: true, verbatim: true }));
  const open = dependencies.open ?? httpsRequest;
  const log = dependencies.log ?? ((line: string) => process.stdout.write(`${line}\n`));
  const now = dependencies.now ?? Date.now;
  return async (event) => {
    const started = now();
    const request = parseEgressRelayRequest(event);
    const url = request ? new URL(request.url) : undefined;
    const answer: EgressRelayResponse =
      !request || !url
        ? { error: 'request_invalid' }
        : url.port !== ''
          ? // `URL` drops the scheme's own port, so any port left here is another one.
            { error: 'destination_refused' }
          : await send(request, url, started, { resolve, open, now });
    log(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: 'INFO',
        event: 'authrim.egress_relay',
        ...(url ? { host: url.hostname } : {}),
        ...(isEgressRelayFailure(answer) ? { error: answer.error } : { status: answer.status }),
        durationMs: now() - started,
      })
    );
    return answer;
  };
}

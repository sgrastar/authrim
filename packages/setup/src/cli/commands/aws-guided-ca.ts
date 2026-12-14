/**
 * The RDS CA bundle of `aws init`: AWS's published regional trust bundle, downloaded once into the
 * environment's local directory (`.authrim/aws/<name>/rds-ca.pem`, directory 0700, file 0600, the
 * engine's layout) and reused on resume. Nothing is created in AWS.
 */
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { join } from 'node:path';

export const RDS_TRUST_STORE_HOST = 'truststore.pki.rds.amazonaws.com';
export const CA_MAX_BYTES = 1024 * 1024;
export const CA_TIMEOUT_MS = 15_000;
const REGION = /^[a-z]{2}(?:-[a-z]+)+-\d$/u;
const PEM_BLOCK = /-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+?-----END CERTIFICATE-----/gu;

export interface CaFetchResult {
  status: number;
  body: Buffer;
  /** The body went over the size cap and was cut off. */
  tooLarge?: boolean;
}
/** One GET of the exact URL; a redirect must come back as its 3xx status, never followed. */
export type CaFetcher = (url: string, signal?: AbortSignal) => Promise<CaFetchResult>;

/** Raised with the key of the translated message to show. */
export class CaBundleError extends Error {
  constructor(
    readonly messageKey: string,
    readonly params: Record<string, string | number> = {}
  ) {
    super(messageKey);
  }
}

export const caBundleUrl = (region: string) =>
  `https://${RDS_TRUST_STORE_HOST}/${region}/${region}-bundle.pem`;

export const defaultCaFetcher: CaFetcher = (url, signal) =>
  new Promise<CaFetchResult>((resolveFetch, reject) => {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.hostname !== RDS_TRUST_STORE_HOST)
      return reject(new Error('ca_url_invalid'));
    const req = request(
      parsed,
      { method: 'GET', timeout: CA_TIMEOUT_MS, ...(signal ? { signal } : {}) },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > CA_MAX_BYTES) {
            req.destroy();
            resolveFetch({
              status: response.statusCode ?? 0,
              body: Buffer.alloc(0),
              tooLarge: true,
            });
          } else chunks.push(chunk);
        });
        response.on('end', () =>
          resolveFetch({ status: response.statusCode ?? 0, body: Buffer.concat(chunks) })
        );
        response.on('error', reject);
      }
    );
    req.on('timeout', () => req.destroy(new Error('ca_timeout')));
    req.on('error', reject);
    req.end();
  });

/** One or more PEM certificates and nothing else. */
export function isPemCertificates(text: string): boolean {
  const blocks = text.match(PEM_BLOCK);
  return !!blocks?.length && text.replace(PEM_BLOCK, '').trim() === '';
}

export const sha256Hex = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

export interface CaBundle {
  path: string;
  sha256: string;
  reused: boolean;
}

/** The environment's `rds-ca.pem`: reused when present, otherwise downloaded and checked. */
export async function ensureCaBundle(options: {
  root: string;
  name: string;
  region: string;
  fetcher?: CaFetcher;
  signal?: AbortSignal;
}): Promise<CaBundle> {
  if (!REGION.test(options.region)) throw new CaBundleError('awsGuided.invalid.region');
  const directory = join(options.root, '.authrim', 'aws', options.name);
  const path = join(directory, 'rds-ca.pem');
  const existing = await readFile(path).catch(() => undefined);
  if (existing) {
    if (existing.length > CA_MAX_BYTES || !isPemCertificates(existing.toString('utf8')))
      throw new CaBundleError('awsGuided.ca.failed.existing', { path });
    return { path, sha256: sha256Hex(existing), reused: true };
  }
  let result: CaFetchResult;
  try {
    result = await (options.fetcher ?? defaultCaFetcher)(
      caBundleUrl(options.region),
      options.signal
    );
  } catch {
    throw new CaBundleError('awsGuided.ca.failed.network', { region: options.region });
  }
  if (options.signal?.aborted)
    throw new CaBundleError('awsGuided.ca.failed.network', { region: options.region });
  if (result.status >= 300 && result.status < 400)
    throw new CaBundleError('awsGuided.ca.failed.redirect');
  if (result.status !== 200)
    throw new CaBundleError('awsGuided.ca.failed.status', { status: result.status });
  if (result.tooLarge || result.body.length > CA_MAX_BYTES)
    throw new CaBundleError('awsGuided.ca.failed.size');
  if (!isPemCertificates(result.body.toString('utf8')))
    throw new CaBundleError('awsGuided.ca.failed.format');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink())
    throw new CaBundleError('awsGuided.ca.failed.network', { region: options.region });
  if ((info.mode & 0o077) !== 0) await chmod(directory, 0o700);
  await writeFile(path, result.body, { mode: 0o600, flag: 'wx' });
  return { path, sha256: sha256Hex(result.body), reused: false };
}

/** The digest of a CA bundle file the user named (`--ca-bundle`). */
export async function digestCaFile(path: string): Promise<string | undefined> {
  const bytes = await readFile(path).catch(() => undefined);
  return bytes ? sha256Hex(bytes) : undefined;
}

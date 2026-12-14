import { mkdtemp, readFile, rm, stat, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { initI18n, t } from '../i18n/index.js';
import {
  CaBundleError,
  ensureCaBundle,
  isPemCertificates,
  type CaFetcher,
} from '../cli/commands/aws-guided-ca.js';

const PEM = '-----BEGIN CERTIFICATE-----\nTUlJQ2Zha2U=\n-----END CERTIFICATE-----\n';
const mode = async (path: string) => ((await stat(path)).mode & 0o777).toString(8);

describe('ensureCaBundle', () => {
  let root: string;
  beforeAll(async () => {
    await initI18n('en');
  });
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'authrim-aws-ca-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const fetcher = (result: Awaited<ReturnType<CaFetcher>>, urls: string[] = []): CaFetcher => {
    return async (url) => {
      urls.push(url);
      return result;
    };
  };

  it('downloads the regional bundle into the environment directory (0700 / 0600) and returns its digest', async () => {
    const urls: string[] = [];
    const bundle = await ensureCaBundle({
      root,
      name: 'prod',
      region: 'eu-west-1',
      fetcher: fetcher({ status: 200, body: Buffer.from(PEM) }, urls),
    });
    expect(urls).toEqual([
      'https://truststore.pki.rds.amazonaws.com/eu-west-1/eu-west-1-bundle.pem',
    ]);
    expect(bundle.path).toBe(join(root, '.authrim/aws/prod/rds-ca.pem'));
    expect(bundle.sha256).toBe(createHash('sha256').update(PEM).digest('hex'));
    expect(bundle.reused).toBe(false);
    expect(await readFile(bundle.path, 'utf8')).toBe(PEM);
    expect(await mode(bundle.path)).toBe('600');
    expect(await mode(join(root, '.authrim/aws/prod'))).toBe('700');
  });

  it('reuses an existing file without downloading', async () => {
    await mkdir(join(root, '.authrim/aws/prod'), { recursive: true, mode: 0o700 });
    await writeFile(join(root, '.authrim/aws/prod/rds-ca.pem'), PEM);
    const urls: string[] = [];
    const bundle = await ensureCaBundle({
      root,
      name: 'prod',
      region: 'eu-west-1',
      fetcher: fetcher({ status: 500, body: Buffer.alloc(0) }, urls),
    });
    expect(urls).toEqual([]);
    expect(bundle.reused).toBe(true);
  });

  it('refuses a saved file that is not PEM instead of replacing it', async () => {
    await mkdir(join(root, '.authrim/aws/prod'), { recursive: true });
    await writeFile(join(root, '.authrim/aws/prod/rds-ca.pem'), 'junk');
    await expect(
      ensureCaBundle({
        root,
        name: 'prod',
        region: 'eu-west-1',
        fetcher: fetcher({ status: 200, body: Buffer.from(PEM) }),
      })
    ).rejects.toMatchObject({ messageKey: 'awsGuided.ca.failed.existing' });
  });

  it.each([
    ['not PEM', { status: 200, body: Buffer.from('<html>hi</html>') }, 'format'],
    ['PEM with extra text', { status: 200, body: Buffer.from(`${PEM}extra`) }, 'format'],
    ['empty', { status: 200, body: Buffer.alloc(0) }, 'format'],
    ['oversized', { status: 200, body: Buffer.alloc(0), tooLarge: true }, 'size'],
    ['oversized body', { status: 200, body: Buffer.alloc(1024 * 1024 + 1, 65) }, 'size'],
    ['redirect', { status: 302, body: Buffer.alloc(0) }, 'redirect'],
    ['404', { status: 404, body: Buffer.alloc(0) }, 'status'],
  ] as const)(
    'refuses %s with a translated message and writes nothing',
    async (_label, result, kind) => {
      const error = await ensureCaBundle({
        root,
        name: 'prod',
        region: 'eu-west-1',
        fetcher: fetcher(result as Awaited<ReturnType<CaFetcher>>),
      }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(CaBundleError);
      const failure = error as CaBundleError;
      expect(failure.messageKey).toBe(`awsGuided.ca.failed.${kind}`);
      expect(t(failure.messageKey, failure.params)).not.toBe(failure.messageKey);
      await expect(stat(join(root, '.authrim/aws/prod/rds-ca.pem'))).rejects.toThrow();
    }
  );

  it('reports a network failure and an invalid Region', async () => {
    await expect(
      ensureCaBundle({
        root,
        name: 'prod',
        region: 'eu-west-1',
        fetcher: async () => {
          throw new Error('boom');
        },
      })
    ).rejects.toMatchObject({ messageKey: 'awsGuided.ca.failed.network' });
    await expect(
      ensureCaBundle({
        root,
        name: 'prod',
        region: '../x',
        fetcher: fetcher({ status: 200, body: Buffer.from(PEM) }),
      })
    ).rejects.toMatchObject({ messageKey: 'awsGuided.invalid.region' });
  });

  it('accepts several certificates and nothing else', () => {
    expect(isPemCertificates(PEM + PEM)).toBe(true);
    expect(isPemCertificates('')).toBe(false);
    expect(
      isPemCertificates(`${PEM}-----BEGIN PRIVATE KEY-----\nAA==\n-----END PRIVATE KEY-----\n`)
    ).toBe(false);
  });
});

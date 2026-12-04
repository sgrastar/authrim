import type { FileSummary, FileSummaryStore } from '@authrim/ar-lib-logging/iceberg';

/** Summaries describe immutable files, so a day is plenty: they are cheap to rebuild. */
export const LOG_ICEBERG_FILE_SUMMARY_TTL_SECONDS = 24 * 60 * 60;
const PREFIX = 'log-archive:file-summary:v1:';

async function hmacKey(keyHex: string): Promise<CryptoKey> {
  const raw = new Uint8Array(keyHex.match(/../g)?.map((byte) => parseInt(byte, 16)) ?? []);
  return crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
    'verify',
  ]);
}
const hex = (bytes: ArrayBuffer): string =>
  [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
/** Binds a value to its key and to this format, so a stray or edited entry is not trusted. */
async function mac(key: CryptoKey, cacheKey: string, value: FileSummary): Promise<string> {
  const data = JSON.stringify(['file-summary-v1', cacheKey, value.minEventAt, value.rows]);
  return hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data)));
}

async function kvKey(key: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
  return PREFIX + [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * KV-backed summary cache. It stores only `{ minEventAt, rows }` under a hash of the file
 * identity, signed with the archive content HMAC key; the reader validates every value it gets
 * back and never depends on a hit.
 */
export function createLogIcebergFileSummaryStore(
  kv: KVNamespace,
  hmacKeyHex: string
): FileSummaryStore {
  const signing = hmacKey(hmacKeyHex);
  return {
    async get(keys) {
      const out = new Map<string, FileSummary>();
      await Promise.all(
        keys.map(async (key) => {
          const value = await kv.get<FileSummary & { mac?: unknown }>(await kvKey(key), 'json');
          if (!value || typeof value.mac !== 'string') return;
          const summary = { minEventAt: value.minEventAt, rows: value.rows };
          // A value that does not carry this key's MAC is dropped: the reader then recomputes it.
          if (value.mac === (await mac(await signing, key, summary))) out.set(key, summary);
        })
      );
      return out;
    },
    async put(entries) {
      await Promise.all(
        [...entries].map(async ([key, value]) =>
          kv.put(
            await kvKey(key),
            JSON.stringify({ ...value, mac: await mac(await signing, key, value) }),
            {
              expirationTtl: LOG_ICEBERG_FILE_SUMMARY_TTL_SECONDS,
            }
          )
        )
      );
    },
  };
}

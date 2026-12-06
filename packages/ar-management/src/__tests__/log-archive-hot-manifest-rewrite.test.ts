import { describe, expect, it } from 'vitest';
import {
  hotManifestRewriteSkipReason,
  runHotArchiveManifestRewrite,
} from '../log-archive-hot-manifest-rewrite';

const bucket = {} as never;

describe('hot manifest rewrite job', () => {
  it('applies only to the remote Pipelines archive with its bucket and write token', () => {
    const ready = {
      AUTHRIM_LOG_ARCHIVE_MODE: 'pipeline',
      LOG_ARCHIVE: bucket,
      LOG_ARCHIVE_CATALOG_WRITE_TOKEN: 'token',
    };
    expect(hotManifestRewriteSkipReason(ready)).toBeNull();
    expect(hotManifestRewriteSkipReason({ ...ready, AUTHRIM_LOG_ARCHIVE_MODE: 'scheduled' })).toBe(
      'not_pipeline_mode'
    );
    expect(hotManifestRewriteSkipReason({ ...ready, AUTHRIM_LOG_ARCHIVE_MODE: undefined })).toBe(
      'not_pipeline_mode'
    );
  });

  it('is skipped, not failed, where the bucket binding or the write token is missing', async () => {
    const base = { AUTHRIM_LOG_ARCHIVE_MODE: 'pipeline' };
    expect(
      hotManifestRewriteSkipReason({ ...base, LOG_ARCHIVE_CATALOG_WRITE_TOKEN: 'token' })
    ).toBe('hot_binding_missing');
    expect(hotManifestRewriteSkipReason({ ...base, LOG_ARCHIVE: bucket })).toBe(
      'hot_catalog_credentials_missing'
    );
    await expect(
      runHotArchiveManifestRewrite({ ...base } as never, { assertLease: async () => {} })
    ).resolves.toEqual({ skipped: 'hot_binding_missing' });
  });
});

/**
 * The body size limit of the Admin API: 100 KiB for most routes (enough for a policy or a setting,
 * and it keeps large payloads out), and more where a route takes more by design.
 */
import type { MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Env } from '@authrim/ar-lib-core';

/**
 * The body of a Mapping Set save: its content is held to 128 KiB by the checks of the version
 * create, and the rest is the envelope. The facade reads its body with the same limit.
 */
export const MAPPING_SET_REQUEST_BODY_LIMIT_BYTES = 256 * 1024;

/** The routes whose body is a Mapping Set. */
export function isMappingSetSavePath(path: string): boolean {
  return (
    path === '/api/admin/identity-mapping/sets' ||
    path.startsWith('/api/admin/identity-mapping/sets/')
  );
}

/**
 * An image upload's whole multipart body: the 5 MB the picture itself may be (the handler checks
 * that), and room for the form's boundaries and headers around it.
 */
export const PUBLIC_ASSET_UPLOAD_BODY_MAX_BYTES = 5 * 1024 * 1024 + 64 * 1024;

export function publicBodyLimitMiddleware(
  maxSize = 100 * 1024,
  maxSizeLabel = '100KB'
): MiddlewareHandler<{ Bindings: Env }> {
  return bodyLimit({
    maxSize,
    onError: (ctx) =>
      ctx.json(
        {
          error: 'payload_too_large',
          message: `Request body exceeds maximum allowed size (${maxSizeLabel})`,
        },
        413
      ),
  });
}

export function adminBodyLimitMiddleware(
  userImportMaxUploadBytes: number
): MiddlewareHandler<{ Bindings: Env }> {
  return async (c, next) => {
    const isImportUpload = c.req.path.startsWith('/api/admin/jobs/users/import/upload/');
    const isTenantBackupPart = /^\/api\/admin\/tenant-backups\/uploads\/[^/]+\/parts\/[^/]+$/.test(
      c.req.path
    );
    // The Login UI's images and the platform launchers' backgrounds (5 MB pictures).
    const isPublicAssetUpload =
      c.req.path === '/api/admin/assets/login-ui' ||
      c.req.path === '/api/admin/platform/launchers/assets';
    const isMappingSetSave = isMappingSetSavePath(c.req.path);
    const maxSize = isTenantBackupPart
      ? 8 * 1024 * 1024
      : isImportUpload
        ? userImportMaxUploadBytes
        : isPublicAssetUpload
          ? PUBLIC_ASSET_UPLOAD_BODY_MAX_BYTES
          : isMappingSetSave
            ? MAPPING_SET_REQUEST_BODY_LIMIT_BYTES
            : 100 * 1024;
    const maxSizeLabel = isTenantBackupPart
      ? '8MB'
      : isImportUpload
        ? '50MB'
        : isPublicAssetUpload
          ? '5MB'
          : isMappingSetSave
            ? '256KB'
            : '100KB';

    return bodyLimit({
      maxSize,
      onError: (ctx) => {
        return ctx.json(
          {
            error: 'payload_too_large',
            message: `Request body exceeds maximum allowed size (${maxSizeLabel})`,
          },
          413
        );
      },
    })(c, next);
  };
}

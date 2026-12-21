import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import { adminBodyLimitMiddleware, publicBodyLimitMiddleware } from '../admin-body-limit';

function app() {
  const router = new Hono<{ Bindings: Env }>();
  router.use('/api/admin/*', adminBodyLimitMiddleware(50 * 1024 * 1024));
  router.post('/api/admin/*', async (c) =>
    c.json({ bytes: (await c.req.arrayBuffer()).byteLength })
  );
  router.post('/revoke/batch', publicBodyLimitMiddleware(1024 * 1024, '1MB'), async (c) =>
    c.json({ bytes: (await c.req.arrayBuffer()).byteLength })
  );
  return router;
}

const post = (path: string, bytes: number) =>
  app().request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: new Uint8Array(bytes),
  });

describe('the Admin API body limit', () => {
  it('lets the image uploads carry a 5 MB picture, and keeps 100 KB elsewhere', async () => {
    for (const path of ['/api/admin/assets/login-ui', '/api/admin/platform/launchers/assets']) {
      expect((await post(path, 1024 * 1024)).status).toBe(200);
      // A 5 MB picture with its form around it passes; a body past that room does not.
      expect((await post(path, 5 * 1024 * 1024 + 1024)).status).toBe(200);
      expect((await post(path, 5 * 1024 * 1024 + 64 * 1024 + 1)).status).toBe(413);
    }
    expect((await post('/api/admin/platform/launchers', 200 * 1024)).status).toBe(413);
  });

  it('accommodates 100+ JWT batch revocation payloads up to 1 MB and rejects payloads past 1 MB with 413', async () => {
    expect((await post('/revoke/batch', 250 * 1024)).status).toBe(200);
    expect((await post('/revoke/batch', 1024 * 1024)).status).toBe(200);
    const over = await post('/revoke/batch', 1024 * 1024 + 1);
    expect(over.status).toBe(413);
    await expect(over.json()).resolves.toMatchObject({ error: 'payload_too_large' });
  });
});

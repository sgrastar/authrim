import type { MiddlewareHandler } from 'hono';
import { secureHeaders } from 'hono/secure-headers';

/** What a handler may have to decide for its own page or redirect. */
const HANDLER_OWNED = ['Content-Security-Policy', 'Referrer-Policy'] as const;

const defaults = secureHeaders({
  contentSecurityPolicy: {
    defaultSrc: ["'self'"],
    scriptSrc: ["'self'"],
    styleSrc: ["'self'"],
    imgSrc: ["'self'", 'data:', 'https:'],
    connectSrc: ["'self'"],
    fontSrc: ["'self'"],
    objectSrc: ["'none'"],
    mediaSrc: ["'self'"],
    frameSrc: ["'none'"],
  },
  strictTransportSecurity: 'max-age=63072000; includeSubDomains; preload',
  xFrameOptions: 'DENY',
  xContentTypeOptions: 'nosniff',
  referrerPolicy: 'strict-origin-when-cross-origin',
});

/**
 * The security headers of every answer. A handler's own policy stays: the fragment relay page
 * allows its script by nonce, and an answer whose URL holds a code sends no referrer.
 */
export const securityHeaders: MiddlewareHandler = async (c, next) => {
  let own: [string, string][] = [];
  await defaults(c, async () => {
    await next();
    own = HANDLER_OWNED.flatMap((name): [string, string][] => {
      const value = c.res.headers.get(name);
      return value === null ? [] : [[name, value]];
    });
  });
  for (const [name, value] of own) c.res.headers.set(name, value);
};

import { defineConfig } from 'vitest/config';
import path from 'node:path';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts'],
    fileParallelism: false,
    // The default sign-in mode depends on whether the pinned cf is installed on this Node.js. Pin the
    // suite to one mode so results do not depend on the runner; cf-mode tests set it themselves.
    env: { AUTHRIM_CLOUDFLARE_CLI: 'wrangler' },
    testTimeout: 15_000,
    coverage: {
      reporter: ['text', 'json-summary', 'json', 'html'],
      exclude: ['node_modules', 'dist', '**/*.test.ts'],
    },
  },
  resolve: {
    alias: [
      {
        find: '@authrim/ar-lib-core/utils/zod-legacy-errors',
        replacement: path.resolve(
          import.meta.dirname,
          '../ar-lib-core/src/utils/zod-legacy-errors.ts'
        ),
      },
      {
        find: '@authrim/ar-lib-core/services/control-plane/migration-stream-contract',
        replacement: path.resolve(
          import.meta.dirname,
          '../ar-lib-core/src/services/control-plane/migration-stream-contract.ts'
        ),
      },
      {
        find: '@authrim/ar-lib-core/control-plane',
        replacement: path.resolve(
          import.meta.dirname,
          '../ar-lib-core/src/services/control-plane/index.ts'
        ),
      },
      {
        find: '@authrim/ar-lib-core/services/custom-claims/schema-catalog',
        replacement: path.resolve(
          import.meta.dirname,
          '../ar-lib-core/src/services/custom-claims/schema-catalog.ts'
        ),
      },
      {
        find: '@authrim/ar-lib-core/repositories/admin/internal-notification-event',
        replacement: path.resolve(
          import.meta.dirname,
          '../ar-lib-core/src/repositories/admin/internal-notification-event.ts'
        ),
      },
    ],
  },
});

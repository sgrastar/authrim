/**
 * workerd (Miniflare) integration cases of PR A0 (§17.4).
 *
 * SKIPPED: this package has no workerd test wiring (no @cloudflare/vitest-pool-workers, no
 * Miniflare setup; its suite runs in Node with `cloudflare:workers` mocked). Adding that wiring is
 * a dependency/configuration change outside this step. The in-process harness (do-harness.ts)
 * simulates these behaviours; these cases pin the real runtime once the wiring exists.
 */
import { describe, it } from 'vitest';

const WORKERD_UNAVAILABLE =
  'workerd integration is not wired in ar-lib-core (no @cloudflare/vitest-pool-workers / Miniflare setup)';

describe.skip(`AuthorizationCodeStore on workerd — ${WORKERD_UNAVAILABLE}`, () => {
  it('native storage.transaction with txn.setAlarm: a thrown error leaves neither obligation nor alarm', () => {});
  it('native storage.transaction with txn.setAlarm: a committed one has both', () => {});
  it('the alarm fires after an eviction and a restart (constructor, then alarm())', () => {});
  it('calling an RPC method the deployed class lacks pins the error class and message classifyDoCallFailure treats as unsupported', () => {});
  it('createSessionRpc with the bound argument against a class built from the pre-A0 source: argument ignored, no boundContract (M27)', () => {});
});

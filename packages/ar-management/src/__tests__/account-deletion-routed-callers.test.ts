/**
 * Static guarantees of the caller switch (spec S6 PR 2a §2, §7): on the routed path every full
 * deletion goes through the deletion runner. No routed module (nor the routed branch of the
 * administrator's delete and anonymize) reaches the legacy deletion moves
 * (`transitionCanonicalAccountDeletion`, the runtime user's delete, the saga's directory removal,
 * fence, tombstone and PII erasure), and the retired search purpose `account_delete_retry` is gone.
 * The non-routed legacy admin paths (spec §9) keep theirs.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const source = (file: string) =>
  readFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), 'utf8');

const LEGACY_MOVES = [
  'transitionCanonicalAccountDeletion',
  'deleteRuntimeUser',
  '.deleteUser(',
  'prepareAccountDirectoryRemoval',
  'prepareUnpublishedAccountDirectoryRemoval',
  'fenceAccountDeletion',
  'eraseAccountPiiAfterDirectoryRemovalPrepared',
  'markAccountDirectoryRemovalsReady',
  'hasUnfinishedAccountDeletion',
];

/** The text between two markers of a file (a function's body, a branch). */
function between(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  expect(from, `marker not found: ${start}`).toBeGreaterThanOrEqual(0);
  const to = text.indexOf(end, from + start.length);
  expect(to, `marker not found: ${end}`).toBeGreaterThan(from);
  return text.slice(from, to);
}

describe('the routed deletion callers (static)', () => {
  it.each([
    'account-deletion.ts',
    'account-deletion-recovery.ts',
    'account-deletion-reassert.ts',
    'scim.ts',
    'registration-pending-cleanup.ts',
  ])('%s reaches no legacy deletion move', (file) => {
    const text = source(file);
    for (const move of LEGACY_MOVES) expect(text, `${file}: ${move}`).not.toContain(move);
    // The tombstone is the runner's step only.
    expect(text).not.toContain('writeAccountTombstone(');
  });

  it('the runner writes the tombstone itself, and never through a legacy move', () => {
    const text = source('account-deletion-runner.ts');
    for (const move of LEGACY_MOVES) expect(text, move).not.toContain(move);
  });

  it("the administrator's routed delete runs the runner only", () => {
    const routed = between(
      source('admin-users.ts'),
      'export async function adminUserDeleteHandler(',
      'const authCtx = createAuthContextFromHono(c, tenantId);'
    );
    expect(routed).toContain('deleteAccount(c.env');
    expect(routed).toContain("purpose: 'account_delete'");
    for (const move of LEGACY_MOVES) expect(routed, move).not.toContain(move);
    expect(routed).not.toContain('writeAccountTombstone(');
  });

  it('the routed anonymization runs the runner only', () => {
    const routed = between(source('admin.ts'), 'async function anonymizeRoutedAccount(', '\n}\n');
    expect(routed).toContain('deleteAccount(c.env');
    expect(routed).toContain("kind: 'anonymize'");
    for (const move of LEGACY_MOVES) expect(routed, move).not.toContain(move);
    expect(routed).not.toContain('writeAccountTombstone(');
  });

  it('no caller asks for the retired account_delete_retry purpose', () => {
    for (const file of [
      'admin.ts',
      'admin-users.ts',
      'scim.ts',
      'registration-pending-cleanup.ts',
      'cross-shard-account-list.ts',
    ])
      expect(source(file), file).not.toContain('account_delete_retry');
  });
});

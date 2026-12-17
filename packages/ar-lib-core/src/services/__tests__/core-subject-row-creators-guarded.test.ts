/**
 * K3: every runtime statement that creates a row of a subject in the account database
 * (`role_assignments`, `group_memberships`, `dynamic_group_evaluations`, `passkeys`) is gated on
 * the subject's live Core row (`liveSubjectExistsSql`, or the same correlated `identity_accounts`
 * check). Sites are pinned by file, so a new writer fails here until it is classified; the sites
 * that are not account-database subject rows are listed with the reason.
 *
 * Revocations (group-membership.ts revokeGroupMembership / revokeManualGroupMemberships, and the
 * dynamic expiry of publication.ts) only UPDATE existing rows of the subject; their one
 * row-creating statement is the gated input-revision bump (group-input-mutations.ts), run after
 * the subject's S0. For a removed subject they are a no-op by design and do not throw.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const PACKAGES_DIR = fileURLToPath(new URL('../../../../', import.meta.url));
const TABLES = ['role_assignments', 'group_memberships', 'dynamic_group_evaluations', 'passkeys'];
const INSERT = new RegExp(`INSERT(?:\\s+OR\\s+\\w+)?\\s+INTO\\s+"?(${TABLES.join('|')})\\b`, 'g');

/** file → table → number of row-creating statements, all gated on a live subject. */
const GUARDED: Record<string, Record<string, number>> = {
  'ar-lib-core/src/db/group-input-mutations.ts': { dynamic_group_evaluations: 3 },
  'ar-lib-core/src/repositories/core/passkey.ts': { passkeys: 1 },
  'ar-lib-core/src/services/dynamic-groups/publication.ts': {
    group_memberships: 1,
    dynamic_group_evaluations: 3,
  },
  'ar-lib-core/src/services/group-membership.ts': { group_memberships: 2 },
  'ar-lib-core/src/services/invitation-auth-core.ts': { role_assignments: 1 },
  'ar-lib-core/src/services/jit-role-assignment.ts': { role_assignments: 1 },
  'ar-lib-core/src/services/passkey-enrolment-link/consume.ts': { passkeys: 1 },
  'ar-lib-core/src/storage/adapters/cloudflare-adapter.ts': { passkeys: 1 },
  'ar-lib-core/src/storage/repositories/role-assignment-store.ts': { role_assignments: 1 },
  'ar-management/src/admin-rbac.ts': { role_assignments: 1 },
};

/** Sites that write no account-database row of a subject, by path. */
const NOT_SUBJECT_ROWS: Record<string, Record<string, number>> = {
  // The plain boundary insert of the DSQL capability, whose schema holds no identity_accounts;
  // the SQL runtimes use the gated variant in the same file.
  'ar-lib-core/src/db/group-input-mutations.ts': { dynamic_group_evaluations: 1 },
  // Tenant metadata database (DynamicGroupStore and its K6m tombstone): no Core row there.
  'ar-lib-core/src/services/dynamic-groups/store.ts': { dynamic_group_evaluations: 1 },
  'ar-lib-core/src/services/dynamic-groups/evaluation-tombstone.ts': {
    dynamic_group_evaluations: 1,
  },
  // `shard_scan` rows (K7: no user).
  'ar-management/src/dynamic-groups-runtime.ts': { dynamic_group_evaluations: 1 },
  // Provisioning ownership records on the tenant metadata database: subject_id holds the id of
  // the membership or entitlement they own, not a user.
  'ar-management/src/identity-mapping-control-plane.ts': { role_assignments: 1 },
  // K9 tooling (the rehearsal's synthetic fixture), not runtime.
  'ar-runtime-aws/src/rehearsal/synthetic-fixture.ts': { passkeys: 1 },
};

// The publication's `fence` (publication.ts replaceStatements) holds the same check on an
// `active` account, which the next test pins.
const GATE = /LIVE_SUBJECT_EXISTS_SQL|existsSql|FROM identity_accounts|\$\{fence\}/;

function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (['node_modules', 'dist', '__tests__', '__fixtures__', '.svelte-kit'].includes(entry.name))
      return [];
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(ts|js)$/.test(entry.name) && !/\.(test|spec|stories|d)\./.test(entry.name)
      ? [path]
      : [];
  });
}

function runtimeFiles(): Array<{ file: string; source: string }> {
  return readdirSync(PACKAGES_DIR, { withFileTypes: true }).flatMap((entry) => {
    if (!entry.isDirectory()) return [];
    let files: string[];
    try {
      files = sourceFiles(join(PACKAGES_DIR, entry.name, 'src'));
    } catch {
      return [];
    }
    return files.map((path) => ({
      file: relative(PACKAGES_DIR, path),
      source: withoutComments(readFileSync(path, 'utf8')),
    }));
  });
}

/** The statement text: from the INSERT to the end of its template literal (every site is one). */
function statementAt(source: string, index: number): string {
  const end = source.slice(index).indexOf('`');
  return source.slice(index, end < 0 ? undefined : index + end);
}

describe('account-database subject rows are created only for a live subject (K3)', () => {
  const files = runtimeFiles();

  it('pins every row-creating statement, gated or classified', () => {
    const gated: Record<string, Record<string, number>> = {};
    const ungated: Record<string, Record<string, number>> = {};
    for (const { file, source } of files) {
      for (const match of source.matchAll(INSERT)) {
        const target = GATE.test(statementAt(source, match.index ?? 0)) ? gated : ungated;
        target[file] ??= {};
        target[file][match[1]] = (target[file][match[1]] ?? 0) + 1;
      }
    }
    expect(gated).toEqual(GUARDED);
    expect(ungated).toEqual(NOT_SUBJECT_ROWS);
  });

  it("keeps the publication's fence on the subject's active Core row", () => {
    const source = files.find(
      (entry) => entry.file === 'ar-lib-core/src/services/dynamic-groups/publication.ts'
    )?.source;
    expect(source).toMatch(
      /const fence = `[\s\S]*?FROM identity_accounts AS account WHERE account\.tenant_id = \?\s+AND account\.user_id = \? AND account\.lifecycle_state = 'active'\)`/
    );
  });

  it('takes the subject lock (S0) in every file that creates a gated row', () => {
    // accountHoldStatement is the lifecycle store's lock of the same row, with stricter conditions
    // (the exact state observed), taken first in a passkey enrolment link's batch.
    const lock = /liveSubjectGuards?\(|batchForLiveSubjects\(|lockStatement|accountHoldStatement\(/;
    const missing = Object.keys(GUARDED).filter((file) => {
      const source = files.find((entry) => entry.file === file)?.source ?? '';
      return !lock.test(source);
    });
    expect(missing).toEqual([]);
  });
});

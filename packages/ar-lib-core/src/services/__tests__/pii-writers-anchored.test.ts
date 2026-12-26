/**
 * K1: every runtime statement that creates a row in the PII tables an account deletion erases
 * (`linked_identities`, `screen_responses`, `subject_identifiers`, `pii_identity_operations`,
 * `pii_audit_events`, and the `anonymization_map` rows of `pii_erasure_tombstones`) runs in one
 * batch with the account's PII anchor upsert, so it is refused once the account's PII is frozen
 * for deletion. Sites are pinned by file, so a new writer fails here until it is classified.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const PACKAGES_DIR = fileURLToPath(new URL('../../../../', import.meta.url));

const TABLES = [
  'linked_identities',
  'screen_responses',
  'subject_identifiers',
  'pii_identity_operations',
  'pii_audit_events',
] as const;

/**
 * file → table → number of row-creating statements. Every one of them is K1 (anchored in the
 * same batch); guest-upgrade.ts is the guest saga (K8), which is anchored as well.
 */
const PINNED_SITES: Record<string, Partial<Record<(typeof TABLES)[number], number>>> = {
  'ar-auth/src/did-link.ts': { pii_identity_operations: 1 },
  'ar-auth/src/login-runtime-flow.ts': { screen_responses: 1 },
  'ar-bridge/src/services/linked-identity-store.ts': { linked_identities: 1 },
  'ar-lib-core/src/repositories/guest-upgrade.ts': { pii_identity_operations: 1 },
  'ar-lib-core/src/repositories/pii/linked-identity.ts': { linked_identities: 1 },
  'ar-lib-core/src/repositories/pii/subject-identifier.ts': { subject_identifiers: 2 },
  'ar-management/src/account-identifier-replacement.ts': { pii_identity_operations: 1 },
  'ar-management/src/auth-account-provisioning-core.ts': {
    linked_identities: 1,
  },
  'ar-management/src/external-idp-account-provisioning-core.ts': {
    pii_identity_operations: 1,
  },
  'ar-management/src/identifier-replacement-operation.ts': {
    pii_identity_operations: 1,
    pii_audit_events: 1,
  },
  'ar-saml/src/sp/acs.ts': { linked_identities: 2 },
};

const ANCHOR_CALL =
  /\b(?:executeWithActiveAccountPiiAnchor|ensureActiveAccountPiiAnchorStatement)\(/;
const FUNCTION_START =
  /\n(?:export\s+)?(?:async\s+)?function\s+\w+|\n\s+(?:(?:private|public|protected)\s+)?(?:async\s+)?\w+\([^)\n]*\)[^\n{;]*\{\n/g;

function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (['node_modules', 'dist', '__tests__', '__fixtures__', '.svelte-kit'].includes(entry.name)) {
      return [];
    }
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

/** The text of the function that holds `index`: from its start to the next function's start. */
function enclosingFunction(source: string, index: number): string {
  let start = 0;
  let end = source.length;
  for (const match of source.matchAll(FUNCTION_START)) {
    const at = match.index ?? 0;
    if (at < index) start = at;
    else {
      end = at;
      break;
    }
  }
  return source.slice(start, end);
}

describe('PII writers are anchored (K1)', () => {
  const files = runtimeFiles();

  it('pins every row-creating statement of the erased PII tables', () => {
    const found: Record<string, Record<string, number>> = {};
    for (const { file, source } of files) {
      for (const match of source.matchAll(
        new RegExp(`INSERT(?:\\s+OR\\s+\\w+)?\\s+INTO\\s+(${TABLES.join('|')})\\b`, 'g')
      )) {
        found[file] ??= {};
        found[file][match[1]] = (found[file][match[1]] ?? 0) + 1;
      }
    }
    expect(found).toEqual(PINNED_SITES);
  });

  it('creates those rows only in a function that runs the PII anchor upsert', () => {
    const unanchored: string[] = [];
    for (const { file, source } of files) {
      if (!PINNED_SITES[file]) continue;
      for (const match of source.matchAll(
        new RegExp(`INSERT(?:\\s+OR\\s+\\w+)?\\s+INTO\\s+(${TABLES.join('|')})\\b`, 'g')
      )) {
        if (!ANCHOR_CALL.test(enclosingFunction(source, match.index ?? 0)))
          unanchored.push(`${file}: ${match[1]}`);
      }
    }
    expect(unanchored).toEqual([]);
  });

  it('keeps no INSERT OR IGNORE / OR REPLACE on these tables', () => {
    const offenders = files.flatMap(({ file, source }) =>
      [
        ...source.matchAll(
          new RegExp(
            `INSERT\\s+OR\\s+\\w+\\s+INTO\\s+(${TABLES.join('|')}|pii_erasure_tombstones)\\b`,
            'g'
          )
        ),
      ].map((match) => `${file}: ${match[1]}`)
    );
    expect(offenders).toEqual([]);
  });

  // An SQL row value, not a string list: a mapping row created by VALUES or INSERT … SELECT.
  it('creates anonymization mappings only through the anchored path', () => {
    const sites = files.flatMap(({ file, source }) =>
      [...source.matchAll(/(?:\?\s*,|VALUES\s*\()\s*'anonymization_map'\s*,/g)].map((match) => ({
        file,
        anchored: ANCHOR_CALL.test(enclosingFunction(source, match.index ?? 0)),
      }))
    );
    expect(sites).toEqual([
      { file: 'ar-lib-core/src/services/audit/anonymization.ts', anchored: true },
    ]);
  });
});

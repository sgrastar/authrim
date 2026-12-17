// The Core end-user role may INSERT coordination rows, with a fixed set of columns. PostgreSQL
// cannot narrow an INSERT by row, so which rows it writes is held by the statements the sign-in
// code runs: every INSERT of a coordination row in the sign-in packages writes a consent statement
// guard (namespace `schema_metadata`), names only the columns the role may insert, and is not one
// the end-user role is never given. A new INSERT elsewhere must be added to the list of statements
// no end-user connection runs, with its reason, or narrowed the same way.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CORE_RUNTIME_PERMISSION_MANIFEST } from '../runtime-role-permissions';

const PACKAGES = resolve(__dirname, '../../../..');
/** The packages whose code runs over the tenant runtime's end-user connections. */
const SIGN_IN_SOURCES = [
  'ar-lib-core/src',
  'ar-auth/src',
  'ar-token/src',
  'ar-userinfo/src',
  'ar-discovery/src',
];
/**
 * INSERTs of coordination rows that no end-user connection runs: each is reached from the Admin
 * API, a maintenance job or a surface the tenant runtime does not mount.
 */
const NOT_ON_END_USER_CONNECTIONS = new Set([
  // Dynamic group epochs and policy rule versions: written by the Admin API's group and role
  // writes.
  'ar-lib-core/src/db/group-input-mutations.ts',
  'ar-lib-core/src/services/dynamic-groups/role-guard.ts',
  // The deletion of guest accounts (an administrative job); sign-in only reads their lifecycle.
  'ar-lib-core/src/repositories/guest-lifecycle.ts',
  // The DID document cache of verifiable credentials, not mounted on the tenant runtime.
  'ar-lib-core/src/repositories/vc/did-document-cache.ts',
  // A statement's projection: enqueued and run by the Admin API and its jobs.
  'ar-lib-core/src/services/statement-consent-generations.ts',
  // Issuing an enrolment link: the Admin API's writer.
  'ar-lib-core/src/services/passkey-enrolment-link/issue.ts',
]);

function sources(directory: string): string[] {
  const files: string[] = [];
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) {
      if (name !== '__tests__' && name !== 'test' && name !== 'node_modules')
        files.push(...sources(path));
    } else if (/\.ts$/u.test(name) && !/\.(test|spec)\.ts$/u.test(name) && !name.endsWith('.d.ts'))
      files.push(path);
  }
  return files;
}

/** Each `INSERT INTO core_coordination_state (...) <rest>` of a file: its columns and the rest. */
function inserts(text: string): Array<{ columns: string[]; rest: string }> {
  const found: Array<{ columns: string[]; rest: string }> = [];
  for (const match of text.matchAll(
    /INSERT INTO core_coordination_state\s*\(([^)]*)\)([\s\S]{0,400})/gu
  ))
    found.push({
      columns: match[1].split(',').map((column) => column.trim()),
      rest: match[2],
    });
  return found;
}

describe('the coordination rows the Core end-user role inserts', () => {
  const insertable = new Set(
    CORE_RUNTIME_PERMISSION_MANIFEST.endUserWriteExceptions?.find(
      (write) => write.table === 'core_coordination_state'
    )?.insertableColumns ?? []
  );

  it('grants a column list, never an expiry or a lease', () => {
    expect(insertable.size).toBeGreaterThan(0);
    for (const column of ['expires_at', 'lease_owner', 'lease_expires_at'])
      expect(insertable.has(column), column).toBe(false);
  });

  it('are consent statement guards with the granted columns only, wherever sign-in inserts one', () => {
    let checked = 0;
    const seen = new Set<string>();
    for (const root of SIGN_IN_SOURCES)
      for (const file of sources(join(PACKAGES, root))) {
        const text = readFileSync(file, 'utf8');
        const found = inserts(text);
        if (found.length === 0) continue;
        const name = relative(PACKAGES, file);
        seen.add(name);
        if (NOT_ON_END_USER_CONNECTIONS.has(name)) continue;
        for (const statement of found) {
          checked += 1;
          for (const column of statement.columns)
            expect(insertable.has(column), `${name}: ${column}`).toBe(true);
          expect(statement.rest, name).toMatch(
            /^\s*(?:VALUES|SELECT)\s*\(?\s*\?,\s*'schema_metadata'/u
          );
        }
      }
    // The consent statement writes of sign-in.
    expect(seen).toContain('ar-lib-core/src/services/statement-consent-writes.ts');
    expect(checked).toBeGreaterThanOrEqual(2);
    // Every listed exception still inserts one (a stale entry would hide a new statement).
    for (const name of NOT_ON_END_USER_CONNECTIONS) expect(seen, name).toContain(name);
  });
});

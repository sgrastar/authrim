import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ADMIN_STEP_UP_ALWAYS_ENFORCED, ADMIN_STEP_UP_OPERATIONS } from '../admin-step-up';

/** The workers that serve the Admin API, whose routes call the step-up gate. */
const SOURCES = ['../../../../ar-management/src', '../../../../ar-saml/src'].map((path) =>
  fileURLToPath(new URL(path, import.meta.url))
);

/**
 * Operations in the catalog with no route yet. Adding one here needs a reason: an operation in
 * the catalog that no route checks is protected by nothing.
 */
const NO_ROUTE_YET = new Set(['admin.grace.extend', 'admin.recovery.settings.update']);

function sources(directory: string): string[] {
  const files: string[] = [];
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) {
      if (name === '__tests__' || name === 'node_modules') continue;
      files.push(...sources(path));
    } else if (name.endsWith('.ts') && !name.endsWith('.test.ts')) {
      files.push(path);
    }
  }
  return files;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

describe('admin step-up catalog coverage', () => {
  it('never switches off or exempts the wallet allowlist change', () => {
    expect(ADMIN_STEP_UP_ALWAYS_ENFORCED.has('wallet_allowlist.update')).toBe(true);
  });

  it('never switches off or exempts the credential issuance settings changes', () => {
    expect(ADMIN_STEP_UP_ALWAYS_ENFORCED.has('end_user_issuance.update')).toBe(true);
    expect(ADMIN_STEP_UP_ALWAYS_ENFORCED.has('pre_authorized_issuance.update')).toBe(true);
  });

  it('never switches off or exempts the bulk revoke by wallet', () => {
    expect(ADMIN_STEP_UP_ALWAYS_ENFORCED.has('end_user_credentials.revoke_by_wallet')).toBe(true);
  });

  it('never switches off or exempts the credential event requeue and re-evaluation', () => {
    expect(ADMIN_STEP_UP_ALWAYS_ENFORCED.has('end_user_credentials.requeue_event')).toBe(true);
    expect(ADMIN_STEP_UP_ALWAYS_ENFORCED.has('end_user_credentials.reevaluate')).toBe(true);
  });

  it('asks L1 to issue or revoke an enrolment link and L2 to add a passkey, never switched off', () => {
    expect(ADMIN_STEP_UP_OPERATIONS['user.passkey_enrolment.issue']).toBe('L1');
    expect(ADMIN_STEP_UP_OPERATIONS['user.passkey_enrolment.issue_additional']).toBe('L2');
    expect(ADMIN_STEP_UP_OPERATIONS['user.passkey_enrolment.revoke']).toBe('L1');
    for (const operation of [
      'user.passkey_enrolment.issue',
      'user.passkey_enrolment.issue_additional',
      'user.passkey_enrolment.revoke',
    ] as const)
      expect(ADMIN_STEP_UP_ALWAYS_ENFORCED.has(operation)).toBe(true);
  });

  it('never switches off or exempts the approval of another admin’s operation', () => {
    expect(ADMIN_STEP_UP_OPERATIONS['admin_step_up.approval.decide']).toBe('L2');
    expect(ADMIN_STEP_UP_ALWAYS_ENFORCED.has('admin_step_up.approval.decide')).toBe(true);
  });

  it('has no operation at L3 unless a tenant raises it', () => {
    expect(Object.values<string>(ADMIN_STEP_UP_OPERATIONS)).not.toContain('L3');
  });

  const text = SOURCES.flatMap(sources)
    .map((path) => readFileSync(path, 'utf8'))
    .join('\n');

  it.each(Object.keys(ADMIN_STEP_UP_OPERATIONS).filter((op) => !NO_ROUTE_YET.has(op)))(
    'has a route that asks for %s',
    (operation) => {
      // Asked for directly (perhaps as one of two), through logging-control's `requireLoggingStepUp(c, '<op>', ...)`, or
      // together with another operation of the same request.
      const asked =
        text.includes(`operation: '${operation}'`) ||
        new RegExp(`operation: [^\\n'|]*\\? [^\\n]*'${escapeRegExp(operation)}'`).test(text) ||
        new RegExp(`requireLoggingStepUp\\(\\s*c,\\s*'${escapeRegExp(operation)}'`).test(text) ||
        new RegExp(`alsoCovers: [^\\n]*\\['${escapeRegExp(operation)}'\\]`).test(text);
      expect(asked).toBe(true);
    }
  );

  it('lists only operations of the catalog as having no route yet', () => {
    for (const operation of NO_ROUTE_YET) {
      expect(Object.keys(ADMIN_STEP_UP_OPERATIONS)).toContain(operation);
      // Once a route asks for it, it leaves this list.
      expect(text).not.toContain(`operation: '${operation}'`);
    }
  });
});

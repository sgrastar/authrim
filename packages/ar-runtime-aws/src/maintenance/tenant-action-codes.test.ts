// The codes the tenant actions and the tenant readiness can name: the exported list matches the
// sources, and the guided setup scripts recognise every one of them (and nothing setup-time).
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { KMS_PROBE_UNAVAILABLE } from '../keys/kms-probe';
import { OIDC_PROTOCOL_SURFACE_INVALID } from '../tenant/oidc-surface';
import { TENANT_BOOTSTRAP_INCOMPLETE, TENANT_PHASE_UNAVAILABLE } from '../tenant/tenant-phase';
import {
  AWS_TENANT_ACTION_CODES,
  AWS_TENANT_BOOTSTRAP_CODES,
  AWS_TENANT_READINESS_CODES,
  AWS_TENANT_SIGNING_KEY_CODES,
} from './tenant-action-codes';

const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const maintenanceSources = [
  ...readdirSync(new URL('./', import.meta.url))
    .filter((file) => file.endsWith('.ts') && !file.includes('.test.'))
    .map((file) => source(`./${file}`)),
  source('../tenant/tenant-seed-writes.ts'),
  source('../tenant/passkey-login-flow-definition.ts'),
  source('../keys/signing-key-seed.ts'),
  source('../keys/core-batch-guard.ts'),
];

/** Codes named in the readiness's source: its literals, and the constants it imports. */
function readinessSourceCodes(): Set<string> {
  const codes = new Set<string>([
    OIDC_PROTOCOL_SURFACE_INVALID,
    KMS_PROBE_UNAVAILABLE,
    TENANT_PHASE_UNAVAILABLE,
    TENANT_BOOTSTRAP_INCOMPLETE,
  ]);
  const text = source('../tenant/tenant-readiness.ts');
  for (const match of text.matchAll(/'((?:aws|signing|token|oidc|tenant)_[a-z0-9_]+)'/gu))
    codes.add(match[1]);
  // Not a readiness answer: a refused cache setting when the readiness is created.
  codes.delete('tenant_readiness_cache_ttl_invalid');
  return codes;
}

/** The tenant actions' and signing keys' refusals named in the maintenance sources. */
function maintenanceSourceCodes(): Set<string> {
  const codes = new Set<string>();
  for (const text of maintenanceSources) {
    for (const match of text.matchAll(/new TenantBootstrapError\('([a-z0-9_]+)'\)/gu))
      codes.add(match[1]);
    for (const match of text.matchAll(/new SigningKeyMaintenanceError\('([a-z0-9_]+)'\)/gu))
      codes.add(`aws_signing_keys_${match[1]}`);
    for (const match of text.matchAll(/return '(aws_signing_keys_[a-z0-9_]+)';/gu))
      codes.add(match[1]);
  }
  return codes;
}

describe('tenant action codes', () => {
  it('lists every readiness code of the source, and nothing else', () => {
    expect([...AWS_TENANT_READINESS_CODES].sort()).toEqual([...readinessSourceCodes()].sort());
  });

  it('lists every refusal of the tenant and signing-key actions in the source', () => {
    const listed = new Set<string>([
      ...AWS_TENANT_BOOTSTRAP_CODES,
      ...AWS_TENANT_SIGNING_KEY_CODES,
    ]);
    const named = maintenanceSourceCodes();
    expect(named.size).toBeGreaterThan(10);
    for (const code of named) expect(listed, code).toContain(code);
    // Each bootstrap code is still thrown somewhere (none listed that no source names).
    for (const code of AWS_TENANT_BOOTSTRAP_CODES) expect(named, code).toContain(code);
  });

  it('holds well-formed, distinct codes the handler passes on', () => {
    expect(new Set(AWS_TENANT_ACTION_CODES).size).toBe(AWS_TENANT_ACTION_CODES.length);
    for (const code of AWS_TENANT_ACTION_CODES)
      expect(code, code).toMatch(/^[a-z][a-z0-9_]{1,80}$/u);
  });

  it('is recognised by the guided setup scripts, code by code', async () => {
    const scripts = (await import(
      new URL('../../scripts/setup-guided-maintenance.mjs', import.meta.url).href
    )) as {
      TENANT_READINESS_CODE: RegExp;
      maintenanceFailureCode: (payload: unknown) => string;
    };
    for (const action of ['tenant-bootstrap', 'tenant-enable', 'tenant-status'])
      for (const code of AWS_TENANT_ACTION_CODES)
        expect(
          scripts.maintenanceFailureCode({
            errorMessage: `aws_database_maintenance_failed:${action}:${code}`,
          }),
          code
        ).toBe(code);
    // `tenant-status` answers a readiness or a tenant action code as its `readiness`.
    for (const code of [...AWS_TENANT_READINESS_CODES, ...AWS_TENANT_BOOTSTRAP_CODES])
      expect(scripts.TENANT_READINESS_CODE.test(code), code).toBe(true);
    // A setup-time refusal is never taken for one of the job's.
    expect(scripts.TENANT_READINESS_CODE.test('aws_kms_endpoint_required')).toBe(false);
    expect(
      scripts.maintenanceFailureCode({
        errorMessage: 'aws_database_maintenance_failed:tenant-enable:aws_kms_endpoint_required',
      })
    ).toBe('aws_setup_maintenance_invocation_failed');
  });
});

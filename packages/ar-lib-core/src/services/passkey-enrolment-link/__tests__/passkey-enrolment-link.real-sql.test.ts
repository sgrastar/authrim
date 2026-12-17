/**
 * Passkey enrolment links against the real migrated Core schema on SQLite (foreign keys on), each
 * connection behind the real D1 adapter over a D1-like binding: a batch commits as one
 * transaction and its row counts are checked only afterwards, as on D1. Two independent
 * connections to the same database file stand for two concurrent requests.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  buildMigratedCoreTemplate,
  type MigratedCoreCopy,
  type MigratedCoreTemplate,
} from '../../../repositories/__tests__/helpers/migrated-core-template';
import type { Sqlite } from '../../../repositories/__tests__/helpers/two-connection-stores';
import { defineEnrolmentScenarios, type EnrolmentWorld } from './enrolment-scenarios';

let template: MigratedCoreTemplate;
beforeAll(() => {
  template = buildMigratedCoreTemplate('enrolment-template');
}, 120_000);
afterAll(() => template.dispose());

let copy: MigratedCoreCopy;
let current: EnrolmentWorld;
let sqlite: Sqlite;
beforeEach(() => {
  copy = template.copy();
  const a = copy.connect();
  const b = copy.connect();
  sqlite = a.db;
  current = { a: a.adapter, b: b.adapter };
});
afterEach(() => copy.close());

defineEnrolmentScenarios('SQLite behind the D1 adapter', () => current);

describe('core_coordination_state status CHECK for enrolment links', () => {
  const insert = (namespace: string, status: string | null) =>
    sqlite
      .prepare(
        `INSERT INTO core_coordination_state (scope_id, namespace, state_key, status, updated_at)
         VALUES ('tenant-x', ?, ?, ?, 1)`
      )
      .run(namespace, `key-${crypto.randomUUID()}`, status);

  it.each([['issued'], ['consumed'], ['revoked']])('accepts %s', (status) => {
    expect(() => insert('end_user_credential_enrolment', status)).not.toThrow();
  });

  it('refuses any other status in the enrolment namespace', () => {
    expect(() => insert('end_user_credential_enrolment', 'active')).toThrow(/CHECK/u);
    expect(() =>
      sqlite.exec(
        `UPDATE core_coordination_state SET status = 'expired'
          WHERE namespace = 'end_user_credential_enrolment'`
      )
    ).not.toThrow();
    insert('end_user_credential_enrolment', 'issued');
    expect(() =>
      sqlite.exec(
        `UPDATE core_coordination_state SET status = 'expired'
          WHERE namespace = 'end_user_credential_enrolment'`
      )
    ).toThrow(/CHECK/u);
  });

  it('refuses a missing status in the enrolment namespace', () => {
    expect(() => insert('end_user_credential_enrolment', null)).toThrow(/CHECK/u);
    insert('end_user_credential_enrolment', 'issued');
    expect(() =>
      sqlite.exec(
        `UPDATE core_coordination_state SET status = NULL
          WHERE namespace = 'end_user_credential_enrolment'`
      )
    ).toThrow(/CHECK/u);
  });

  it('leaves the statuses of other namespaces unconstrained', () => {
    expect(() => insert('runtime_probe', 'anything')).not.toThrow();
    expect(() => insert('key_manager_state', 'active')).not.toThrow();
  });
});

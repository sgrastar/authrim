import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import {
  capacityFor,
  DATABASE_CLASS_MEMORY,
  DEFAULT_DATABASE_CLASS,
  SERVING_INSTANCE_CONNECTIONS,
} from './setup-capacity.mjs';

test('each class: the derived numbers follow from its memory', () => {
  for (const [databaseClass, memory] of Object.entries(DATABASE_CLASS_MEMORY)) {
    const nominal = Math.floor(memory / 9531392);
    const planned = Math.floor(0.55 * nominal);
    const serving = Math.min(100, Math.max(1, Math.floor((planned - 12 - 11 - 10) / 8)));
    assert.deepEqual(capacityFor(databaseClass), {
      databaseClass,
      nominalMaxConnections: nominal,
      plannedConnections: planned,
      servingConcurrency: serving,
      apiRateLimit: 2 * serving,
      apiBurstLimit: Math.max(10, 2 * serving),
      uiConcurrency: Math.min(20, Math.max(5, 2 * serving)),
      worstCaseConnections: 8 * serving + 33,
    });
    assert.ok(capacityFor(databaseClass).worstCaseConnections <= planned);
  }
  assert.deepEqual(
    Object.keys(DATABASE_CLASS_MEMORY).map((name) => capacityFor(name).servingConcurrency),
    [3, 11, 26, 57]
  );
  assert.equal(DEFAULT_DATABASE_CLASS, 'db.t4g.small');
});

test('an unknown class is refused', () => {
  for (const name of ['db.r6g.large', 'db.t4g.xlarge', 'toString', undefined])
    assert.throws(() => capacityFor(name), { code: 'aws_setup_database_class_unsupported' });
});

test('every class passes the foundation template pattern', () => {
  const template = readFileSync(
    new URL('../deploy/saml-idp-foundation.yaml', import.meta.url),
    'utf8'
  );
  const pattern = /DatabaseInstanceClass:[^]*?AllowedPattern: '([^']+)'/u.exec(template)[1];
  for (const name of Object.keys(DATABASE_CLASS_MEMORY)) assert.match(name, new RegExp(pattern));
});

test('the serving connections are the runtime per-instance budget', () => {
  const source = new URL('../src/startup/connection-budget.ts', import.meta.url);
  assert.ok(
    existsSync(source),
    'src/startup/connection-budget.ts is missing: the capacity formula has no runtime budget to match'
  );
  const found = /export const SERVING_INSTANCE_CONNECTION_BUDGET\s*=\s*(\d+)\b/u.exec(
    readFileSync(source, 'utf8')
  );
  assert.ok(found, 'SERVING_INSTANCE_CONNECTION_BUDGET is not exported as a number');
  assert.equal(Number(found[1]), SERVING_INSTANCE_CONNECTIONS);
});

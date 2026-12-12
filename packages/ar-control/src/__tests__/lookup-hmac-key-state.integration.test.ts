import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LookupHmacKeyStateService } from '../lookup-hmac-key-state';
import { controlDatabase, d1Over } from './support/sqlite-d1';

const FINGERPRINT = 'a'.repeat(64);

describe('LookupHmacKeyStateService', () => {
  let database: DatabaseSync;
  let service: LookupHmacKeyStateService;

  beforeEach(() => {
    database = controlDatabase({ foreignKeys: true });
    database.exec(
      `INSERT INTO control_environments (
         environment_id, environment_name, issuer, lifecycle_state, created_at, updated_at
       ) VALUES
         ('test', 'test', 'urn:authrim:control:test', 'active', 1, 1),
         ('other', 'other', 'urn:authrim:control:other', 'active', 1, 1)`
    );
    service = new LookupHmacKeyStateService(d1Over(database), () => 100);
  });

  afterEach(() => database.close());

  it('initializes and idempotently returns the same secret-free stable state', async () => {
    const request = {
      current: {
        generation: 1,
        keyId: 'lookup-key-1',
        slot: 'A' as const,
        fingerprint: FINGERPRINT,
      },
    };
    await expect(service.initialize('test', request)).resolves.toEqual({
      stateRevision: 1,
      rotationState: 'stable',
      writeMode: 'current_only',
      current: request.current,
      previous: null,
      operationId: null,
      updatedAt: 100,
    });
    await expect(service.initialize('test', request)).resolves.toMatchObject({
      stateRevision: 1,
      current: request.current,
    });
    expect(
      database
        .prepare(
          `SELECT COUNT(*) AS count FROM control_key_states WHERE record_kind = 'lookup_hmac_state'`
        )
        .get()
    ).toEqual({ count: 1 });
  });

  it('rejects conflicting reinitialization without changing the active key', async () => {
    await service.initialize('test', {
      current: { generation: 1, keyId: 'lookup-key-1', slot: 'A', fingerprint: FINGERPRINT },
    });
    await expect(
      service.initialize('test', {
        current: {
          generation: 2,
          keyId: 'lookup-key-2',
          slot: 'B',
          fingerprint: 'b'.repeat(64),
        },
      })
    ).rejects.toThrow('lookup_hmac_key_state_initialization_conflict');
    await expect(service.get('test')).resolves.toMatchObject({
      current: { generation: 1, keyId: 'lookup-key-1', slot: 'A' },
    });
  });

  it('rejects malformed metadata and unknown fields before a database write', async () => {
    await expect(
      service.initialize('test', {
        current: {
          generation: 1,
          keyId: 'lookup-key-1',
          slot: 'A',
          fingerprint: 'secret-material',
          secret: 'must-not-enter-control',
        } as never,
      })
    ).rejects.toThrow('invalid_lookup_hmac_key_metadata');
    expect(
      database
        .prepare(
          `SELECT COUNT(*) AS count FROM control_key_states WHERE record_kind = 'lookup_hmac_state'`
        )
        .get()
    ).toEqual({ count: 0 });
  });

  it('scopes initialization to an existing environment', async () => {
    await expect(
      service.initialize('missing', {
        current: { generation: 1, keyId: 'lookup-key-1', slot: 'A', fingerprint: FINGERPRINT },
      })
    ).rejects.toThrow('control_environment_not_found');
    await service.initialize('other', {
      current: { generation: 1, keyId: 'lookup-key-1', slot: 'A', fingerprint: FINGERPRINT },
    });
    await expect(service.get('test')).resolves.toBeNull();
  });
});

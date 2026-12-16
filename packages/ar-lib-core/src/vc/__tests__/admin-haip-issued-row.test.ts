/**
 * Phase 1C, C0: the `issued_credentials` row of an administrator HAIP issuance and the status list
 * entry after it, against the real tables. Written before any 1C change: the identity path adds
 * a transaction beside this one and must not alter what this one writes (golden
 * `admin-haip-issued-row.json`, byte-identical afterwards).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { IssuedCredentialRepository } from '../../repositories/vc/issued-credential';
import { reserveCredentialStatusSlot } from '../credential-status-reservation';
import {
  bitOrderForFormat,
  decodeStatusListBytes,
  readStatusEntry,
  type StatusListFormat,
} from '../status-list-codec';
import { createStatusTestDb } from './status-test-db';

const TENANT = 'tenant-1';
const NOW = 1_800_000_000_000;

describe('administrator HAIP issuance record (1C C0 golden)', () => {
  it('writes the pending row, then activates it, exactly as the golden says', async () => {
    const db = createStatusTestDb();
    const slot = await reserveCredentialStatusSlot(db.adapter, {
      tenantId: TENANT,
      userId: 'admin-1',
      credentialType: 'https://authrim.com/credentials/admin/v1',
      format: 'dc+sd-jwt',
      holderBinding: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' },
      expiresAt: 1_900_000_000,
      issuance: {
        credentialConfigurationId: 'AuthrimAdminCredential',
        issuanceMode: 'admin_haip',
      },
      now: NOW,
    });
    const row = (): Record<string, unknown> =>
      db.sqlite
        .prepare('SELECT * FROM issued_credentials WHERE public_id = ?')
        .get(slot.credentialId) as Record<string, unknown>;
    const pending = row();
    await new IssuedCredentialRepository(db.adapter).updateStatusIfCurrent(
      TENANT,
      slot.credentialId,
      'pending',
      'active'
    );
    const active = row();

    const list = db.sqlite
      .prepare('SELECT * FROM status_lists WHERE public_id = ?')
      .get(slot.listId) as {
      encoded_list: string;
      format: StatusListFormat;
      bits: number;
      haip_signing_required: number;
      used_count: number;
      state: string;
    };
    const entry = readStatusEntry(
      await decodeStatusListBytes(list.encoded_list, list.format),
      slot.index,
      list.bits,
      bitOrderForFormat(list.format)
    );
    const view = (value: Record<string, unknown>) => ({
      ...value,
      internal_id: '<uuid>',
      public_id: '<uuid>',
      status_list_id: '<list public id>',
      status_list_internal_id: '<list internal id>',
      status_list_index: '<index>',
      updated_at: '<time>',
    });
    const observed = {
      listsOfCredential: {
        haip_signing_required: list.haip_signing_required,
        used_count: list.used_count,
        state: list.state,
        format: list.format,
        bits: list.bits,
        entryAfterIssuance: entry,
      },
      pending: view(pending),
      active: view(active),
    };
    expect(status(pending)).toBe('pending');
    expect(JSON.parse(JSON.stringify(observed))).toEqual(
      JSON.parse(
        readFileSync(new URL('./__golden__/admin-haip-issued-row.json', import.meta.url), 'utf8')
      )
    );
  });
});

function status(row: Record<string, unknown>): unknown {
  return row.status;
}

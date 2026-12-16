import { describe, expect, it } from 'vitest';
import { isActiveWalletConflict } from '../credential-issuance-activation';

describe('isActiveWalletConflict', () => {
  it('recognises the PostgreSQL violation by SQLSTATE and constraint, whatever the message language', () => {
    expect(
      isActiveWalletConflict({
        code: '23505',
        constraint: 'idx_issued_credentials_end_user_active_wallet',
        message: '重複したキー値は一意性制約に違反しています',
      })
    ).toBe(true);
  });

  it('does not treat a collision on another constraint (the audit row id) as a wallet conflict', () => {
    expect(
      isActiveWalletConflict({
        code: '23505',
        constraint: 'audit_log_pkey',
        message: 'duplicate key value violates unique constraint "audit_log_pkey"',
      })
    ).toBe(false);
  });

  it('recognises the D1 and the English PostgreSQL messages', () => {
    expect(
      isActiveWalletConflict(
        new Error(
          'UNIQUE constraint failed: issued_credentials.tenant_id, issued_credentials.user_id'
        )
      )
    ).toBe(true);
    expect(isActiveWalletConflict(new Error('UNIQUE constraint failed: audit_log.id'))).toBe(false);
    expect(isActiveWalletConflict(new Error('CHECK constraint failed'))).toBe(false);
  });
});

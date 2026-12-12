-- Step 2-B.1: Rename identity_accounts.legacy_user_id (and support_ops_account_result_receipts.legacy_user_id) to user_id.
-- SQLite 3.25+ automatically updates dependent views, triggers, and indexes on identity_accounts.

ALTER TABLE identity_accounts RENAME COLUMN legacy_user_id TO user_id;
ALTER TABLE support_ops_account_result_receipts RENAME COLUMN legacy_user_id TO user_id;

DROP INDEX IF EXISTS idx_identity_accounts_legacy_user;
CREATE INDEX idx_identity_accounts_user ON identity_accounts(tenant_id, user_id);

DROP INDEX IF EXISTS idx_identity_accounts_primary_subject;
CREATE INDEX idx_identity_accounts_primary_subject ON identity_accounts(tenant_id, primary_subject_id, account_type);

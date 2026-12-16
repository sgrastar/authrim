-- Core migration 012: index for end-user credentials by wallet (phase 1C).
--
-- The end-user credential review reads a wallet's credentials (findEndUserCredentialsForReview with
-- walletClientId) and the replacement of an earlier credential looks one wallet's rows up; neither
-- is covered by the indexes of migration 010. Partial: only end-user HAIP rows are in it. Additive
-- and idempotent; no row is rewritten.
CREATE INDEX IF NOT EXISTS idx_issued_credentials_end_user_wallet
  ON issued_credentials(tenant_id, wallet_client_id, created_at)
  WHERE issuance_mode = 'end_user_haip';

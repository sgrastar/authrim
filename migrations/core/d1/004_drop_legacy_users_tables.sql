-- =============================================================================
-- v0.6.0 Step 2-A: Remove Legacy users / users_core Foreign Keys and Drop Legacy User Tables
-- =============================================================================

-- 1. Rebuild device_secrets without legacy REFERENCES users(id)
CREATE TABLE device_secrets_new (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  user_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  secret_hash TEXT NOT NULL,
  device_name TEXT,
  device_platform TEXT,
  installation_id TEXT,
  client_id TEXT,
  trust_group_id TEXT,
  source_installation_id TEXT,
  source_client_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_used_at INTEGER,
  use_count INTEGER NOT NULL DEFAULT 0,
  revoked_at INTEGER,
  revoke_reason TEXT,
  is_active INTEGER NOT NULL DEFAULT 1
);
INSERT INTO device_secrets_new SELECT * FROM device_secrets;
DROP TABLE device_secrets;
ALTER TABLE device_secrets_new RENAME TO device_secrets;

CREATE INDEX idx_device_secrets_active_expires ON device_secrets(is_active, expires_at);
CREATE INDEX idx_device_secrets_client ON device_secrets(tenant_id, client_id);
CREATE INDEX idx_device_secrets_installation ON device_secrets(tenant_id, installation_id);
CREATE INDEX idx_device_secrets_secret_hash ON device_secrets(secret_hash);
CREATE INDEX idx_device_secrets_session_id ON device_secrets(session_id);
CREATE INDEX idx_device_secrets_tenant_user ON device_secrets(tenant_id, user_id);
CREATE INDEX idx_device_secrets_trust_group ON device_secrets(tenant_id, trust_group_id);

-- 2. Rebuild ciba_requests without legacy REFERENCES users_core(id)
CREATE TABLE ciba_requests_new (
  auth_req_id TEXT PRIMARY KEY NOT NULL,
  client_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  login_hint TEXT,
  login_hint_token TEXT,
  id_token_hint TEXT,
  binding_message TEXT,
  user_code TEXT,
  acr_values TEXT,
  requested_expiry INTEGER,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'expired')),
  delivery_mode TEXT NOT NULL CHECK (delivery_mode IN ('poll', 'ping', 'push')),
  client_notification_token TEXT,
  client_notification_endpoint TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_poll_at INTEGER,
  poll_count INTEGER DEFAULT 0,
  interval INTEGER NOT NULL DEFAULT 5,
  user_id TEXT,
  sub TEXT,
  nonce TEXT,
  token_issued INTEGER DEFAULT 0,
  token_issued_at INTEGER,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  FOREIGN KEY (tenant_id, client_id) REFERENCES oauth_clients(tenant_id, client_id) ON DELETE CASCADE
);
INSERT INTO ciba_requests_new SELECT * FROM ciba_requests;
DROP TABLE ciba_requests;
ALTER TABLE ciba_requests_new RENAME TO ciba_requests;

CREATE INDEX idx_ciba_client ON ciba_requests(tenant_id, client_id);
CREATE INDEX idx_ciba_status ON ciba_requests(tenant_id, status);
CREATE INDEX idx_ciba_user ON ciba_requests(tenant_id, user_id);

-- 3. Rebuild data_export_requests without legacy REFERENCES users_core(id)
CREATE TABLE data_export_requests_new (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  format TEXT NOT NULL DEFAULT 'json',
  include_sections TEXT NOT NULL,
  requested_at INTEGER NOT NULL,
  started_at INTEGER,
  completed_at INTEGER,
  expires_at INTEGER,
  file_path TEXT,
  object_catalog_id TEXT,
  file_size INTEGER,
  error_message TEXT
);
INSERT INTO data_export_requests_new SELECT * FROM data_export_requests;
DROP TABLE data_export_requests;
ALTER TABLE data_export_requests_new RENAME TO data_export_requests;

CREATE INDEX idx_data_export_expires ON data_export_requests(expires_at);
CREATE INDEX idx_data_export_object_catalog ON data_export_requests(object_catalog_id);
CREATE INDEX idx_data_export_status ON data_export_requests(status, requested_at);
CREATE INDEX idx_data_export_user ON data_export_requests(user_id, status);

-- 4. Rebuild password_reset_tokens without legacy REFERENCES users_core(id)
CREATE TABLE password_reset_tokens_new (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  token_hash TEXT UNIQUE NOT NULL,
  expires_at INTEGER NOT NULL,
  used INTEGER DEFAULT 0,
  created_at INTEGER NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default'
);
INSERT INTO password_reset_tokens_new SELECT * FROM password_reset_tokens;
DROP TABLE password_reset_tokens;
ALTER TABLE password_reset_tokens_new RENAME TO password_reset_tokens;

CREATE INDEX idx_password_reset_user ON password_reset_tokens(tenant_id, user_id);

-- 5. Rebuild sessions without legacy REFERENCES users_core(id)
CREATE TABLE sessions_new (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  external_provider_id TEXT,
  external_provider_sub TEXT,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  external_provider_sid TEXT
);
INSERT INTO sessions_new SELECT * FROM sessions;
DROP TABLE sessions;
ALTER TABLE sessions_new RENAME TO sessions;

CREATE INDEX idx_sessions_expires ON sessions(expires_at);
CREATE INDEX idx_sessions_external_provider_sid
  ON sessions(tenant_id, external_provider_id, external_provider_sid)
  WHERE external_provider_sid IS NOT NULL;
CREATE INDEX idx_sessions_tenant ON sessions(tenant_id);
CREATE INDEX idx_sessions_user ON sessions(tenant_id, user_id);

-- 6. Rebuild user_token_families without legacy REFERENCES users_core(id)
CREATE TABLE user_token_families_new (
  jti TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  user_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  is_revoked INTEGER DEFAULT 0
);
INSERT INTO user_token_families_new SELECT * FROM user_token_families;
DROP TABLE user_token_families;
ALTER TABLE user_token_families_new RENAME TO user_token_families;

CREATE INDEX idx_token_families_client ON user_token_families(tenant_id, client_id);
CREATE INDEX idx_token_families_user ON user_token_families(tenant_id, user_id);

-- 7. Drop legacy user tables
DROP TABLE IF EXISTS users;
DROP TABLE IF EXISTS users_core;

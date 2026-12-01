-- Explicit RP opt-in to WebAuthn Related Origin Requests. NULL/[] means disabled.
ALTER TABLE oauth_clients ADD COLUMN webauthn_related_origins TEXT;

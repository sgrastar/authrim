-- Labels of a SAML SP's release items as the consent screen showed them (JSON object, item
-- key -> label), so the account page names what was approved; NULL on records made before.
ALTER TABLE saml_sp_release_consents ADD COLUMN labels_json TEXT;

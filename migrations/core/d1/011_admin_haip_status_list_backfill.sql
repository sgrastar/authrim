-- Core migration 011: mark again every status list that holds an administrator credential.
--
-- Migration 010 marked the lists holding administrator credentials at that moment. Until the
-- administrator HAIP path recorded its issuance (the release after 010), a new list could receive
-- an administrator credential without the mark. This repeats the 010 backfill once; only unmarked
-- rows are written. The mark is never cleared. Migrations run before the Workers are replaced:
-- after the release, run this UPDATE again (idempotent) to cover credentials issued in between.
UPDATE status_lists SET haip_signing_required = 1
 WHERE haip_signing_required = 0
   AND internal_id IN (
   SELECT status_list_internal_id FROM issued_credentials
    WHERE credential_type = 'https://authrim.com/credentials/admin/v1'
      AND status_list_internal_id IS NOT NULL);

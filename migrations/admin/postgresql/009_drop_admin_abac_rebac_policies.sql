-- =============================================================================
-- Drop the Admin ABAC / ReBAC / Policy Tables
-- =============================================================================
-- Authorization of administrators is role-based (RBAC) only. Administrator policies,
-- attributes and relationships could be stored, but no access decision ever read them,
-- so the tables (seed rows included) are removed. No other table references them.
-- End-user authorization (Core) and the agent policies are separate and unchanged.
-- =============================================================================

DROP TABLE IF EXISTS admin_user_attributes;
DROP TABLE IF EXISTS admin_relationships;
DROP TABLE IF EXISTS admin_policies;

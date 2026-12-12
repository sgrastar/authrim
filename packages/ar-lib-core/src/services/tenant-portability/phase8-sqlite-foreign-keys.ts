/** Physical foreign keys for Phase 8 datasets, pinned from the reviewed migration schemas. */
export const PHASE8_SQLITE_FOREIGN_KEY_RULES = [
  {
    from: 'admin.admin_agent_grants',
    columns: ['delegator_id'],
    to: 'admin.admin_users',
  },
  {
    from: 'admin.admin_agent_grants',
    columns: ['grantor_id'],
    to: 'admin.admin_users',
  },
  {
    from: 'admin.admin_event_outbox.admin',
    columns: ['grant_id'],
    to: 'admin.admin_agent_grants',
  },
  {
    from: 'admin.admin_group_members',
    columns: ['admin_group_id'],
    to: 'admin.admin_groups',
  },
  {
    from: 'admin.admin_group_members',
    columns: ['admin_user_id'],
    to: 'admin.admin_users',
  },
  {
    from: 'admin.admin_group_role_grants',
    columns: ['admin_group_id'],
    to: 'admin.admin_groups',
  },
  {
    from: 'admin.admin_group_role_grants',
    columns: ['admin_role_id'],
    to: 'admin.admin_roles',
  },
  {
    from: 'admin.admin_role_assignments',
    columns: ['admin_role_id'],
    to: 'admin.admin_roles',
  },
  {
    from: 'admin.admin_role_assignments',
    columns: ['admin_user_id'],
    to: 'admin.admin_users',
  },
  {
    from: 'admin.admin_user_attributes.assignments',
    columns: ['admin_attribute_id'],
    to: 'admin.admin_user_attributes.definitions',
  },
  {
    from: 'admin.admin_user_attributes.assignments',
    columns: ['admin_user_id'],
    to: 'admin.admin_users',
  },
  {
    from: 'admin.agent_baseline_assignments.admin',
    columns: ['grant_id'],
    to: 'admin.admin_agent_grants',
  },
  {
    from: 'admin.agent_baseline_assignments.admin',
    columns: ['user_id'],
    to: 'admin.admin_users',
  },
  {
    from: 'admin.agent_bulk_tenant_executions',
    columns: ['bulk_plan_id', 'bulk_plan_version'],
    to: 'admin.agent_execution_plans',
  },
  {
    from: 'admin.agent_execution_plans',
    columns: ['grant_id'],
    to: 'admin.admin_agent_grants',
  },
  {
    from: 'admin.approval_requests',
    columns: ['detail_object_catalog_id'],
    to: 'admin.object_catalog',
  },
  {
    from: 'core.access_review_items',
    columns: ['review_id'],
    to: 'core.access_reviews',
  },
  {
    from: 'core.contact_points',
    columns: ['account_id'],
    to: 'core.identity_accounts',
  },
  {
    from: 'core.contact_points',
    columns: ['subject_id'],
    to: 'core.identity_subjects',
  },
  {
    from: 'core.identity_accounts',
    columns: ['primary_subject_id'],
    to: 'core.identity_subjects',
  },
  {
    from: 'core.identity_bindings',
    columns: ['account_id'],
    to: 'core.identity_accounts',
  },
  {
    from: 'core.identity_bindings',
    columns: ['subject_id'],
    to: 'core.identity_subjects',
  },
  {
    from: 'core.issued_credentials',
    columns: ['status_list_internal_id'],
    to: 'core.status_lists',
  },
  {
    from: 'core.plugin_account_metadata',
    columns: ['account_id'],
    to: 'core.identity_accounts',
  },
  {
    from: 'core.subject_account_links',
    columns: ['account_id'],
    to: 'core.identity_accounts',
  },
  {
    from: 'core.subject_account_links',
    columns: ['subject_id'],
    to: 'core.identity_subjects',
  },
  {
    from: 'core.support_operation_actions.admin',
    columns: ['cohort_id'],
    to: 'core.support_operation_cohorts',
  },
  {
    from: 'core.tenant_invitation_redemptions',
    columns: ['tenant_id'],
    to: 'core.tenants',
  },
  {
    from: 'core.tenant_invitations',
    columns: ['tenant_id'],
    to: 'core.tenants',
  },
  {
    from: 'core.webhook_deliveries',
    columns: ['webhook_id'],
    to: 'core.webhook_configs',
  },
  {
    from: 'pii.linked_identities',
    columns: ['tenant_id', 'account_id'],
    to: 'pii.account_pii_records',
  },
  {
    from: 'pii.screen_responses',
    columns: ['tenant_id', 'account_id'],
    to: 'pii.account_pii_records',
  },
  {
    from: 'pii.subject_identifiers',
    columns: ['tenant_id', 'account_id'],
    to: 'pii.account_pii_records',
  },
] as const;

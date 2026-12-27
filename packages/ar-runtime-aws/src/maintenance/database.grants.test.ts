import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  ADMIN_RUNTIME_PERMISSION_MANIFEST,
  CORE_RUNTIME_PERMISSION_MANIFEST,
  LOOKUP_RUNTIME_PERMISSION_MANIFEST,
  adminDirectoryWriterPrivileges,
  runtimeRolePrivileges,
} from '../../../ar-lib-core/src/db/runtime-role-permissions';
import {
  ADMIN_DATABASE_PROFILES,
  ADMIN_SETTINGS_READER_TABLES,
  adminCoreWriterGrantStatements,
  adminLookupWriterGrantStatements,
  adminPiiWriterGrantStatements,
  adminReaderGrantStatements,
  adminRuntimeGrantStatements,
  adminSettingsReaderGrantStatements,
  adminWriterLevelOf,
  tenantCoreEndUserGrantStatements,
} from './database';

/**
 * SHA-256 of the JSON of each grant set as the code produced it before the `users` profile existed
 * (develop at the Admin `clients` profile). The `users` level must not change any of them: every
 * earlier profile keeps byte-identical grants and privilege lists. The Admin sets of `directory`
 * and `clients` were taken again since: they also write the fence of the judged writes.
 * Every Admin set was taken again when the Admin ABAC / ReBAC / policy tables were dropped: only
 * those three table names left the lists.
 */
const BEFORE_USERS: Record<string, string> = {
  'admin.read_only': 'd8c12e8ca2dd741d28f9e5967dc7d6744ad667cf528fbcd6554142a39dee70e6',
  'core_writer.read_only': 'c16fda43482fdb9a96b676e3b135bed0127a67c01f2f53e3a77a3eb35b60bb44',
  'lookup_writer.read_only': 'd3cf4878bcaae0d24895edb6018332a87d24748a10a9d54dc5cc9a26053068a3',
  'admin_privileges.read_only': '41fdd87650f7d0ca3c675298c722872d5d3d2b686afe51ff1c04dee2d29e0da7',
  'admin.read_write': '5c06d61e94733927b1f683c70d7ae6c49cee02ebce00bb6daa298ef9d57e2009',
  'core_writer.read_write': 'c16fda43482fdb9a96b676e3b135bed0127a67c01f2f53e3a77a3eb35b60bb44',
  'lookup_writer.read_write': 'd3cf4878bcaae0d24895edb6018332a87d24748a10a9d54dc5cc9a26053068a3',
  'admin.setup': 'b867f7ebfa80fc4c188267dc3bdee808a8f67a544829e888d97f83ee37aa107e',
  'core_writer.setup': 'c16fda43482fdb9a96b676e3b135bed0127a67c01f2f53e3a77a3eb35b60bb44',
  'lookup_writer.setup': 'd3cf4878bcaae0d24895edb6018332a87d24748a10a9d54dc5cc9a26053068a3',
  'admin_privileges.setup': '63106960f2c162c82f2b5dbf33cf7948eed7122fbd473cc74d505ee21693685b',
  'admin.settings': '17dea749ceb3ea939e10bf1354ecff959dd6da0c3f95d4fa22ef814fe1806f84',
  'core_writer.settings': 'c16fda43482fdb9a96b676e3b135bed0127a67c01f2f53e3a77a3eb35b60bb44',
  'lookup_writer.settings': 'd3cf4878bcaae0d24895edb6018332a87d24748a10a9d54dc5cc9a26053068a3',
  'admin_privileges.settings': 'cbf264ac753f2d3dde2335e23f84eb3c50b671941be8d389eec6fee02e0ca449',
  'admin.administration': '551ab60ccc08cf0a1ba36be44602fa2f303921fa243854401eef5fe410f2712a',
  'core_writer.administration': 'c16fda43482fdb9a96b676e3b135bed0127a67c01f2f53e3a77a3eb35b60bb44',
  'lookup_writer.administration':
    'd3cf4878bcaae0d24895edb6018332a87d24748a10a9d54dc5cc9a26053068a3',
  'admin_privileges.administration':
    '8bad877a6e3166023d42243d6a3292a8a37a77d7f084af8f25d0a564c63bd04d',
  'admin.directory': '0b37c1e0a64161c20d1ba9451d3565d0367fedbd239b7c376f07a7816f5eec24',
  'core_writer.directory': 'c2b9974eb4fb5e22e0c850c41f9ba23d516560212eb778be1953ecc69ac9f38f',
  'lookup_writer.directory': 'd3cf4878bcaae0d24895edb6018332a87d24748a10a9d54dc5cc9a26053068a3',
  'admin_privileges.directory': '4f5296fd607a7385f33b43cead1f1ad7e1af2d6b74012ac7c272a5b2c41fb1c6',
  'admin.clients': '0b37c1e0a64161c20d1ba9451d3565d0367fedbd239b7c376f07a7816f5eec24',
  'core_writer.clients': '36c2630ae916443824f8edc4fc325f39aa8a7091f16c2a8ac0e41ed3c99cbabb',
  'lookup_writer.clients': '8e2f39bdb3128ed6f0dcc99e8738692ca2cc45f405350443ffe08a8b6ed6703f',
  'admin_privileges.clients': '4f5296fd607a7385f33b43cead1f1ad7e1af2d6b74012ac7c272a5b2c41fb1c6',
  core_reader: '910fa7da67dcb49ecda4c6a67798948f0a388bfe8e30f4586ba205d609853bc5',
  pii_reader: '13398795c59ed2b3050eb3dca5edd4dd8b8296ca44cdae3e3cb798f1244356a0',
  'core_writer_privileges.directory':
    'dd66a1ed3a0f96f37839b6956e147ce1fe64e99b1847317c8ebced1546a851e1',
  'core_writer_privileges.clients':
    'd9df306ad5f0d27173f91a87874e8c53240dd36a5214adc8e677affd35e8cc59',
  'lookup_writer_privileges.clients':
    'f239f1cc8b639136124abadb87f4bb48e1f888a140b82586952446dc3df93c10',
};

const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

describe('grants of the profiles before users', () => {
  it('are byte-identical to what they were', () => {
    const now: Record<string, string> = {};
    for (const profile of ADMIN_DATABASE_PROFILES) {
      if (profile === 'users' || profile === 'tenants') continue;
      now[`admin.${profile}`] = sha(adminRuntimeGrantStatements('p_admin_runtime', profile));
      now[`core_writer.${profile}`] = sha(
        adminCoreWriterGrantStatements('p_core_admin_writer', profile)
      );
      now[`lookup_writer.${profile}`] = sha(
        adminLookupWriterGrantStatements('p_lookup_admin_writer', profile)
      );
      if (profile !== 'read_write')
        now[`admin_privileges.${profile}`] = sha(
          runtimeRolePrivileges(ADMIN_RUNTIME_PERMISSION_MANIFEST, profile)
        );
    }
    now.core_reader = sha(adminReaderGrantStatements('core', 'p_core_reader'));
    now.pii_reader = sha(adminReaderGrantStatements('pii', 'p_pii_reader'));
    now['core_writer_privileges.directory'] = sha(
      adminDirectoryWriterPrivileges(CORE_RUNTIME_PERMISSION_MANIFEST, 'directory')
    );
    now['core_writer_privileges.clients'] = sha(
      adminDirectoryWriterPrivileges(CORE_RUNTIME_PERMISSION_MANIFEST, 'clients')
    );
    now['lookup_writer_privileges.clients'] = sha(
      adminDirectoryWriterPrivileges(LOOKUP_RUNTIME_PERMISSION_MANIFEST, 'clients')
    );
    expect(now).toEqual(BEFORE_USERS);
  });
});

describe('the users profile of the maintenance grants', () => {
  it('places users and tenants as the final Admin database writer levels', () => {
    expect(ADMIN_DATABASE_PROFILES.slice(-2)).toEqual(['users', 'tenants']);
    expect(adminWriterLevelOf('tenants')).toBe('tenants');
    expect(adminWriterLevelOf('users')).toBe('users');
    expect(adminWriterLevelOf('clients')).toBe('clients');
    expect(adminWriterLevelOf('directory')).toBe('directory');
    for (const profile of [
      'read_only',
      'read_write',
      'setup',
      'settings',
      'administration',
    ] as const)
      expect(adminWriterLevelOf(profile)).toBeUndefined();
  });

  it('grants each writer more than at clients, and the PII writer only at users and tenants', () => {
    for (const statements of [adminCoreWriterGrantStatements, adminLookupWriterGrantStatements]) {
      const clients = statements('p_writer', 'clients');
      const users = statements('p_writer', 'users');
      expect(users.length).toBeGreaterThan(clients.length);
      expect(users.join('\n')).not.toMatch(/TRUNCATE|migration_metadata/u);
    }
    expect(adminRuntimeGrantStatements('p_admin_runtime', 'tenants').length).toBeGreaterThan(
      adminRuntimeGrantStatements('p_admin_runtime', 'users').length
    );
    expect(adminCoreWriterGrantStatements('p_writer', 'tenants').length).toBeGreaterThan(
      adminCoreWriterGrantStatements('p_writer', 'users').length
    );
    for (const profile of ADMIN_DATABASE_PROFILES) {
      const grants = adminPiiWriterGrantStatements('p_pii_admin_writer', profile);
      expect(grants.some((sql) => /^GRANT (?!USAGE)/u.test(sql))).toBe(
        profile === 'users' || profile === 'tenants'
      );
      expect(grants.join('\n')).not.toMatch(/TRUNCATE|migration_metadata/u);
    }
  });

  it('refuses an unknown profile and a bad role name', () => {
    expect(() => adminPiiWriterGrantStatements('p_pii_admin_writer', 'admin' as never)).toThrow(
      'aws_database_initialization_invalid'
    );
    expect(() => adminPiiWriterGrantStatements('P-writer', 'users')).toThrow(
      'aws_database_initialization_invalid'
    );
  });
});

describe('the tenant runtime readers of the maintenance grants', () => {
  const quoted = (tables: readonly string[]) => tables.map((name) => `"${name}"`).join(', ');
  const selectOnly = (role: string, tables: readonly string[]) => [
    `GRANT USAGE ON SCHEMA public TO "${role}"`,
    `REVOKE CREATE ON SCHEMA public FROM "${role}"`,
    `REVOKE ALL ON ALL TABLES IN SCHEMA public FROM "${role}"`,
    `REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM "${role}"`,
    `GRANT SELECT ON TABLE ${quoted(tables)} TO "${role}"`,
  ];

  /**
   * The writes of consuming a passkey enrolment link and of signing in (the login Flow, the OIDC
   * release consent, consent statements, the passkey counter and the last sign-in): the only ones
   * the role holds.
   */
  const ENROLMENT_WRITES = [
    'GRANT UPDATE ("updated_at", "metadata_json", "registration_pending_flow", "registration_pending_created_at", "registration_pending_expires_at") ON TABLE "identity_accounts" TO "p_core_end_user"',
    'GRANT UPDATE ("verification_state", "updated_at") ON TABLE "contact_points" TO "p_core_end_user"',
    'GRANT INSERT ("scope_id", "namespace", "state_key", "status", "epoch_or_version", "fencing_token", "correlation_id", "value_json", "created_at", "updated_at") ON TABLE "core_coordination_state" TO "p_core_end_user"',
    'GRANT UPDATE ("status", "epoch_or_version", "correlation_id", "updated_at", "fencing_token") ON TABLE "core_coordination_state" TO "p_core_end_user"',
    'GRANT INSERT ON TABLE "passkeys" TO "p_core_end_user"',
    'GRANT UPDATE ("counter", "last_used_at") ON TABLE "passkeys" TO "p_core_end_user"',
    'GRANT INSERT ON TABLE "core_event_outbox" TO "p_core_end_user"',
    'GRANT INSERT ON TABLE "core_audit_events" TO "p_core_end_user"',
    'GRANT UPDATE ("retention_until", "event_at", "updated_at") ON TABLE "core_audit_events" TO "p_core_end_user"',
    'GRANT INSERT ON TABLE "flow_interactions" TO "p_core_end_user"',
    'GRANT UPDATE ("state", "user_id", "current_node_id", "current_step_id", "current_step_index", "steps_json", "context_json", "contract_hash", "signature", "submit_claim_id", "submit_claim_expires_at", "completed_at", "updated_at") ON TABLE "flow_interactions" TO "p_core_end_user"',
    'GRANT INSERT ON TABLE "protocol_release_consents" TO "p_core_end_user"',
    'GRANT UPDATE ("id", "status", "scope", "selected_scopes", "granted_at", "expires_at", "privacy_policy_version", "tos_version", "consent_version", "consent_generation", "presented_json", "approved_json", "declined_json", "release_mode", "release_basis", "decided_at", "created_at", "updated_at") ON TABLE "protocol_release_consents" TO "p_core_end_user"',
    'GRANT INSERT ON TABLE "user_consent_records" TO "p_core_end_user"',
    'GRANT UPDATE ("account_id", "version_id", "version", "status", "revision", "withdrawal_generation", "granted_at", "withdrawn_at", "expires_at", "client_id", "ip_address_hash", "user_agent", "receipt_id", "retain_until", "consent_settings_snapshot_at", "record_retention_days_snapshot", "reconsent_interval_days_snapshot", "content_hash", "history_json", "updated_at") ON TABLE "user_consent_records" TO "p_core_end_user"',
    'GRANT INSERT ON TABLE "idempotency_records" TO "p_core_end_user"',
    'GRANT UPDATE ("status", "response_body", "updated_at") ON TABLE "idempotency_records" TO "p_core_end_user"',
    'GRANT UPDATE ("use_count", "updated_at") ON TABLE "tenant_invitations" TO "p_core_end_user"',
    'GRANT INSERT, DELETE ON TABLE "tenant_invitation_redemptions" TO "p_core_end_user"',
    'GRANT UPDATE ("status", "user_id", "expires_at", "updated_at") ON TABLE "tenant_invitation_redemptions" TO "p_core_end_user"',
    'GRANT INSERT ("id", "tenant_id", "subject_id", "role_id", "scope_type", "scope_target", "created_at", "updated_at") ON TABLE "role_assignments" TO "p_core_end_user"',
    'GRANT INSERT ("id", "tenant_id", "group_id", "subject_id", "assignment_source", "source_ref", "starts_at", "expires_at", "stale_after", "created_at", "updated_at") ON TABLE "group_memberships" TO "p_core_end_user"',
    'GRANT UPDATE ("lifecycle_state", "starts_at", "expires_at", "stale_after", "updated_at") ON TABLE "group_memberships" TO "p_core_end_user"',
  ];

  it('gives the Core end-user role SELECT on every Core manifest table, the enrolment and sign-in writes, no view, nothing else', () => {
    const grants = tenantCoreEndUserGrantStatements('p_core_end_user');
    expect(grants).toEqual([
      ...selectOnly('p_core_end_user', CORE_RUNTIME_PERMISSION_MANIFEST.tables),
      ...ENROLMENT_WRITES,
    ]);
    for (const table of [
      'core_coordination_state',
      'custom_claim_schemas',
      'flows',
      'flow_versions',
      'flow_assignments',
      'oauth_clients',
      'web_origin_registry',
    ])
      expect(CORE_RUNTIME_PERMISSION_MANIFEST.tables).toContain(table);
  });

  it('gives the settings reader SELECT on exactly the settings documents and coordination rows', () => {
    expect([...ADMIN_SETTINGS_READER_TABLES].sort()).toEqual([
      'admin_coordination_state',
      'settings_documents',
    ]);
    const grants = adminSettingsReaderGrantStatements('p_admin_settings_reader');
    expect(grants).toEqual(
      selectOnly('p_admin_settings_reader', ['admin_coordination_state', 'settings_documents'])
    );
    // Both tables are Admin manifest tables: the reader grants nothing the manifest does not list.
    for (const table of ADMIN_SETTINGS_READER_TABLES)
      expect(ADMIN_RUNTIME_PERMISSION_MANIFEST.tables).toContain(table);
  });

  it('never grants another write, DDL, a view or a migration table', () => {
    for (const sql of [
      ...tenantCoreEndUserGrantStatements('p_core_end_user').filter(
        (statement) => !ENROLMENT_WRITES.includes(statement)
      ),
      ...adminSettingsReaderGrantStatements('p_admin_settings_reader'),
    ]) {
      expect(sql).not.toMatch(
        /INSERT|UPDATE|DELETE|TRUNCATE|REFERENCES|TRIGGER|MAINTAIN|ALL PRIVILEGES|migration_metadata|admin_effective_role_assignments/u
      );
      if (sql.startsWith('GRANT'))
        expect(sql).toMatch(/^GRANT (USAGE ON SCHEMA|SELECT ON TABLE) /u);
    }
  });

  it('refuses a bad role name', () => {
    for (const build of [tenantCoreEndUserGrantStatements, adminSettingsReaderGrantStatements])
      expect(() => build('Bad Role')).toThrow('aws_database_initialization_invalid');
  });
});

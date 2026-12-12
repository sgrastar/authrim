import type { D1Database } from '@cloudflare/workers-types';
import type {
  AccountEventInstallation,
  ResolveAccountEventInstallationsInput,
} from '@authrim/ar-lib-core';
import { EXTERNAL_GATE_OPEN } from './external-gate';
import { findHookPolicy } from './schema-json';

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/u;
const CAPABILITY = 'hook.account.lifecycle' as const;
const MAX_INSTALLATIONS_PER_TENANT = 32;

interface InstallationRow {
  installation_id: string;
  backend_kind: string;
  release_version_digest: string | null;
  manifest_active: number | string;
  release_hook_policies_json: string | null;
  plugin_hook_policies_json: string | null;
  installation_hook_policies_json: string | null;
}

export class D1AccountEventInstallationResolver {
  constructor(private readonly db: D1Database) {}

  async resolve(input: ResolveAccountEventInstallationsInput): Promise<AccountEventInstallation[]> {
    if (!SAFE_ID.test(input.tenantId) || input.eventType !== 'account.created') {
      throw new Error('plugin_sync_account_event_input_invalid');
    }
    if (typeof this.db.withSession !== 'function') {
      throw new Error('plugin_sync_account_event_d1_session_required');
    }
    const result = await this.db
      .withSession('first-primary')
      .prepare(
        `SELECT installation.installation_id,
                installation.backend_kind,
                release.version_digest AS release_version_digest,
                CASE WHEN EXISTS (
                  SELECT 1 FROM plugin_releases manifest
                   WHERE manifest.plugin_id = installation.plugin_id
                     AND manifest.manifest_state = 'active'
                ) THEN 1 ELSE 0 END AS manifest_active,
                release.hook_policies_json AS release_hook_policies_json,
                plugin_policy.hook_policies_json AS plugin_hook_policies_json,
                installation.hook_policies_json AS installation_hook_policies_json
           FROM plugin_installations installation
           LEFT JOIN plugin_releases release
             ON release.plugin_id = installation.plugin_id
            AND release.version_digest = installation.pinned_version_digest
            AND release.state = 'published'
           LEFT JOIN plugin_installations plugin_policy
             ON plugin_policy.installation_id = 'plugin-policy:' || installation.plugin_id
            AND plugin_policy.record_kind = 'plugin_policy'
          WHERE installation.tenant_id = ?
            AND installation.record_kind = 'installation'
            AND installation.state = 'enabled'
            AND ${EXTERNAL_GATE_OPEN}
          ORDER BY installation.installation_id`
      )
      .bind(input.tenantId)
      .all<InstallationRow>();
    const matched = (result.results ?? []).filter((row) => {
      if (row.backend_kind === 'dynamic_worker') {
        return (
          row.release_version_digest !== null &&
          Number(row.manifest_active) === 1 &&
          findHookPolicy(
            row.release_hook_policies_json,
            CAPABILITY,
            'plugin_sync_account_event_installation_invalid'
          ) !== null
        );
      }
      if (row.backend_kind === 'in_process') {
        return (
          (findHookPolicy(
            row.plugin_hook_policies_json,
            CAPABILITY,
            'plugin_sync_account_event_installation_invalid'
          ) ??
            findHookPolicy(
              row.installation_hook_policies_json,
              CAPABILITY,
              'plugin_sync_account_event_installation_invalid'
            )) !== null
        );
      }
      return false;
    });
    if (matched.length > MAX_INSTALLATIONS_PER_TENANT) {
      throw new Error('plugin_sync_account_event_installation_limit');
    }
    return matched.map((row) => {
      if (!SAFE_ID.test(row.installation_id)) {
        throw new Error('plugin_sync_account_event_installation_invalid');
      }
      return { installationId: row.installation_id, capability: CAPABILITY };
    });
  }
}

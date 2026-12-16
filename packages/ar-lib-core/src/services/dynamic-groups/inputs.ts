import type { DatabaseAdapter, TransactionContext } from '../../db';
import {
  conditionalBumpForBoundarySettleStatement,
  settleGroupBoundaryStatement,
  settleGroupInputBoundary,
} from '../../db/group-input-mutations';
import { liveSubjectGuard } from '../account-lifecycle/live-subject-guard';
import { parseStoredCustomFieldsJson } from '../custom-claims/non-pii-storage';
import { BUILTIN_GROUP_FIELDS, type EvaluationInput, type Field, type GroupPlan } from './model';
import type { GroupInputReader, InputVersion } from './store';
import type { LogIcebergRuntimeEnv } from '../log-iceberg-runtime';
import { emitLogIcebergRow } from '../log-iceberg-emitter';
const primary = { consistencyClass: 'primary_required' as const };
interface SchemaRow {
  id: string;
  field_key: string;
  field_type: string;
  cardinality: string;
  is_pii: number;
  schema_version: number;
  show_on_registration?: number | boolean | string | null;
  registration_required?: number | boolean | string | null;
}
const flag = (value: unknown) => value === true || Number(value) === 1;
/**
 * What a saved plan's field must still be for the plan to evaluate: everything but the
 * self-writable mark, which is read fresh where it matters (at save and at publication) instead,
 * so plans saved before the mark existed keep evaluating.
 */
function fieldContract(field: Field | undefined): string {
  if (!field) return '';
  const { selfWritable: _selfWritable, ...contract } = field;
  return JSON.stringify(contract);
}
/** The input parts of a screen that may save an answer to the profile (screens.ts). */
const PROFILE_INPUT_BLOCK_TYPES = new Set(['identity_field', 'select', 'radio', 'checkbox']);
const SCREEN_KEYS_TTL_MS = 30_000;
const SCREEN_KEYS_MAX_TENANTS = 500;
/** The attribute keys the screens may save, per tenant, cached briefly per isolate. */
const screenKeysCache = new Map<string, { keys: Set<string>; at: number }>();

/** As the Login UI's answer path normalises a part's field (runtimeAttributeKey). */
export function answerKey(field: string): string {
  const normalized = field.trim().toLowerCase();
  return normalized.startsWith('field.canonical.')
    ? normalized.slice('field.canonical.'.length)
    : normalized;
}

/**
 * The attribute keys (normalised) that a screen a login flow may show saves its answers into: an
 * input part kept on the profile (`store_to_profile` not false) of any active screen of the
 * tenant, or of the built-in screens a tenant falls back to. Hidden parts count too (a screen's
 * display rules change without a catalog save), so this is a superset of what flows can write.
 */
async function screenWritableKeys(
  db: Pick<TransactionContext, 'query'>,
  tenantId: string,
  cached: boolean
): Promise<Set<string>> {
  const entry = cached ? screenKeysCache.get(tenantId) : undefined;
  if (entry && Date.now() - entry.at < SCREEN_KEYS_TTL_MS) return entry.keys;
  // fields_json is TEXT on D1 and jsonb on PostgreSQL (read back already parsed).
  const rows = await db.query<{ fields_json: string | unknown[] | null }>(
    `SELECT fields_json FROM screens
      WHERE is_active = 1 AND (tenant_id = ? OR (tenant_id = 'default' AND is_system = 1))`,
    [tenantId],
    primary
  );
  const keys = new Set<string>();
  for (const row of rows) {
    let fields: unknown;
    try {
      fields =
        typeof row.fields_json === 'string' ? JSON.parse(row.fields_json) : (row.fields_json ?? []);
    } catch {
      continue;
    }
    for (const key of screenSavedAttributeKeys(fields)) keys.add(key);
  }
  screenKeysCache.delete(tenantId);
  if (screenKeysCache.size >= SCREEN_KEYS_MAX_TENANTS) {
    const oldest = screenKeysCache.keys().next().value;
    if (oldest !== undefined) screenKeysCache.delete(oldest);
  }
  screenKeysCache.set(tenantId, { keys, at: Date.now() });
  return keys;
}

/**
 * The attribute keys (normalised, answerKey) a screen's parts save answers into: its input parts
 * kept on the profile (`store_to_profile` not false), hidden ones included.
 */
export function screenSavedAttributeKeys(fields: unknown): Set<string> {
  const keys = new Set<string>();
  for (const part of Array.isArray(fields) ? (fields as Array<Record<string, unknown>>) : []) {
    if (!part || typeof part !== 'object' || typeof part.field !== 'string') continue;
    const blockType = typeof part.block_type === 'string' ? part.block_type : 'identity_field';
    if (!PROFILE_INPUT_BLOCK_TYPES.has(blockType) || part.store_to_profile === false) continue;
    keys.add(answerKey(part.field));
  }
  return keys;
}

/** Tests: forget the cached screen attribute keys. */
export function clearScreenWritableKeysCache(): void {
  screenKeysCache.clear();
}

/**
 * The fields a rule may read. A custom field the person can write themselves is marked
 * `selfWritable`: one shown on, or required by, the registration form (which saves it through the
 * validated registration path), or one a login flow's screen saves an answer into (an input part
 * kept on the profile; screenWritableKeys). Such a field must not decide membership of a group
 * that carries roles (see role-guard.ts): the save refuses it and publication leaves such groups
 * out, both reading the mark from the current fields. Values written by SCIM stay trusted:
 * provisioning is an administrator's integration, not the person's own input.
 */
export async function loadGroupFields(
  db: Pick<TransactionContext, 'query'>,
  tenantId: string,
  options: {
    /**
     * Use the screens read up to 30 s ago (publication and evaluation, which run often). The
     * save-time checks leave it off: they read the screens from the primary at every save.
     */
    cachedScreens?: boolean;
  } = {}
): Promise<Record<string, Field>> {
  const schemas = await db.query<SchemaRow>(
    `SELECT id, field_key, field_type, cardinality, is_pii, schema_version, show_on_registration, registration_required FROM custom_claim_schemas WHERE tenant_id = ? AND is_active = 1 AND operation_status = 'active' ORDER BY field_key LIMIT 1000`,
    [tenantId],
    primary
  );
  // Built-ins the person edits themselves: `country` (read from address_country, else from the
  // address the person edits in their profile, address_json.country). email, email_domain,
  // email_verified and registration_state are not self-editable.
  const fields: Record<string, Field> = {
    ...BUILTIN_GROUP_FIELDS,
    country: { ...BUILTIN_GROUP_FIELDS.country, selfWritable: true },
  };
  const fromScreens = schemas.length
    ? await screenWritableKeys(db, tenantId, options.cachedScreens === true)
    : new Set<string>();
  for (const row of schemas) {
    if (!['string', 'number', 'boolean', 'enum', 'date'].includes(row.field_type)) continue;
    fields[`custom.${row.field_key}`] = {
      type: `${['enum', 'date'].includes(row.field_type) ? 'string' : row.field_type}${row.cardinality === 'multi' ? '[]' : ''}` as Field['type'],
      schemaId: row.id,
      schemaVersion: Number(row.schema_version),
      pii: !!row.is_pii,
      ...(flag(row.show_on_registration) ||
      flag(row.registration_required) ||
      fromScreens.has(answerKey(row.field_key))
        ? { selfWritable: true }
        : {}),
    };
  }
  return fields;
}
/** Strict storage decoding; unlike presentation casters, malformed booleans are not false. */
function decode(raw: unknown, field: Field): unknown {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw !== 'string') return undefined;
  if (field.type.endsWith('[]')) {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return undefined;
    }
  }
  if (field.type === 'boolean')
    return raw === 'true' || raw === '1'
      ? true
      : raw === 'false' || raw === '0'
        ? false
        : undefined;
  if (field.type === 'number')
    return raw.trim() &&
      /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(raw) &&
      Number.isFinite(Number(raw))
      ? Number(raw)
      : undefined;
  return raw;
}
function json(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

/** Account routing must already be resolved; never falls back from a missing shard to a shared DB. */
export class SavedGroupInputReader implements GroupInputReader {
  constructor(
    readonly metadata: DatabaseAdapter,
    readonly core: DatabaseAdapter,
    readonly pii: DatabaseAdapter,
    readonly tenantId: string,
    readonly userId: string,
    readonly route?: { stamp: string; verify: () => Promise<void> },
    readonly logEnv?: LogIcebergRuntimeEnv
  ) {}
  async unsettledWrites(): Promise<
    Array<{ id: string; operation: string; status: string; created_at: number }>
  > {
    return this.core.query<{ id: string; operation: string; status: string; created_at: number }>(
      "SELECT cursor_id AS id, binding_ref AS operation, status, updated_at AS created_at FROM dynamic_group_evaluations WHERE tenant_id = ? AND eval_kind = 'user_evaluation' AND user_id = ? AND eval_key LIKE 'boundary:%' ORDER BY updated_at LIMIT 50",
      [this.tenantId, this.userId],
      primary
    );
  }
  /** Explicit operator acceptance of repaired, saved attributes. Never clears an in-flight writer. */
  async acceptFailedWrites(ids: string[], actorId: string): Promise<void> {
    if (!ids.length || ids.length > 50 || new Set(ids).size !== ids.length)
      throw new Error('group_recovery_invalid');
    const rows = await this.unsettledWrites();
    if (ids.some((id) => !rows.some((row) => row.id === id && row.status === 'failed')))
      throw new Error('group_recovery_conflict');
    if (!this.logEnv) throw new Error('group_audit_publication_context_required');
    const at = Date.now();
    await emitLogIcebergRow(this.logEnv, {
      tenantId: this.tenantId,
      sourceDataset: 'core.core_audit_events',
      logType: 'audit',
      eventAt: at,
      expiresAt: null,
      overview: { action: 'input_recovery', subject_id: this.userId },
      row: {
        id: crypto.randomUUID(),
        tenant_id: this.tenantId,
        event_category: 'dynamic_group',
        event_type: 'input_recovery',
        actor_id: actorId,
        subject_id: this.userId,
        payload_json: JSON.stringify({
          user_id: this.userId,
          rule_version: 0,
          generation: 0,
          actorId,
          acceptedBoundaryIds: ids,
        }),
        event_at: at,
        created_at: at,
      },
    });
    if (this.core.groupInputMutations) {
      for (const id of ids)
        await settleGroupInputBoundary(
          this.core,
          { id, tenantId: this.tenantId, userId: this.userId },
          'accepted'
        );
      return;
    }
    if (this.core.getType() === 'aurora-dsql')
      throw new Error('group_boundary_capability_required');
    // S0 first (K3): the revision re-inserts are gated on a live subject.
    await this.core.batch([
      liveSubjectGuard(this.tenantId, this.userId).lockStatement,
      ...ids.flatMap((id) => {
        const scope = { id, tenantId: this.tenantId, userId: this.userId };
        return [
          conditionalBumpForBoundarySettleStatement(scope, 'accepted', at),
          settleGroupBoundaryStatement(scope, 'accepted'),
        ];
      }),
    ]);
  }
  async version(): Promise<InputVersion> {
    await this.route?.verify();
    const open = await this.core.queryOne(
      "SELECT cursor_id AS id FROM dynamic_group_evaluations WHERE tenant_id = ? AND eval_kind = 'user_evaluation' AND user_id = ? AND eval_key LIKE 'boundary:%' LIMIT 1",
      [this.tenantId, this.userId],
      primary
    );
    if (open) throw new Error('group_input_write_unsettled');
    const coreRevision = async (db: DatabaseAdapter) =>
      Number(
        (
          await db.queryOne<{ revision: number }>(
            "SELECT input_revision AS revision FROM dynamic_group_evaluations WHERE tenant_id = ? AND eval_kind = 'user_evaluation' AND eval_key = ?",
            [this.tenantId, this.userId],
            primary
          )
        )?.revision ?? 0
      );
    const piiRevision = async () =>
      Number(
        (
          await this.pii.queryOne<{ revision: number }>(
            'SELECT version AS revision FROM account_pii_records WHERE tenant_id = ? AND user_id = ?',
            [this.tenantId, this.userId],
            primary
          )
        )?.revision ?? 0
      );
    const [core, pii, metadata, epoch] = await Promise.all([
      coreRevision(this.core),
      piiRevision(),
      coreRevision(this.metadata),
      this.metadata.queryOne<{ revision: number | null }>(
        "SELECT epoch_or_version AS revision FROM core_coordination_state WHERE scope_id = ? AND namespace = 'dynamic_group_epoch' AND state_key = 'singleton'",
        [this.tenantId],
        primary
      ),
    ]);
    return {
      ...(this.route ? { route: this.route.stamp } : {}),
      core,
      pii,
      metadata,
      epoch: Number(epoch?.revision ?? 0),
    };
  }
  async load(plan: GroupPlan): Promise<EvaluationInput> {
    if (plan.tenantId !== this.tenantId) throw new Error('group_tenant_mismatch');
    const account = await this.core.queryOne<{
      id: string;
      account_type: string;
      registration_state: string;
      directory_publication_state: string;
      lifecycle_state: string;
      custom_fields_json?: string | null;
    }>(
      'SELECT id, account_type, registration_state, directory_publication_state, lifecycle_state, custom_fields_json FROM identity_accounts WHERE tenant_id = ? AND user_id = ?',
      [this.tenantId, this.userId],
      primary
    );
    if (!account || account.account_type !== 'user') throw new Error('group_subject_unavailable');
    if (account.lifecycle_state !== 'active' || account.directory_publication_state !== 'active')
      throw new Error('group_subject_not_active');
    const currentFields = await loadGroupFields(this.metadata, this.tenantId, {
      cachedScreens: true,
    });
    for (const key of Object.keys(plan.attributes)) {
      if (fieldContract(currentFields[key]) !== fieldContract(plan.fields[key]))
        throw new Error('group_attribute_schema_changed');
    }
    const attributes: Record<string, unknown> = { registration_state: account.registration_state };
    const used = Object.keys(plan.attributes);
    const needEmail = used.some((key) => ['email', 'email_domain', 'email_verified'].includes(key));
    if (needEmail) {
      const contacts = await this.core.query<{
        verification_state: string;
        value_storage_ref: string | null;
      }>(
        `SELECT verification_state, value_storage_ref FROM contact_points WHERE tenant_id = ? AND account_id = ? AND contact_type = 'email' AND is_primary = 1 AND lifecycle_state = 'active'`,
        [this.tenantId, account.id],
        primary
      );
      if (
        contacts.length === 1 &&
        ['verified', 'unverified'].includes(contacts[0].verification_state)
      )
        attributes.email_verified = contacts[0].verification_state === 'verified';
    }
    const needPii =
      (needEmail && attributes.email_verified === true) ||
      used.includes('country') ||
      used.some((key) => key.startsWith('custom.') && plan.fields[key].pii);
    const piiRow = needPii
      ? await this.pii.queryOne<{
          email: string | null;
          claims_json: string | null;
          custom_attributes_json: string | null;
        }>(
          `SELECT email, claims_json, custom_attributes_json
             FROM account_pii_records
            WHERE tenant_id = ? AND user_id = ? AND lifecycle_state = 'active'
            LIMIT 1`,
          [this.tenantId, this.userId],
          primary
        )
      : null;
    const piiClaims =
      piiRow?.claims_json && typeof piiRow.claims_json === 'string'
        ? (json(piiRow.claims_json) as Record<string, unknown> | undefined)
        : undefined;
    const piiCustom =
      piiRow?.custom_attributes_json && typeof piiRow.custom_attributes_json === 'string'
        ? (json(piiRow.custom_attributes_json) as Record<string, unknown> | undefined)
        : undefined;
    if (typeof piiRow?.email === 'string' && piiRow.email && attributes.email_verified === true) {
      attributes.email = piiRow.email;
      const at = piiRow.email.lastIndexOf('@');
      if (at > 0) attributes.email_domain = piiRow.email.slice(at + 1);
    }
    if (used.includes('country')) {
      const addressCountry = piiClaims?.address_country;
      if (typeof addressCountry === 'string') {
        attributes.country = addressCountry;
      } else {
        const rawAddr = piiClaims?.address_json ?? piiClaims?.address;
        const address = typeof rawAddr === 'string' ? json(rawAddr) : rawAddr;
        if (address && typeof address === 'object' && 'country' in address) {
          attributes.country = (address as Record<string, unknown>).country;
        }
      }
    }
    const customKeys = used.filter((key) => key.startsWith('custom.') && !plan.fields[key].pii);
    if (customKeys.length > 0) {
      const storedCustom = parseStoredCustomFieldsJson(account.custom_fields_json);
      for (const key of customKeys) {
        const fieldName = key.slice(7);
        const entry = storedCustom[fieldName];
        if (entry) {
          attributes[key] = decode(entry.value, plan.fields[key]);
        }
      }
    }
    for (const key of used.filter((key) => key.startsWith('custom.') && plan.fields[key].pii)) {
      const raw = piiCustom?.[key.slice(7)];
      attributes[key] =
        raw === undefined || raw === null
          ? undefined
          : decode(typeof raw === 'string' ? raw : JSON.stringify(raw), plan.fields[key]);
    }
    // The SCIM link (`scimRoleId`, name kept for saved catalogs) is the id of a SCIM-kind
    // canonical group (`groups.kind = 'scim'`: since SCIM Groups moved to the canonical tables, a
    // SCIM Group's id is its `groups.id`). The subject is linked while it has an active SCIM
    // membership row in that group on its own account database (`assignment_source = 'scim'`;
    // direct rows only: no ancestors, no row times). An id naming no SCIM group is a broken
    // reference: unknown; a SCIM group that is not active links nobody (false). Both reads are
    // versioned by the migration 017 triggers.
    const scimGroups = new Map<string, boolean>();
    const scimMembers = new Set<string>();
    // Manual members: an effective 'manual' membership row of the group (the service group's
    // canonical group) on the subject's account database, as effective membership is read
    // everywhere (active, started, not expired, not stale). Versioned by the input triggers
    // (migrations 017 and 018).
    const manual = new Set<string>();
    const nowSeconds = Math.floor(Date.now() / 1000);
    let validUntil: number | undefined;
    for (let offset = 0; offset < plan.groups.length; offset += 40) {
      const page = plan.groups.slice(offset, offset + 40);
      const placeholders = page.map(() => '?').join(',');
      for (const row of await this.core.query<{
        group_id: string;
        starts_at: number | string | null;
        expires_at: number | string | null;
        stale_after: number | string | null;
      }>(
        `SELECT group_id, starts_at, expires_at, stale_after FROM group_memberships
          WHERE tenant_id = ? AND subject_id = ? AND assignment_source = 'manual'
            AND lifecycle_state = 'active' AND group_id IN (${placeholders})`,
        [this.tenantId, this.userId, ...page.map((g) => g.id)],
        primary
      )) {
        const startsAt = row.starts_at == null ? null : Number(row.starts_at);
        const expiresAt = row.expires_at == null ? null : Number(row.expires_at);
        const staleAfter = row.stale_after == null ? null : Number(row.stale_after);
        const effective =
          (startsAt === null || startsAt <= nowSeconds) &&
          (expiresAt === null || expiresAt > nowSeconds) &&
          (staleAfter === null || staleAfter > nowSeconds);
        if (effective) manual.add(row.group_id);
        // The next time this row starts or stops counting.
        for (const boundary of [startsAt, expiresAt, staleAfter])
          if (boundary !== null && Number.isFinite(boundary) && boundary > nowSeconds)
            validUntil = validUntil === undefined ? boundary : Math.min(validUntil, boundary);
      }
      const ids = [...new Set(page.flatMap((g) => (g.scimRoleId ? [g.scimRoleId] : [])))];
      if (!ids.length) continue;
      const slots = ids.map(() => '?').join(',');
      for (const row of await this.metadata.query<{ id: string; lifecycle_state: string }>(
        `SELECT id, lifecycle_state FROM "groups" WHERE tenant_id = ? AND kind = 'scim' AND id IN (${slots})`,
        [this.tenantId, ...ids],
        primary
      ))
        scimGroups.set(row.id, row.lifecycle_state === 'active');
      for (const row of await this.core.query<{ group_id: string }>(
        `SELECT DISTINCT group_id FROM group_memberships WHERE tenant_id = ? AND subject_id = ?
          AND assignment_source = 'scim' AND lifecycle_state = 'active' AND group_id IN (${slots})`,
        [this.tenantId, this.userId, ...ids],
        primary
      ))
        scimMembers.add(row.group_id);
    }
    const sources: EvaluationInput['sources'] = {};
    for (const group of plan.groups) {
      const scim = !group.scimRoleId
        ? false
        : !scimGroups.has(group.scimRoleId)
          ? 'unknown'
          : scimGroups.get(group.scimRoleId) === true && scimMembers.has(group.scimRoleId);
      sources[group.id] = { manual: manual.has(group.id), scim };
    }
    return { attributes, sources, ...(validUntil === undefined ? {} : { validUntil }) };
  }
}

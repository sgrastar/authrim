import {
  ACCOUNT_WEBHOOK_SNAPSHOT_RETENTION_MS,
  buildPiiAccountWebhookOutboxInsert,
  captureAccountDeletionSnapshot,
  type AccountWebhookSnapshotOwner,
} from '../../services/account-webhook-snapshots';
import type { AccountRegistrationState } from '../../services/guest-lifecycle';
import type { AccountRegistrationPendingMark } from '../../services/account-registration-pending-mark';
import type { DatabaseAdapter } from '../../db/adapter';
import { getCurrentTimestamp } from '../base';
import { createLogger } from '../../utils/logger';
import {
  mutateAccountPiiRecord,
  serializeAccountWebhookSnapshots,
  tombstoneAccountPiiRecordStatement,
  type AccountWebhookSnapshotEntry,
} from '../pii/account-pii-record';
import {
  CanonicalAccountRemovedError,
  CanonicalIdentityRepository,
  isRemovedLifecycleState,
  type CanonicalIdentityGraph,
  type IdentityAccountRow,
  type IdentityLifecycleState,
  type StoredProfileAttributeRef,
} from './canonical-identity';
import type { AccountDirectoryPublication } from '../../services/lookup-directory/publication';
import type { AccountLifecycleAudit } from '../../services/account-lifecycle/audit';
import {
  PROFILE_FIELD_TO_CATALOG_ID as PROFILE_CATALOG_IDS,
  updateExistingUserProfile,
  type ExistingUserProfileChanges,
  type ExistingUserUpdateCopyStep,
  type ExistingUserUpdateResult,
} from './existing-user-update';
import {
  encodeCanonicalSensitiveValueRef,
  type CanonicalSensitiveUserField,
} from './canonical-runtime-user-projection';

export interface CanonicalRuntimeUserWriteInput {
  userId: string;
  tenantId: string;
  active: boolean;
  emailVerified?: boolean;
  phoneNumberVerified?: boolean;
  userType?: 'end_user' | 'admin' | 'm2m' | string;
  registrationState?: AccountRegistrationState;
  displayName?: string | null;
  locale?: string | null;
  zoneinfo?: string | null;
  sourceRef?: string | null;
  externalId?: string | null;
  passwordHash?: string | null;
  piiFields?: Partial<Record<CanonicalSensitiveUserField, boolean>>;
  sensitiveValues?: Partial<Record<CanonicalSensitiveUserField, unknown>>;
  inlineProfileFields?: Record<string, string | number | boolean | null>;
  addressJson?: string | null;
  customAttributesJson?: string | null;
  /** A sign-up's account made before it is proven: marked with it (only when it is created). */
  registrationPending?: AccountRegistrationPendingMark;
  /**
   * An existing account's lifecycle is left as it is (`active` applies on creation only): the
   * caller changes it through AccountLifecycleService, audited, after this write.
   */
  keepExistingLifecycle?: true;
}

export interface CanonicalRuntimeUserWriteResult {
  graph: CanonicalIdentityGraph | null;
  profileAttributeCount: number;
  contactPointCount: number;
  created: boolean;
}

const PROFILE_FIELD_TO_CATALOG_ID: Partial<Record<CanonicalSensitiveUserField, string>> =
  PROFILE_CATALOG_IDS;

const ADDRESS_CATALOG_ENTRY_ID = 'field.canonical.address';
const CUSTOM_ATTRIBUTES_CATALOG_ENTRY_ID = 'field.canonical.custom_attributes';
const log = createLogger().module('CANONICAL-RUNTIME-USER-WRITER');

function toLifecycleState(active: boolean): IdentityLifecycleState {
  return active ? 'active' : 'deprovisioned';
}

function accountTypeFromUserType(userType: string | undefined): string {
  if (userType === 'admin') {
    return 'admin';
  }
  if (userType === 'm2m') {
    return 'service_account';
  }
  return 'user';
}

function buildAccountMetadata(input: CanonicalRuntimeUserWriteInput): Record<string, unknown> {
  const metadata: Record<string, unknown> = {};
  if (input.externalId !== undefined) {
    metadata.external_id = input.externalId;
  }
  if (input.passwordHash !== undefined) {
    metadata.password_hash = input.passwordHash;
  }
  return metadata;
}

/**
 * Creates the canonical identity graph for a runtime user write.
 *
 * This class does not write users_core/users_pii runtime rows. It writes canonical graph rows to
 * the core database and canonical sensitive values to the PII database, preserving the existing
 * PII/non-PII storage boundary.
 */
/**
 * Told after a write to an existing account that may have changed a source of an end-user
 * identity credential claim (given name, family name, email, its verification, birthdate). It
 * must not throw into the write (the writer also guards it); it queues an optional re-evaluation
 * that the daily re-check backs up.
 */
export type CanonicalUserClaimSourceHook = (input: {
  tenantId: string;
  userId: string;
}) => Promise<void>;

const CLAIM_SOURCE_FIELDS: ReadonlySet<string> = new Set([
  'email',
  'given_name',
  'family_name',
  'birthdate',
]);

function namesClaimSource(names: Iterable<string>): boolean {
  for (const name of names) if (CLAIM_SOURCE_FIELDS.has(name)) return true;
  return false;
}

export class CanonicalRuntimeUserWriter {
  constructor(
    private readonly repository: CanonicalIdentityRepository,
    private readonly sensitiveValueAdapter: DatabaseAdapter,
    private readonly onClaimSourceWritten?: CanonicalUserClaimSourceHook
  ) {}

  private async claimSourceWritten(userId: string, tenantId: string): Promise<void> {
    if (!this.onClaimSourceWritten) return;
    try {
      await this.onClaimSourceWritten({ tenantId, userId });
    } catch {
      // Optional latency event: the write stands and the daily re-check covers it.
    }
  }

  async createFromRuntimeUser(
    input: CanonicalRuntimeUserWriteInput,
    directoryPublication?: AccountDirectoryPublication
  ): Promise<CanonicalRuntimeUserWriteResult> {
    return this.createFromRuntimeUserInternal(input, directoryPublication);
  }

  private async createFromRuntimeUserInternal(
    input: CanonicalRuntimeUserWriteInput,
    directoryPublication?: AccountDirectoryPublication
  ): Promise<CanonicalRuntimeUserWriteResult> {
    const lifecycleState = toLifecycleState(input.active);
    const { profileEntries, piiFieldKeys, profileAttributeCount } =
      this.collectInitialProfileEntries(input);
    const graph = await this.repository.createIdentityGraph(
      {
        subject: {
          id: `subject:${input.userId}`,
          tenant_id: input.tenantId,
          subject_type: input.userType === 'm2m' ? 'service_account' : 'person',
          lifecycle_state: lifecycleState,
          display_label: null,
          profile_json: profileEntries,
        },
        account: {
          id: `account:${input.userId}`,
          tenant_id: input.tenantId,
          account_type: accountTypeFromUserType(input.userType),
          registration_state: input.registrationState ?? 'registered',
          lifecycle_state: lifecycleState,
          user_id: input.userId,
          display_label: null,
          metadata: buildAccountMetadata(input),
          password_hash: input.passwordHash ?? null,
          external_id: input.externalId ?? null,
          email_verified: input.emailVerified ?? false,
          phone_number_verified: input.phoneNumberVerified ?? false,
          pii_field_keys: piiFieldKeys,
        },
        link: {
          id: `subject-account-link:${input.userId}`,
          tenant_id: input.tenantId,
          lifecycle_state: lifecycleState,
          source_ref: input.sourceRef ?? null,
        },
        profile: {
          id: `profile:${input.userId}`,
          tenant_id: input.tenantId,
          lifecycle_state: lifecycleState,
          locale: null,
          zoneinfo: null,
        },
        ...(input.registrationPending
          ? { registrationPending: { userId: input.userId, mark: input.registrationPending } }
          : {}),
      },
      directoryPublication
    );
    log.info('Canonical identity graph created', { stage: 'core_graph_created' });

    let contactPointCount = 0;
    log.info('Canonical PII/profile write started', { stage: 'pii_profile_started' });
    await this.persistPiiValuesForCreate(input, graph.subject.id, graph.account.id);
    contactPointCount += await this.createContactRefs(input, graph.subject.id, graph.account.id);
    log.info('Canonical runtime user write completed', { stage: 'pii_and_contacts_completed' });

    return {
      graph,
      profileAttributeCount,
      contactPointCount,
      created: true,
    };
  }

  async syncFromRuntimeUser(
    input: CanonicalRuntimeUserWriteInput
  ): Promise<CanonicalRuntimeUserWriteResult | null> {
    return this.syncFromRuntimeUserInternal(input);
  }

  private async syncFromRuntimeUserInternal(
    input: CanonicalRuntimeUserWriteInput
  ): Promise<CanonicalRuntimeUserWriteResult | null> {
    const account = await this.repository.findAccountByLegacyUserId(input.userId, {
      includeInactive: true,
      consistencyClass: 'primary_required',
    });
    if (!account) {
      return this.createFromRuntimeUserInternal(input);
    }
    // The prior verification flag, before this write changes it.
    const priorEmailVerified = Boolean(account.email_verified);
    // An account being deleted (or deleted) is not written back to life, nor given PII again.
    if (isRemovedLifecycleState(account.lifecycle_state)) {
      throw new CanonicalAccountRemovedError();
    }

    // keepExistingLifecycle: the lifecycle is not written at all (AccountLifecycleService owns it).
    const lifecycleState = input.keepExistingLifecycle
      ? account.lifecycle_state
      : toLifecycleState(input.active);
    const accountRuntimeUpdate: {
      lifecycleState?: IdentityLifecycleState;
      displayLabel?: string | null;
      metadata?: Record<string, unknown> | null;
      passwordHash?: string | null;
      externalId?: string | null;
      emailVerified?: boolean;
      phoneNumberVerified?: boolean;
    } = {
      ...(input.keepExistingLifecycle ? {} : { lifecycleState }),
      displayLabel: null,
    };
    const accountMetadata = buildAccountMetadata(input);
    if (Object.keys(accountMetadata).length > 0) {
      accountRuntimeUpdate.metadata = accountMetadata;
    }
    if (input.passwordHash !== undefined) {
      accountRuntimeUpdate.passwordHash = input.passwordHash;
    }
    if (input.externalId !== undefined) {
      accountRuntimeUpdate.externalId = input.externalId;
    }
    if (input.emailVerified !== undefined) {
      accountRuntimeUpdate.emailVerified = input.emailVerified;
    }
    if (input.phoneNumberVerified !== undefined) {
      accountRuntimeUpdate.phoneNumberVerified = input.phoneNumberVerified;
    }
    // Refused once a deletion began since the read above (its lifecycle guard): nothing more is
    // written, the profile values least of all.
    if (!(await this.repository.updateAccountRuntimeFields(account.id, accountRuntimeUpdate))) {
      const now = await this.repository.findAccountById(account.id, { includeInactive: true });
      // A row gone since the read is no account to write to either.
      if (!now || isRemovedLifecycleState(now.lifecycle_state)) {
        throw new CanonicalAccountRemovedError();
      }
    }
    let profileAttributeCount = 0;
    let contactPointCount = 0;
    if (account.primary_subject_id) {
      await this.repository.updateSubjectRuntimeFields(account.primary_subject_id, {
        ...(input.keepExistingLifecycle ? {} : { lifecycleState }),
        displayLabel: null,
      });
      profileAttributeCount = await this.syncProfileEntriesOnSubject(
        input,
        account.primary_subject_id,
        account.id,
        account.pii_field_keys_json
      );
      contactPointCount += await this.upsertContactRefs(
        input,
        account.primary_subject_id,
        account.id
      );
    }

    // The writer does not compare the stored PII values here, so a named claim source may or may
    // not have changed: it queues a re-evaluation (never a revoke) and the worker's review decides
    // from the stored state. The verification flag is the one prior value at hand (the account
    // row read above): a flag submitted unchanged (SCIM and CSV import send it every time) queues
    // nothing by itself.
    if (
      (input.emailVerified !== undefined && priorEmailVerified !== input.emailVerified) ||
      namesClaimSource([
        ...Object.keys(input.sensitiveValues ?? {}),
        ...Object.entries(input.piiFields ?? {})
          .filter(([, present]) => present)
          .map(([name]) => name),
        ...Object.keys(input.inlineProfileFields ?? {}),
      ])
    ) {
      await this.claimSourceWritten(input.userId, input.tenantId);
    }
    return {
      graph: null,
      profileAttributeCount,
      contactPointCount,
      created: false,
    };
  }

  /**
   * An administrator's update of an existing user (existing-user-update.ts): only the submitted
   * fields, never the lifecycle, under the profile update lease and the `user.updated` audit.
   * Throws CanonicalAccountRemovedError for an account that is missing, being deleted or deleted.
   */
  async updateExistingUser(input: {
    userId: string;
    tenantId: string;
    changes: ExistingUserProfileChanges;
    audit: AccountLifecycleAudit;
    copies?: ExistingUserUpdateCopyStep;
    now?: () => number;
  }): Promise<ExistingUserUpdateResult> {
    if (input.tenantId !== this.repository.boundTenantId)
      throw new Error('existing_user_update_tenant_mismatch');
    const result = await updateExistingUserProfile(
      { core: this.repository.coreAdapter, pii: this.sensitiveValueAdapter },
      input
    );
    // Only what the update itself says changed (the stored values that differed, or a verification
    // flag it submitted) queues a re-evaluation.
    if (
      result.status === 'ran' &&
      (input.changes.emailVerified !== undefined || namesClaimSource(result.piiFieldsChanged))
    ) {
      await this.claimSourceWritten(input.userId, input.tenantId);
    }
    return result;
  }

  /** Whether an existing runtime user has a profile that `updateProfileFields` can write. */
  async hasProfile(userId: string): Promise<boolean> {
    const account = await this.repository.findAccountByLegacyUserId(userId, {
      includeInactive: true,
      consistencyClass: 'primary_required',
    });
    if (!account?.primary_subject_id) return false;
    const profiles = await this.repository.findProfilesForSubject(account.primary_subject_id, {
      includeInactive: true,
    });
    return profiles.length > 0;
  }

  /**
   * Write only the given profile fields of an existing runtime user, leaving its lifecycle,
   * labels, contacts and other attributes as they are. False when the user has no profile.
   */
  async updateProfileFields(input: {
    userId: string;
    tenantId: string;
    values: Partial<Record<CanonicalSensitiveUserField, string>>;
  }): Promise<boolean> {
    const account = await this.repository.findAccountByLegacyUserId(input.userId, {
      includeInactive: true,
      consistencyClass: 'primary_required',
    });
    if (!account?.primary_subject_id) {
      return false;
    }
    // An account being deleted (or deleted) gets no profile values again.
    if (isRemovedLifecycleState(account.lifecycle_state)) {
      throw new CanonicalAccountRemovedError();
    }
    const profile = (
      await this.repository.findProfilesForSubject(account.primary_subject_id, {
        includeInactive: true,
      })
    )[0];
    if (!profile) {
      return false;
    }
    // Read again just before the values are written: a deletion that began since the read above
    // stops it. (The PII database's erasure fence refuses what would still slip between.)
    const current = await this.repository.findAccountById(account.id, { includeInactive: true });
    if (!current || isRemovedLifecycleState(current.lifecycle_state)) {
      throw new CanonicalAccountRemovedError();
    }
    const fields = Object.keys(input.values) as CanonicalSensitiveUserField[];
    await this.syncProfileEntriesOnSubject(
      {
        userId: input.userId,
        tenantId: input.tenantId,
        active: account.lifecycle_state === 'active',
        piiFields: Object.fromEntries(fields.map((field) => [field, true])),
        sensitiveValues: input.values,
      },
      account.primary_subject_id,
      account.id,
      current.pii_field_keys_json
    );
    // Email is a contact point, not a profile attribute. A newly supplied address must
    // remain unverified until the caller has verified ownership of that address.
    if (input.values.email !== undefined) {
      await this.upsertContactRefs(
        {
          userId: input.userId,
          tenantId: input.tenantId,
          active: account.lifecycle_state === 'active',
          piiFields: { email: true },
          sensitiveValues: { email: input.values.email },
          emailVerified: false,
        },
        account.primary_subject_id,
        account.id
      );
    }
    if (namesClaimSource(fields)) await this.claimSourceWritten(input.userId, input.tenantId);
    return true;
  }

  async deleteRuntimeUser(userId: string): Promise<boolean> {
    const account = await this.repository.findAccountByLegacyUserId(userId, {
      includeInactive: true,
      consistencyClass: 'primary_required',
    });
    if (!account) {
      return false;
    }
    // The Core authority row is written before crossing into the PII database. A hold
    // racing this admission must conflict/retry; new holds cannot enter a deleting account.
    // A failed later step leaves a durable deleting fence and can be resumed safely.
    const admitted = await this.repository.transitionAccountLifecycle(
      account.id,
      account.lifecycle_state === 'deleted' ? 'deleted' : 'deleting'
    );
    if (!admitted) throw new Error('account_deletion_not_admitted');
    await captureAccountDeletionSnapshot(this.sensitiveValueAdapter, account);
    const accountTransitioned = await this.repository.transitionAccountLifecycle(
      account.id,
      'deleted'
    );
    if (!accountTransitioned) throw new Error('account_deletion_not_admitted');
    if (account.primary_subject_id) {
      // Kept when another live account shares it (see deleteSubjectWithAccount).
      await this.repository.deleteSubjectWithAccount(account.primary_subject_id, account.id);
    }
    const tombstoneStmt = tombstoneAccountPiiRecordStatement({
      tenantId: account.tenant_id,
      userId,
      accountId: account.id,
      subjectId: account.primary_subject_id,
      now: getCurrentTimestamp(),
    });
    await this.sensitiveValueAdapter.execute(tombstoneStmt.sql, tombstoneStmt.params);
    return accountTransitioned;
  }

  private collectInitialProfileEntries(input: CanonicalRuntimeUserWriteInput): {
    profileEntries: Record<string, unknown>;
    piiFieldKeys: string[];
    profileAttributeCount: number;
  } {
    const profileEntries: Record<string, unknown> = {};
    const piiFieldKeys = new Set<string>();
    let profileAttributeCount = 0;

    for (const [field, enabled] of Object.entries(input.piiFields ?? {})) {
      if (!enabled) continue;
      const value = input.sensitiveValues?.[field as CanonicalSensitiveUserField];
      if (value === undefined || value === null) continue;
      if (field === 'email' || field === 'phone_number') {
        piiFieldKeys.add(field);
        continue;
      }
      const catalogEntryId = PROFILE_FIELD_TO_CATALOG_ID[field as CanonicalSensitiveUserField];
      if (!catalogEntryId) continue;
      profileEntries[catalogEntryId] = {
        $ref: encodeCanonicalSensitiveValueRef({
          tenantId: input.tenantId,
          userId: input.userId,
          field: field as CanonicalSensitiveUserField,
        }),
      } satisfies StoredProfileAttributeRef;
      piiFieldKeys.add(field);
      profileAttributeCount += 1;
    }

    for (const [field, value] of Object.entries(input.inlineProfileFields ?? {})) {
      if (value === null) continue;
      profileEntries[field] = value;
      profileAttributeCount += 1;
    }

    if (parseJsonObject(input.customAttributesJson)) {
      profileEntries[CUSTOM_ATTRIBUTES_CATALOG_ENTRY_ID] = {
        $ref: encodeCanonicalSensitiveValueRef({
          tenantId: input.tenantId,
          userId: input.userId,
          field: 'custom_attributes_json',
        }),
      } satisfies StoredProfileAttributeRef;
      piiFieldKeys.add('custom_attributes_json');
      profileAttributeCount += 1;
    }

    if (parseJsonObject(input.addressJson)) {
      profileEntries[ADDRESS_CATALOG_ENTRY_ID] = {
        $ref: encodeCanonicalSensitiveValueRef({
          tenantId: input.tenantId,
          userId: input.userId,
          field: 'address_json',
        }),
      } satisfies StoredProfileAttributeRef;
      piiFieldKeys.add('address_json');
      profileAttributeCount += 1;
    }

    return {
      profileEntries,
      piiFieldKeys: [...piiFieldKeys].sort(),
      profileAttributeCount,
    };
  }

  private async persistPiiValuesForCreate(
    input: CanonicalRuntimeUserWriteInput,
    subjectId: string,
    accountId: string
  ): Promise<void> {
    const setFields: Partial<Record<CanonicalSensitiveUserField, unknown>> = {};
    for (const [field, enabled] of Object.entries(input.piiFields ?? {})) {
      if (!enabled) continue;
      const typedField = field as CanonicalSensitiveUserField;
      const value = input.sensitiveValues?.[typedField];
      if (value === undefined || value === null) continue;
      if (typedField === 'email' || typedField === 'phone_number') {
        setFields[typedField] = value;
        continue;
      }
      const catalogEntryId = PROFILE_FIELD_TO_CATALOG_ID[typedField];
      if (!catalogEntryId) continue;
      setFields[typedField] = value;
    }
    const address = parseJsonObject(input.addressJson);
    if (address) {
      setFields.address_json = address;
    }
    const customAttributes = parseJsonObject(input.customAttributesJson);
    await mutateAccountPiiRecord(this.sensitiveValueAdapter, {
      tenantId: input.tenantId,
      userId: input.userId,
      accountId,
      subjectId,
      setFields,
      ...(customAttributes ? { replaceCustomAttributes: customAttributes } : {}),
    });
  }

  private async syncProfileEntriesOnSubject(
    input: CanonicalRuntimeUserWriteInput,
    subjectId: string,
    accountId: string,
    existingPiiKeysJson?: string
  ): Promise<number> {
    const setEntries: Record<string, unknown> = {};
    const removeKeys: string[] = [];
    const piiKeys = new Set<string>(parseStringArray(existingPiiKeysJson));
    const piiSetFields: Partial<Record<CanonicalSensitiveUserField, unknown>> = {};
    const piiRemoveFields: CanonicalSensitiveUserField[] = [];
    let replaceCustomAttributes: Record<string, unknown> | null | undefined;
    let count = 0;

    for (const [field, enabled] of Object.entries(input.piiFields ?? {})) {
      if (!enabled) continue;
      const typedField = field as CanonicalSensitiveUserField;
      const value = input.sensitiveValues?.[typedField];
      if (value === undefined) continue;
      if (typedField === 'email' || typedField === 'phone_number') {
        if (value === null) piiKeys.delete(typedField);
        else piiKeys.add(typedField);
        continue;
      }
      const catalogEntryId = PROFILE_FIELD_TO_CATALOG_ID[typedField];
      if (!catalogEntryId) continue;
      if (value === null) {
        piiRemoveFields.push(typedField);
        removeKeys.push(catalogEntryId, typedField);
        piiKeys.delete(typedField);
        continue;
      }
      piiSetFields[typedField] = value;
      setEntries[catalogEntryId] = {
        $ref: encodeCanonicalSensitiveValueRef({
          tenantId: input.tenantId,
          userId: input.userId,
          field: typedField,
        }),
      } satisfies StoredProfileAttributeRef;
      piiKeys.add(typedField);
      count += 1;
    }

    for (const [field, value] of Object.entries(input.inlineProfileFields ?? {})) {
      if (value === null) continue;
      setEntries[field] = value;
      count += 1;
    }

    if (input.customAttributesJson !== undefined) {
      const customAttributes = parseJsonObject(input.customAttributesJson);
      if (!customAttributes) {
        replaceCustomAttributes = null;
        removeKeys.push(CUSTOM_ATTRIBUTES_CATALOG_ENTRY_ID);
        piiKeys.delete('custom_attributes_json');
      } else {
        replaceCustomAttributes = customAttributes;
        setEntries[CUSTOM_ATTRIBUTES_CATALOG_ENTRY_ID] = {
          $ref: encodeCanonicalSensitiveValueRef({
            tenantId: input.tenantId,
            userId: input.userId,
            field: 'custom_attributes_json',
          }),
        } satisfies StoredProfileAttributeRef;
        piiKeys.add('custom_attributes_json');
        count += 1;
      }
    }

    if (input.addressJson !== undefined) {
      const address = parseJsonObject(input.addressJson);
      if (!address) {
        piiRemoveFields.push('address_json');
        removeKeys.push(ADDRESS_CATALOG_ENTRY_ID);
        piiKeys.delete('address_json');
      } else {
        piiSetFields.address_json = address;
        setEntries[ADDRESS_CATALOG_ENTRY_ID] = {
          $ref: encodeCanonicalSensitiveValueRef({
            tenantId: input.tenantId,
            userId: input.userId,
            field: 'address_json',
          }),
        } satisfies StoredProfileAttributeRef;
        piiKeys.add('address_json');
        count += 1;
      }
    }

    if (
      Object.keys(piiSetFields).length > 0 ||
      piiRemoveFields.length > 0 ||
      replaceCustomAttributes !== undefined
    ) {
      await mutateAccountPiiRecord(this.sensitiveValueAdapter, {
        tenantId: input.tenantId,
        userId: input.userId,
        accountId,
        subjectId,
        setFields: piiSetFields,
        removeFields: piiRemoveFields,
        ...(replaceCustomAttributes !== undefined ? { replaceCustomAttributes } : {}),
      });
    }

    await this.repository.writeSubjectProfileDocument(subjectId, {
      setEntries,
      removeKeys,
      accountId,
      piiFieldKeys: [...piiKeys].sort(),
    });
    return count;
  }

  private async createContactRefs(
    input: CanonicalRuntimeUserWriteInput,
    subjectId: string,
    accountId: string
  ): Promise<number> {
    let count = 0;
    if (
      input.piiFields?.email &&
      input.sensitiveValues?.email !== undefined &&
      input.sensitiveValues.email !== null
    ) {
      await this.repository.createContactPoint({
        id: `contact:${input.userId}:email`,
        tenant_id: input.tenantId,
        subject_id: subjectId,
        account_id: accountId,
        contact_type: 'email',
        purpose: 'primary',
        normalized_hash: `canonical-sensitive:${input.userId}:email`,
        value_storage_ref: encodeCanonicalSensitiveValueRef({
          tenantId: input.tenantId,
          userId: input.userId,
          field: 'email',
        }),
        is_primary: true,
        verification_state: input.emailVerified ? 'verified' : 'unverified',
      });
      count += 1;
    }
    if (
      input.piiFields?.phone_number &&
      input.sensitiveValues?.phone_number !== undefined &&
      input.sensitiveValues.phone_number !== null
    ) {
      await this.repository.createContactPoint({
        id: `contact:${input.userId}:phone`,
        tenant_id: input.tenantId,
        subject_id: subjectId,
        account_id: accountId,
        contact_type: 'phone',
        purpose: 'primary',
        normalized_hash: `canonical-sensitive:${input.userId}:phone`,
        value_storage_ref: encodeCanonicalSensitiveValueRef({
          tenantId: input.tenantId,
          userId: input.userId,
          field: 'phone_number',
        }),
        is_primary: true,
        verification_state: input.phoneNumberVerified ? 'verified' : 'unverified',
      });
      count += 1;
    }
    return count;
  }

  private async upsertContactRefs(
    input: CanonicalRuntimeUserWriteInput,
    subjectId: string,
    accountId: string
  ): Promise<number> {
    let count = 0;
    if (input.piiFields?.email && input.sensitiveValues?.email !== undefined) {
      const nextEmail = input.sensitiveValues.email;
      const account = await this.repository.findAccountByLegacyUserId(input.userId, {
        includeInactive: true,
        consistencyClass: 'primary_required',
      });
      if (nextEmail !== null && !input.emailVerified) {
        // Drop the verified mark before the new value becomes readable, so a reader between the
        // two writes (or after a failed second write) never sees the new address as verified.
        await this.repository.demoteContactPointVerification(`contact:${input.userId}:email`);
      }
      await this.writeContactEmailPii(input, subjectId, accountId, account, nextEmail);
      if (nextEmail === null) {
        await this.repository.upsertContactPoint({
          id: `contact:${input.userId}:email`,
          tenant_id: input.tenantId,
          subject_id: subjectId,
          account_id: accountId,
          contact_type: 'email',
          purpose: 'primary',
          normalized_hash: `canonical-sensitive:${input.userId}:email`,
          value_storage_ref: encodeCanonicalSensitiveValueRef({
            tenantId: input.tenantId,
            userId: input.userId,
            field: 'email',
          }),
          is_primary: true,
          verification_state: input.emailVerified ? 'verified' : 'unverified',
          lifecycle_state: 'deleted',
        });
      } else {
        await this.repository.upsertContactPoint({
          id: `contact:${input.userId}:email`,
          tenant_id: input.tenantId,
          subject_id: subjectId,
          account_id: accountId,
          contact_type: 'email',
          purpose: 'primary',
          normalized_hash: `canonical-sensitive:${input.userId}:email`,
          value_storage_ref: encodeCanonicalSensitiveValueRef({
            tenantId: input.tenantId,
            userId: input.userId,
            field: 'email',
          }),
          is_primary: true,
          verification_state: input.emailVerified ? 'verified' : 'unverified',
        });
        count += 1;
      }
    }
    if (input.piiFields?.phone_number && input.sensitiveValues?.phone_number !== undefined) {
      const nextPhone = input.sensitiveValues.phone_number;
      await mutateAccountPiiRecord(this.sensitiveValueAdapter, {
        tenantId: input.tenantId,
        userId: input.userId,
        accountId,
        subjectId,
        ...(nextPhone === null
          ? { removeFields: ['phone_number'] }
          : { setFields: { phone_number: nextPhone } }),
      });
      if (nextPhone === null) {
        await this.repository.upsertContactPoint({
          id: `contact:${input.userId}:phone`,
          tenant_id: input.tenantId,
          subject_id: subjectId,
          account_id: accountId,
          contact_type: 'phone',
          purpose: 'primary',
          normalized_hash: `canonical-sensitive:${input.userId}:phone`,
          value_storage_ref: encodeCanonicalSensitiveValueRef({
            tenantId: input.tenantId,
            userId: input.userId,
            field: 'phone_number',
          }),
          is_primary: true,
          verification_state: input.phoneNumberVerified ? 'verified' : 'unverified',
          lifecycle_state: 'deleted',
        });
      } else {
        await this.repository.upsertContactPoint({
          id: `contact:${input.userId}:phone`,
          tenant_id: input.tenantId,
          subject_id: subjectId,
          account_id: accountId,
          contact_type: 'phone',
          purpose: 'primary',
          normalized_hash: `canonical-sensitive:${input.userId}:phone`,
          value_storage_ref: encodeCanonicalSensitiveValueRef({
            tenantId: input.tenantId,
            userId: input.userId,
            field: 'phone_number',
          }),
          is_primary: true,
          verification_state: input.phoneNumberVerified ? 'verified' : 'unverified',
        });
        count += 1;
      }
    }
    return count;
  }

  private async writeContactEmailPii(
    input: CanonicalRuntimeUserWriteInput,
    subjectId: string,
    accountId: string,
    account: IdentityAccountRow | null,
    nextEmail: unknown
  ): Promise<void> {
    if (nextEmail !== null && typeof nextEmail !== 'string') {
      throw new Error('invalid_account_email_snapshot');
    }
    const snapshotOwner: AccountWebhookSnapshotOwner | null = account
      ? {
          id: account.id,
          tenant_id: account.tenant_id,
          user_id: account.user_id,
          primary_subject_id: account.primary_subject_id,
          account_type: account.account_type,
          registration_state: account.registration_state,
          directory_publication_state: account.directory_publication_state,
          lifecycle_state: account.lifecycle_state,
        }
      : null;
    const shouldNotify =
      snapshotOwner !== null &&
      snapshotOwner.account_type === 'user' &&
      Boolean(snapshotOwner.user_id) &&
      snapshotOwner.directory_publication_state === 'active' &&
      !['deleted', 'deleting'].includes(snapshotOwner.lifecycle_state);
    const afterJson = JSON.stringify(nextEmail);

    await mutateAccountPiiRecord(this.sensitiveValueAdapter, {
      tenantId: input.tenantId,
      userId: input.userId,
      accountId,
      subjectId,
      ...(nextEmail === null ? { removeFields: ['email'] } : { setFields: { email: nextEmail } }),
      extraBatchStatements: ({ previous, nextWebhookSnapshots, now, rowAccountId }) => {
        if (!shouldNotify || !snapshotOwner?.user_id) {
          return {};
        }
        const previousEmail =
          previous && previous.lifecycle_state === 'active' ? previous.email : null;
        const previousJson = JSON.stringify(previousEmail ?? null);
        if (previousJson === afterJson) {
          return {};
        }
        const eventId = `evt_${crypto.randomUUID().replace(/-/g, '')}`;
        const updatedSnapshots = {
          ...nextWebhookSnapshots,
          [eventId]: {
            account_id: snapshotOwner.id,
            event_type: 'account.email.changed',
            registration_state: snapshotOwner.registration_state,
            email_before_json: previousJson,
            email_after_json: afterJson,
            created_at: now,
            expires_at: now + ACCOUNT_WEBHOOK_SNAPSHOT_RETENTION_MS,
          } satisfies AccountWebhookSnapshotEntry,
        };
        return {
          webhookSnapshots: updatedSnapshots,
          statements: [
            buildPiiAccountWebhookOutboxInsert({
              id: eventId,
              tenantId: snapshotOwner.tenant_id,
              userId: snapshotOwner.user_id,
              eventType: 'account.email.changed',
              registrationState: snapshotOwner.registration_state,
              changedField: 'email',
              occurredAt: now,
              attemptSnapshot: {
                accountId: rowAccountId,
                webhookSnapshotJson: serializeAccountWebhookSnapshots(updatedSnapshots) ?? '',
              },
            }),
          ],
        };
      },
    });
  }
}

function parseStringArray(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === 'string');
    }
  } catch {
    // ignore malformed json
  }
  return [];
}

function parseJsonObject(value: string | null | undefined): Record<string, unknown> | null {
  if (!value) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  return null;
}

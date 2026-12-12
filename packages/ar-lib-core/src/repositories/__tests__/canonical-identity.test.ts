import type { AccountGovernanceMutationCapability } from '../../db/adapter';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createLookupBlindIndex,
  type AccountDirectoryPublication,
} from '../../services/lookup-directory';
import { CanonicalIdentityRepository } from '../identity';
import { MockDatabaseAdapter } from './mock-adapter';

const CANONICAL_TABLES: Array<[string, string]> = [
  ['identity_subjects', 'id'],
  ['identity_accounts', 'id'],
  ['subject_account_links', 'id'],
  ['contact_points', 'id'],
  ['identity_bindings', 'id'],
  ['core_audit_events', 'id'],
  ['identity_onboarding_operations', 'operation_id'],
  ['subject_verifications', 'id'],
  ['core_event_outbox', 'id'],
  ['legal_holds', 'id'],
];

describe('CanonicalIdentityRepository', () => {
  let adapter: MockDatabaseAdapter;
  let repository: CanonicalIdentityRepository;

  beforeEach(() => {
    adapter = new MockDatabaseAdapter();
    const governance: AccountGovernanceMutationCapability = {
      putSupportContext: async () => {
        throw new Error('unused');
      },
      createLegalHold: async () => {
        throw new Error('unused');
      },
      releaseLegalHold: async () => {
        throw new Error('unused');
      },
      async transitionAccountDeletion(input) {
        const account = adapter.getById('identity_accounts', input.accountId);
        if (!account || account.tenant_id !== input.tenantId) return false;
        adapter.seed('identity_accounts', [
          {
            ...account,
            lifecycle_state: input.state,
            deleted_at: account.deleted_at ?? input.now,
            updated_at: input.now,
          },
        ]);
        return true;
      },
    };
    Object.assign(adapter, { accountGovernanceMutations: governance });
    for (const [tableName, primaryKey] of CANONICAL_TABLES) {
      adapter.initTable(tableName, primaryKey);
    }
    repository = new CanonicalIdentityRepository(adapter, 'tenant-a');
  });

  it('creates a subject, account, primary link, and profile graph in canonical tables', async () => {
    const graph = await repository.createIdentityGraph({
      subject: {
        id: 'subject-1',
        display_label: 'Stored label',
        metadata: { source: 'dry-run' },
      },
      account: {
        id: 'account-1',
        user_id: 'legacy-user-1',
      },
      link: {
        id: 'link-1',
        source_ref: 'source/scim/acme',
      },
      profile: {
        id: 'profile-1',
        locale: 'ja-JP',
      },
    });

    expect(graph.subject.primary_account_id).toBe('account-1');
    expect(graph.account.primary_subject_id).toBe('subject-1');
    expect(graph.link.link_type).toBe('primary');
    expect(graph.profile?.subject_id).toBe('subject-1');

    expect(adapter.getById('identity_subjects', 'subject-1')?.primary_account_id).toBe('account-1');
    expect(adapter.getById('identity_accounts', 'account-1')?.user_id).toBe('legacy-user-1');
    expect(adapter.getById('subject_account_links', 'link-1')?.source_ref).toBe('source/scim/acme');
    expect(adapter.getById('identity_subjects', 'subject-1')?.locale).toBe('ja-JP');
  });

  it('creates the initial graph and directory outbox through one atomic batch', async () => {
    const publication: AccountDirectoryPublication = {
      operationId: 'operation-atomic',
      tenantId: 'tenant-a',
      accountId: 'account-atomic',
      idempotencyKey: 'create-account-atomic',
      routeProjection: {
        schemaVersion: 1,
        accountRouteGeneration: 3,
        residencyPolicyId: 'default-policy',
        targets: [
          {
            dataRole: 'tenant_core/users',
            residencyPartition: 'default',
            shardId: 'core-1',
            bindingRef: 'CORE_1',
            requiredBindingRouteGeneration: 3,
          },
        ],
      },
      indexes: [
        await createLookupBlindIndex('account_id', 'account-atomic', {
          generation: 1,
          secret: '0123456789abcdef0123456789abcdef',
        }),
      ],
    };
    const batch = vi.spyOn(adapter, 'batch');

    await repository.createIdentityGraph(
      {
        subject: { id: 'subject-atomic' },
        account: { id: 'account-atomic' },
        link: { id: 'link-atomic' },
      },
      publication
    );

    expect(batch).toHaveBeenCalledTimes(1);
    expect(
      batch.mock.calls[0][0].some((statement) => statement.sql.includes('core_event_outbox'))
    ).toBe(true);
    expect(adapter.getById('identity_accounts', 'account-atomic')).toMatchObject({
      account_route_generation: 3,
      directory_publication_state: 'pending',
    });
    expect(adapter.getById('core_event_outbox', 'account-routing:operation-atomic')).toMatchObject({
      outbox_kind: 'account_routing',
      status: 'prepared',
      subject_id: 'account-atomic',
    });
  });

  it('marks an unfinished sign-up account in the graph batch, never apart from it', async () => {
    const batch = vi
      .spyOn(adapter, 'batch')
      .mockImplementation(async (statements) => statements.map(() => ({ success: true }) as never));
    const mark = { flow: 'email_code' as const, createdAt: 1_000, expiresAt: 1_000 + 72 * 3600 };

    await repository.createIdentityGraph({
      subject: { id: 'subject:user-pending' },
      account: { id: 'account:user-pending', user_id: 'user-pending' },
      link: { id: 'link-pending' },
      registrationPending: { userId: 'user-pending', mark },
    });

    expect(batch).toHaveBeenCalledTimes(1);
    const statement = batch.mock.calls[0][0].find((candidate) =>
      candidate.sql.includes('INSERT INTO identity_accounts')
    );
    expect(statement?.sql).toContain('registration_pending_flow');
    expect(statement?.params).toEqual(expect.arrayContaining(['email_code', 1_000, 260_200]));

    // A mark for another account, or one that is not a mark, writes nothing.
    batch.mockClear();
    await expect(
      repository.createIdentityGraph({
        subject: { id: 'subject:user-b' },
        account: { id: 'account:user-b' },
        link: { id: 'link-b' },
        registrationPending: { userId: 'user-c', mark },
      })
    ).rejects.toThrow('account_registration_pending_invalid');
    await expect(
      repository.createIdentityGraph({
        subject: { id: 'subject:user-d' },
        account: { id: 'account:user-d' },
        link: { id: 'link-d' },
        registrationPending: {
          userId: 'user-d',
          mark: { ...mark, flow: 'totp' as never },
        },
      })
    ).rejects.toThrow('account_registration_pending_invalid');
    expect(batch).not.toHaveBeenCalled();
  });

  it('guards writes against cross-tenant input', async () => {
    await expect(
      repository.createSubject({
        id: 'subject-cross-tenant',
        tenant_id: 'tenant-b',
      })
    ).rejects.toThrow(/tenantId does not match repository tenant/);
  });

  it('filters inactive lifecycle rows unless explicitly requested', async () => {
    await repository.createSubject({
      id: 'subject-active',
      lifecycle_state: 'active',
    });
    await repository.createSubject({
      id: 'subject-suspended',
      lifecycle_state: 'suspended',
    });

    await expect(repository.findSubjectById('subject-active')).resolves.toMatchObject({
      id: 'subject-active',
    });
    await expect(repository.findSubjectById('subject-suspended')).resolves.toBeNull();
    await expect(
      repository.findSubjectById('subject-suspended', { includeInactive: true })
    ).resolves.toMatchObject({ id: 'subject-suspended' });
  });

  it('supports legacy user lookup without reading users_core', async () => {
    await repository.createAccount({
      id: 'account-legacy',
      user_id: 'legacy-user-2',
    });

    const account = await repository.findAccountByLegacyUserId('legacy-user-2');

    expect(account?.id).toBe('account-legacy');
    const queriedSql = adapter
      .getQueryLog()
      .map((entry) => entry.sql)
      .join('\n');
    expect(queriedSql).toContain('identity_accounts');
    expect(queriedSql).not.toContain('users_core');
    expect(queriedSql).not.toContain('linked_identities');
  });

  it('stores profile, structured, and contact values through storage refs and hashes', async () => {
    await repository.createSubject({ id: 'subject-values' });
    const profile = await repository.createProfile({
      id: 'profile-values',
      subject_id: 'subject-values',
    });
    const profileValue = await repository.createProfileAttributeValue({
      id: 'profile-value-1',
      profile_id: profile.id,
      catalog_entry_id: 'email',
      value_type: 'reference',
      value_storage_ref: 'pii://tenant-a/email/1',
      value_hash: 'blind-index-email',
      classification: 'sensitive',
      purpose: 'login',
      is_primary: true,
    });
    const structured = await repository.createStructuredAttributeValue({
      id: 'structured-value-1',
      owner_type: 'profile',
      owner_id: profile.id,
      catalog_entry_id: 'address',
      canonical: { country: 'JP' },
      projected_index: { country: 'JP' },
      classification: 'confidential',
    });
    const contact = await repository.createContactPoint({
      id: 'contact-1',
      subject_id: 'subject-values',
      contact_type: 'email',
      normalized_hash: 'blind-index-email',
      value_storage_ref: 'pii://tenant-a/email/1',
      is_primary: true,
    });

    expect(profileValue.value_json).toBeNull();
    expect(profileValue.value_storage_ref).toBe('pii://tenant-a/email/1');
    expect(profileValue.is_primary).toBe(1);
    expect(JSON.parse(structured.canonical_json)).toEqual({ country: 'JP' });
    await expect(repository.findContactPointByNormalizedHash('blind-index-email')).resolves.toEqual(
      contact
    );
  });

  it('rejects inline sensitive or regulated profile attribute values', async () => {
    await expect(
      repository.createProfileAttributeValue({
        id: 'profile-value-sensitive-inline',
        profile_id: 'profile-sensitive',
        catalog_entry_id: 'email',
        value_type: 'string',
        value: 'person@example.com',
        classification: 'sensitive',
      })
    ).rejects.toThrow(/must use value_storage_ref/);

    expect(adapter.getById('identity_subjects', 'subject-sensitive')).toBeUndefined();
  });

  it('records bindings, resolution traces, candidates, and assurance evidence', async () => {
    const binding = await repository.createIdentityBinding({
      id: 'binding-1',
      subject_id: 'subject-1',
      account_id: 'account-1',
      protocol: 'saml',
      source_id: 'idp-acme',
      provider_subject_key_hash: 'subject-hash-1',
      assurance_level: 'ial2',
      trust_context_snapshot_id: 'trust-context-1',
    });
    const event = await repository.recordResolutionEvent({
      id: 'resolution-event-1',
      subject_id: 'subject-1',
      account_id: 'account-1',
      binding_id: binding.id,
      source_id: 'idp-acme',
      resolution_method: 'jit_link',
      outcome: 'linked',
      reason_codes: ['hard_match'],
      trace_ref: 'trace://resolution/1',
    });
    const candidate = await repository.createResolutionCandidate({
      id: 'candidate-1',
      source_id: 'idp-acme',
      candidate_subject_id: 'subject-1',
      candidate_account_id: 'account-1',
      candidate_binding_id: binding.id,
      candidate_score: 0.92,
      risk_tier: 'medium',
      reason_codes: ['email_domain_match'],
    });
    const evidence = await repository.createAssuranceEvidence({
      id: 'evidence-1',
      subject_id: 'subject-1',
      binding_id: binding.id,
      evidence_type: 'saml_authn_context',
      assurance_framework: 'nist_800_63',
      assurance_level: 'IAL2',
      evidence_storage_ref: 'artifact://assertion/1',
    });

    await expect(
      repository.findBindingByProviderSubjectHash('saml', 'idp-acme', 'subject-hash-1')
    ).resolves.toEqual(binding);
    expect(JSON.parse(event.reason_codes_json ?? '[]')).toEqual(['hard_match']);
    expect(candidate.decision_state).toBe('pending');
    expect(evidence.evidence_storage_ref).toBe('artifact://assertion/1');

    await expect(repository.transitionResolutionCandidate('candidate-1', 'approved')).resolves.toBe(
      true
    );
    expect(adapter.getById('identity_onboarding_operations', 'candidate-1')?.status).toBe(
      'approved'
    );
  });

  it('records provenance and protected lookup indexes for runtime discovery', async () => {
    await repository.createSubject({ id: 'subject-prov' });
    await repository.createContactPoint({
      id: 'contact-1',
      subject_id: 'subject-prov',
      contact_type: 'email',
      normalized_hash: 'blind-index-email',
      value_storage_ref: 'pii://tenant-a/email/1',
    });
    await repository.createIdentityBinding({
      id: 'binding-1',
      subject_id: 'subject-prov',
      account_id: 'account-1',
      protocol: 'saml',
      source_id: 'idp-acme',
      provider_subject_key_hash: 'subject-hash-1',
    });
    const provenance = await repository.recordValueProvenance({
      id: 'provenance-1',
      owner_table: 'identity_subjects',
      owner_id: 'subject-prov',
      source_id: 'scim-directory',
      source_record_id: 'Users/user-1',
      source_field_ref: 'emails[type eq "work"].value',
      source_authority_contract_id: 'source-authority-1',
      confidence_score: 95,
      provenance: { ruleId: 'rule-email', reason: 'source_authority' },
    });
    const contactIndex = await repository.createContactPointSearchIndex({
      id: 'contact-index-1',
      contact_point_id: 'contact-1',
      index_kind: 'email_exact',
      index_value: 'blind-index-email',
      classification: 'sensitive',
    });
    const bindingIndex = await repository.createIdentityBindingLookupIndex({
      id: 'binding-index-1',
      identity_binding_id: 'binding-1',
      lookup_kind: 'saml:persistent_nameid',
      lookup_value: 'blind-index-nameid',
    });

    expect(provenance.source_authority_contract_id).toBe('source-authority-1');
    expect(JSON.parse(provenance.provenance_json ?? '{}')).toEqual({
      ruleId: 'rule-email',
      reason: 'source_authority',
    });
    expect(contactIndex.classification).toBe('sensitive');
    expect(bindingIndex.status).toBe('active');
    const provenanceJson = adapter.getById('identity_subjects', 'subject-prov')?.provenance_json;
    const provenanceMap = JSON.parse(
      typeof provenanceJson === 'string' ? provenanceJson : '{}'
    ) as Record<string, { source_field_ref?: string }>;
    expect(provenanceMap['provenance-1']?.source_field_ref).toBe('emails[type eq "work"].value');
    expect(adapter.getById('contact_points', 'contact-1')?.search_hash).toBe('blind-index-email');
    expect(adapter.getById('identity_bindings', 'binding-1')?.lookup_hash).toBe(
      'blind-index-nameid'
    );
  });

  it('records subject lifecycle timeline events with redacted summaries', async () => {
    const event = await repository.recordSubjectLifecycleTimelineEvent({
      id: 'timeline-event-1',
      subject_id: 'subject-1',
      account_id: 'account-1',
      event_type: 'attribute_release.challenge_required',
      source_type: 'review_task',
      source_id: 'review-task-1',
      summary: {
        destination: 'https://sp.example.org/saml',
        reasonCodes: ['release.attribute_consent.attribute_set_changed'],
      },
      event_at: 2000,
    });

    expect(event.event_at).toBe(2000);
    expect(JSON.parse(event.summary_json ?? '{}')).toEqual({
      destination: 'https://sp.example.org/saml',
      reasonCodes: ['release.attribute_consent.attribute_set_changed'],
    });
    expect(adapter.getById('core_audit_events', 'timeline-event-1')?.event_type).toBe(
      'attribute_release.challenge_required'
    );
  });

  it('transitions subject and account lifecycle without hard deleting rows', async () => {
    await repository.createSubject({ id: 'subject-delete' });
    await repository.createAccount({ id: 'account-delete' });

    await expect(repository.transitionSubjectLifecycle('subject-delete', 'deleted')).resolves.toBe(
      true
    );
    await expect(repository.transitionAccountLifecycle('account-delete', 'deleting')).resolves.toBe(
      true
    );

    expect(adapter.getById('identity_subjects', 'subject-delete')).toMatchObject({
      lifecycle_state: 'deleted',
    });
    expect(adapter.getById('identity_subjects', 'subject-delete')?.deleted_at).toEqual(
      expect.any(Number)
    );
    expect(adapter.getById('identity_accounts', 'account-delete')).toMatchObject({
      lifecycle_state: 'deleting',
    });
  });
});

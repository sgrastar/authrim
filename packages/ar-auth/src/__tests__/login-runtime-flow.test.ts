import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Context } from 'hono';
import {
  IdentityMappingSelectionError,
  readClientIdentityMappingChoice,
  type DatabaseAdapter,
  type Env,
  type FlowRuntimeContract,
  type FlowRuntimeJsonObject,
} from '@authrim/ar-lib-core';
import {
  cleanupExpiredFlowInteractions,
  clearLoginRuntimeFlowVersionCacheForTests,
  loginRuntimeEmailVerificationChallengeHandler,
  loginRuntimeInteractionStartHandler,
  recordFlowStatementConsents,
  loginRuntimeInteractionSubmitHandler,
  loginRuntimeInteractionBackHandler,
  loginRuntimeInteractionCancelHandler,
  resolveSignUpScreen,
} from '../login-runtime-flow';

const mocks = vi.hoisted(() => {
  const coreAdapter = {
    query: vi.fn(),
    queryOne: vi.fn(),
    execute: vi.fn(),
    transaction: vi.fn(),
    batch: vi.fn(),
    isHealthy: vi.fn(),
    getType: vi.fn(),
    close: vi.fn(),
  };
  const adminAdapter = {
    query: vi.fn(),
    queryOne: vi.fn(),
    execute: vi.fn(),
    transaction: vi.fn(),
    batch: vi.fn(),
    isHealthy: vi.fn(),
    getType: vi.fn(() => 'mock'),
    close: vi.fn(),
  };
  const piiAdapter = {
    execute: vi.fn(async (..._args: unknown[]) => ({ rowsAffected: 1 })),
    // A batch runs its statements in order; each is observed through `execute`.
    batch: vi.fn(async (statements: Array<{ sql: string; params?: unknown[] }>) => {
      const results: Array<{ rowsAffected: number }> = [];
      for (const statement of statements)
        results.push(await piiAdapter.execute(statement.sql, statement.params ?? []));
      return results;
    }),
  };
  const publishEvent = vi.fn(
    async (
      ..._args: unknown[]
    ): Promise<{
      success: boolean;
      errors?: Array<{ target: string; name: string; error: string; retryable: boolean }>;
    }> => ({ success: true })
  );
  const sessionStore = {
    getSessionRpc: vi.fn(),
  };
  const challengeStore = {
    getChallengeRpc: vi.fn(),
    storeChallengeRpc: vi.fn(),
    consumeChallengeRpc: vi.fn(),
  };
  const runtimeUsers = {
    findById: vi.fn(),
    updateProfileFields: vi.fn(async (..._args: unknown[]): Promise<boolean> => true),
    hasProfile: vi.fn(async (..._args: unknown[]): Promise<boolean> => true),
  };
  const idQueue = ['interaction_1', 'step_1', 'audit_1', 'audit_2', 'step_2', 'audit_3'];

  /**
   * The statements and the subject's statement consents (user_consent_records), standing in for
   * the ar-lib-core readers and the atomic write (those are tested in ar-lib-core). The rules a
   * decision follows are the real ones: an agreement to a version that is not the current one is
   * `document_changed`, and a decline of an agreement is a withdrawal.
   */
  type FakeStatement = {
    id: string;
    slug: string;
    category: string;
    version_id: string;
    version: string;
    required_consent_version: string | null;
    active: boolean;
  };
  type FakeStatementRecord = {
    status: 'granted' | 'denied' | 'withdrawn';
    version: string;
    expires_at: number | null;
    updated_at?: number;
  };
  const statementFake = {
    statements: new Map<string, FakeStatement>(),
    records: new Map<string, FakeStatementRecord>(),
    /** Every decision written, in order. */
    writes: [] as Array<{
      userId: string;
      statementId: string;
      decision: 'granted' | 'denied';
      version: string;
      versionId: string;
      clientId?: string;
    }>,
    reset() {
      this.statements.clear();
      this.records.clear();
      this.writes.length = 0;
    },
    seed(statement: Partial<FakeStatement> & { id: string }) {
      this.statements.set(statement.id, {
        slug: statement.id,
        category: 'terms_of_service',
        version_id: `${statement.id}_v1`,
        version: '20260701',
        required_consent_version: null,
        active: true,
        ...statement,
      });
    },
    answer(userId: string, statementId: string, record: Partial<FakeStatementRecord> = {}) {
      this.records.set(`${userId}:${statementId}`, {
        status: 'granted',
        version: '20260701',
        expires_at: null,
        ...record,
      });
    },
    record(userId: string, statementId: string) {
      return this.records.get(`${userId}:${statementId}`) ?? null;
    },
  };

  return {
    statementFake,
    resolveStatementRequirements: vi.fn(
      async (
        _db: unknown,
        _tenantId: string,
        entries: ReadonlyArray<{ statement_id: string; required: boolean }>
      ) =>
        entries.flatMap((entry, order) => {
          const statement = statementFake.statements.get(entry.statement_id);
          if (!statement || !statement.active) return [];
          return [
            {
              statement_id: statement.id,
              statement: { id: statement.id, slug: statement.slug, category: statement.category },
              current_version: {
                id: statement.version_id,
                version: statement.version,
                status: 'active',
              },
              is_required: entry.required,
              min_version: statement.required_consent_version ?? statement.version,
              display_order: order,
            },
          ];
        })
    ),
    readStatementConsentDefinition: vi.fn(
      async (_db: unknown, _tenantId: string, statementId: string) => {
        const statement = statementFake.statements.get(statementId);
        return statement
          ? {
              statement_id: statement.id,
              version_id: statement.version_id,
              version: statement.version,
              content_hash: null,
              is_active: statement.active ? 1 : 0,
              version_status: 'active',
              withdrawal_allowed: true,
              required_consent_version: statement.required_consent_version,
            }
          : null;
      }
    ),
    readStatementConsentRecord: vi.fn(
      async (_account: unknown, _tenantId: string, userId: string, statementId: string) =>
        statementFake.record(userId, statementId)
    ),
    processConsentItemDecisions: vi.fn(
      async (
        _stores: unknown,
        _tenantId: string,
        userId: string,
        decisions: Record<string, 'granted' | 'denied'>,
        evidence: { client_id?: string },
        _ipHash: string | undefined,
        targets: Record<string, { version_id: string; version: string }> = {}
      ) => {
        for (const [statementId, decision] of Object.entries(decisions)) {
          const target = targets[statementId];
          const statement = statementFake.statements.get(statementId);
          if (!statement) {
            if (target) throw new Error('document_changed');
            continue;
          }
          if (target && target.version !== statement.version) throw new Error('document_changed');
          if (decision === 'granted' && !statement.active) throw new Error('document_changed');
          const before = statementFake.record(userId, statementId);
          if (decision === 'denied' && before?.status === 'denied') continue;
          statementFake.records.set(`${userId}:${statementId}`, {
            status:
              decision === 'granted'
                ? 'granted'
                : before?.status === 'granted'
                  ? 'withdrawn'
                  : 'denied',
            version: statement.version,
            expires_at: null,
            updated_at: Date.now(),
          });
          statementFake.writes.push({
            userId,
            statementId,
            decision,
            version: statement.version,
            versionId: statement.version_id,
            clientId: evidence.client_id,
          });
        }
      }
    ),
    piiAdapter,
    publishEvent,
    coreAdapter,
    emitLog: vi.fn(
      async (
        _env: unknown,
        _input: import('@authrim/ar-lib-core/services/log-iceberg-emitter').LogIcebergRowWrite
      ) => {}
    ),
    adminAdapter,
    sessionStore,
    challengeStore,
    runtimeUsers,
    resolveRuntimeIdentityMappingBinding: vi.fn(),
    resolveOidcIdentityMappingBinding: vi.fn(),
    idQueue,
    consumeAuthorizationChallengeContinuation: vi.fn(),
    flowCompletionRedirect: vi.fn(async (..._args: unknown[]): Promise<string | null> => null),
    readAuthorizationChallengeFreshness: vi.fn(),
    getFeatureFlag: vi.fn(),
    resolveAccountCoreDataContext: vi.fn(),
    readConditionAttributes: vi.fn(),
    resolveAccountDataContextFromHono: vi.fn(async () => undefined),
    resolveCustomClaimRuntimeSourcesFromHono: vi.fn(),
    validateCustomClaimWrite: vi.fn(),
    persistCustomClaimWrite: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
});

vi.mock('@authrim/ar-lib-core/services/log-iceberg-emitter', async (original) => ({
  ...(await original<typeof import('@authrim/ar-lib-core/services/log-iceberg-emitter')>()),
  emitLogIcebergRow: mocks.emitLog,
}));
vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    createAuthContextFromHono: vi.fn(() => ({
      coreAdapter: mocks.coreAdapter,
    })),
    createAccountAuthContextFromHono: vi.fn(() => ({ coreAdapter: mocks.coreAdapter })),
    resolveStatementRequirements: mocks.resolveStatementRequirements,
    readStatementConsentDefinition: mocks.readStatementConsentDefinition,
    readStatementConsentRecord: mocks.readStatementConsentRecord,
    processConsentItemDecisions: mocks.processConsentItemDecisions,
    resolveAccountDataContextFromHono: mocks.resolveAccountDataContextFromHono,
    createPIIContextFromHono: vi.fn(() => ({ defaultPiiAdapter: mocks.piiAdapter })),
    publishEvent: mocks.publishEvent,
    CanonicalRuntimeUserStore: class {
      findById(...args: unknown[]) {
        return mocks.runtimeUsers.findById(...args);
      }
      updateProfileFields(...args: unknown[]) {
        return mocks.runtimeUsers.updateProfileFields(...args);
      }
      hasProfile(...args: unknown[]) {
        return mocks.runtimeUsers.hasProfile(...args);
      }
    },
    resolveCustomClaimRuntimeSourcesFromHono: mocks.resolveCustomClaimRuntimeSourcesFromHono,
    validateCustomClaimWrite: mocks.validateCustomClaimWrite,
    persistCustomClaimWrite: mocks.persistCustomClaimWrite,
    generateId: vi.fn(() => mocks.idQueue.shift() ?? `generated_${mocks.idQueue.length}`),
    getChallengeStoreByChallengeId: vi.fn(() => mocks.challengeStore),
    getFeatureFlag: mocks.getFeatureFlag,
    getSessionStoreBySessionId: vi.fn(() => ({ stub: mocks.sessionStore })),
    isShardedSessionId: vi.fn((id: string) => id.startsWith('sess_')),
    getLogger: vi.fn(() => ({
      module: vi.fn(() => ({
        info: mocks.info,
        warn: mocks.warn,
        error: mocks.error,
      })),
    })),
    getTenantIdFromContext: vi.fn(() => 'tenant_test'),
    resolveRuntimeIdentityMappingBinding: mocks.resolveRuntimeIdentityMappingBinding,
    resolveOidcIdentityMappingBinding: mocks.resolveOidcIdentityMappingBinding,
    resolveAccountCoreDataContext: mocks.resolveAccountCoreDataContext,
    flowConditionAttributeReader: vi.fn(
      () => (keys: string[]) => mocks.readConditionAttributes(keys) as Promise<unknown>
    ),
  };
});

vi.mock('../direct-auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../direct-auth')>();
  return {
    consumeAuthorizationChallengeContinuation: mocks.consumeAuthorizationChallengeContinuation,
    readAuthorizationChallengeFreshness: mocks.readAuthorizationChallengeFreshness,
    isProofOlderThanChallengeRequirement: actual.isProofOlderThanChallengeRequirement,
    reauthProofFromRecord: actual.reauthProofFromRecord,
  };
});

vi.mock('../registration-policy-gate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../registration-policy-gate')>();
  return { ...actual, flowCompletionRedirect: mocks.flowCompletionRedirect };
});

type RuntimeContext = Context<{ Bindings: Env }>;

const runtime: FlowRuntimeContract = {
  flow_kind: 'login',
  ui: {
    steps: [
      {
        id: 'entry:step',
        source_node_id: 'entry',
        component: 'interaction_context',
        render: false,
      },
      {
        id: 'auth:step',
        source_node_id: 'auth',
        component: 'authentication_method_selector',
        render: true,
      },
      {
        id: 'complete:step',
        source_node_id: 'complete',
        component: 'completion',
        render: true,
      },
    ],
  },
};

const branchingRuntime: FlowRuntimeContract = {
  flow_kind: 'login',
  ui: {
    steps: [
      {
        id: 'entry:step',
        source_node_id: 'entry',
        component: 'interaction_context',
        render: false,
      },
      {
        id: 'auth:step',
        source_node_id: 'auth',
        component: 'authentication_method_selector',
        render: true,
      },
      {
        id: 'consent:step',
        source_node_id: 'consent',
        component: 'consent_policy',
        render: true,
      },
      {
        id: 'complete:step',
        source_node_id: 'complete',
        component: 'completion',
        render: true,
      },
    ],
  },
};

const consentRuntime: FlowRuntimeContract = {
  flow_kind: 'login',
  ui: {
    steps: [
      {
        id: 'consent:step',
        source_node_id: 'consent',
        component: 'consent_policy',
        render: true,
        config: {
          statements: [{ statement_id: 'statement_terms', required: true }],
        },
      },
      {
        id: 'complete:step',
        source_node_id: 'complete',
        component: 'completion',
        render: true,
      },
    ],
  },
};

const oidcCompletionRuntime: FlowRuntimeContract = {
  flow_kind: 'login',
  ui: {
    steps: [
      {
        id: 'entry:step',
        source_node_id: 'entry',
        component: 'interaction_context',
        render: false,
      },
      {
        id: 'complete:step',
        source_node_id: 'complete',
        component: 'completion',
        render: true,
        config: {
          completion_block: {
            id: 'oidc-authorization-completion',
            protocol: 'oidc',
            purpose: 'authorization',
            role: 'output',
          },
        },
      },
    ],
  },
};

const screenRuntime: FlowRuntimeContract = {
  flow_kind: 'registration',
  ui: {
    steps: [
      {
        id: 'profile:step',
        source_node_id: 'profile',
        component: 'screen',
        render: true,
        config: {
          screen_ref: 'registration',
        },
      },
    ],
  },
};

const authScreenConsentRuntime: FlowRuntimeContract = {
  flow_kind: 'login',
  ui: {
    steps: [
      {
        id: 'auth:step',
        source_node_id: 'auth',
        component: 'authentication_method_selector',
        render: true,
        config: {
          authentication_profile_ref: 'default',
          screen_ref: 'login',
          statements: [{ statement_id: 'statement_login_terms', required: true }],
        },
      },
    ],
  },
};

const oidcAuthCompletionRuntime: FlowRuntimeContract = {
  flow_kind: 'login',
  ui: {
    steps: [
      {
        id: 'auth:step',
        source_node_id: 'auth',
        component: 'authentication_method_selector',
        render: true,
      },
      {
        id: 'complete:step',
        source_node_id: 'complete',
        component: 'completion',
        render: true,
        config: {
          completion_block: {
            id: 'oidc-authorization-completion',
            protocol: 'oidc',
            purpose: 'authorization',
            role: 'output',
          },
        },
      },
    ],
  },
};

const implicitAccountActionRuntime: FlowRuntimeContract = {
  flow_kind: 'registration',
  ui: {
    steps: [
      {
        id: 'auth:step',
        source_node_id: 'auth',
        component: 'registration_method_selector',
        render: true,
      },
      {
        id: 'account-create:step',
        source_node_id: 'account-create',
        component: 'account_action',
        render: true,
        config: {
          ui_kind: 'account_action',
        },
      },
      {
        id: 'complete:step',
        source_node_id: 'complete',
        component: 'completion',
        render: true,
        config: {
          completion_block: {
            id: 'oidc-registration-completion',
            protocol: 'oidc',
            purpose: 'registration',
            role: 'output',
          },
        },
      },
    ],
  },
};

const implicitAccountActionEditor = {
  nodes: [
    { id: 'auth', type: 'registration' },
    { id: 'account-create', type: 'account_action' },
    { id: 'complete', type: 'complete' },
  ],
  edges: [
    { id: 'edge_auth_account', source: 'auth', target: 'account-create', source_handle: 'passkey' },
    {
      id: 'edge_account_complete',
      source: 'account-create',
      target: 'complete',
      source_handle: 'completed',
    },
  ],
};

const branchingEditor = {
  nodes: [
    { id: 'entry', type: 'entry' },
    { id: 'auth', type: 'authentication' },
    { id: 'consent', type: 'consent' },
    { id: 'complete', type: 'complete' },
  ],
  edges: [
    { id: 'edge_entry_auth', source: 'entry', target: 'auth', source_handle: 'next' },
    { id: 'edge_auth_consent', source: 'auth', target: 'consent', source_handle: 'mail_otp' },
    { id: 'edge_auth_complete', source: 'auth', target: 'complete', source_handle: 'passkey' },
  ],
};

const acceptedConsentRuntime: FlowRuntimeContract = {
  flow_kind: 'login',
  ui: {
    steps: [
      {
        id: 'auth:step',
        source_node_id: 'auth',
        component: 'authentication_method_selector',
        render: true,
      },
      {
        id: 'consent:step',
        source_node_id: 'consent',
        component: 'consent_policy',
        render: true,
        config: {
          statements: [{ statement_id: 'statement_terms', required: true }],
        },
      },
      {
        id: 'complete:step',
        source_node_id: 'complete',
        component: 'completion',
        render: true,
      },
    ],
  },
};

const acceptedConsentEditor = {
  nodes: [
    { id: 'auth', type: 'authentication' },
    { id: 'consent', type: 'consent' },
    { id: 'complete', type: 'complete' },
  ],
  edges: [
    { id: 'edge_auth_consent', source: 'auth', target: 'consent', source_handle: 'passkey' },
    { id: 'edge_consent_complete', source: 'consent', target: 'complete' },
  ],
};

const sessionCheckRuntime: FlowRuntimeContract = {
  flow_kind: 'login',
  ui: {
    steps: [
      {
        id: 'entry:step',
        source_node_id: 'entry',
        component: 'interaction_context',
        render: false,
      },
      {
        id: 'session-check:step',
        source_node_id: 'session-check',
        component: 'session_check',
        render: false,
      },
      {
        id: 'auth:step',
        source_node_id: 'auth',
        component: 'authentication_method_selector',
        render: true,
      },
      {
        id: 'complete:step',
        source_node_id: 'complete',
        component: 'completion',
        render: true,
      },
    ],
  },
};

const emailVerificationRuntime: FlowRuntimeContract = {
  flow_kind: 'login',
  ui: {
    steps: [
      {
        id: 'entry:step',
        source_node_id: 'entry',
        component: 'interaction_context',
        render: false,
      },
      {
        id: 'email-verify:step',
        source_node_id: 'email-verify',
        component: 'email_verification',
        render: false,
      },
      {
        id: 'auth:step',
        source_node_id: 'auth',
        component: 'authentication_method_selector',
        render: true,
      },
    ],
  },
};

const explicitEmailVerificationRuntime: FlowRuntimeContract = {
  flow_kind: 'login',
  ui: {
    steps: [
      {
        id: 'auth:step',
        source_node_id: 'auth',
        component: 'authentication_method_selector',
        render: true,
      },
      {
        id: 'email-verify:step',
        source_node_id: 'email-verify',
        component: 'email_verification',
        render: false,
      },
      {
        id: 'complete:step',
        source_node_id: 'complete',
        component: 'completion',
        render: true,
      },
    ],
  },
};

const explicitEmailVerificationEditor = {
  nodes: [
    { id: 'auth', type: 'authentication' },
    { id: 'email-verify', type: 'email_verification' },
    { id: 'complete', type: 'complete' },
  ],
  edges: [
    {
      id: 'edge_auth_email_verify',
      source: 'auth',
      target: 'email-verify',
      source_handle: 'mail_otp',
    },
    {
      id: 'edge_email_verify_complete',
      source: 'email-verify',
      target: 'complete',
      source_handle: 'verified',
    },
  ],
};

const sessionCheckEditor = {
  nodes: [
    { id: 'entry', type: 'entry' },
    { id: 'session-check', type: 'session_check' },
    { id: 'auth', type: 'authentication' },
    { id: 'complete', type: 'complete' },
  ],
  edges: [
    { id: 'edge_entry_session', source: 'entry', target: 'session-check', source_handle: 'next' },
    {
      id: 'edge_session_complete',
      source: 'session-check',
      target: 'complete',
      source_handle: 'continue',
    },
    {
      id: 'edge_session_auth',
      source: 'session-check',
      target: 'auth',
      source_handle: 'authenticate',
    },
  ],
};

const mixedProtocolCompletionRuntime: FlowRuntimeContract = {
  flow_kind: 'login',
  ui: {
    steps: [
      {
        id: 'session-check:step',
        source_node_id: 'session-check',
        component: 'session_check',
        render: false,
      },
      {
        id: 'saml-complete:step',
        source_node_id: 'saml-complete',
        component: 'completion',
        render: true,
        config: {
          completion_block: {
            id: 'saml-attribute-release-completion',
            protocol: 'saml',
            purpose: 'attribute_release',
            role: 'output',
          },
        },
      },
      {
        id: 'oidc-complete:step',
        source_node_id: 'oidc-complete',
        component: 'completion',
        render: true,
        config: {
          completion_block: {
            id: 'oidc-authorization-completion',
            protocol: 'oidc',
            purpose: 'authorization',
            role: 'output',
          },
        },
      },
    ],
  },
};

const mixedProtocolCompletionEditor = {
  nodes: [
    { id: 'session-check', type: 'session_check' },
    { id: 'saml-complete', type: 'complete' },
    { id: 'oidc-complete', type: 'complete' },
  ],
  edges: [
    {
      id: 'edge_session_saml_complete',
      source: 'session-check',
      target: 'saml-complete',
      source_handle: 'continue',
    },
    {
      id: 'edge_session_oidc_complete',
      source: 'session-check',
      target: 'oidc-complete',
      source_handle: 'continue',
    },
  ],
};

const protocolBranchRuntime: FlowRuntimeContract = {
  flow_kind: 'login',
  ui: {
    steps: [
      {
        id: 'entry:step',
        source_node_id: 'entry',
        component: 'interaction_context',
        render: false,
      },
      {
        id: 'protocol-condition:step',
        source_node_id: 'protocol-condition',
        component: 'condition',
        render: false,
        config: {
          conditions: {
            rows: [
              {
                id: 'saml',
                condition: { type: 'protocol', value: 'saml' },
                output_handle: 'saml',
              },
              {
                id: 'oidc',
                condition: { type: 'protocol', value: 'oidc' },
                output_handle: 'oidc',
              },
            ],
            otherwise: { terminal_error: { error: 'unsupported_protocol' } },
          },
        },
      },
      ...mixedProtocolCompletionRuntime.ui.steps.filter(
        (step) => step.source_node_id !== 'session-check'
      ),
    ],
  },
};

const protocolBranchEditor = {
  nodes: [
    { id: 'entry', type: 'entry' },
    { id: 'protocol-condition', type: 'condition' },
    { id: 'saml-complete', type: 'complete' },
    { id: 'oidc-complete', type: 'complete' },
  ],
  edges: [
    {
      id: 'entry-condition',
      source: 'entry',
      source_handle: 'next',
      target: 'protocol-condition',
    },
    {
      id: 'condition-saml',
      source: 'protocol-condition',
      source_handle: 'saml',
      target: 'saml-complete',
    },
    {
      id: 'condition-oidc',
      source: 'protocol-condition',
      source_handle: 'oidc',
      target: 'oidc-complete',
    },
  ],
};

const conditionRuntime: FlowRuntimeContract = {
  flow_kind: 'login',
  ui: {
    steps: [
      {
        id: 'entry:step',
        source_node_id: 'entry',
        component: 'interaction_context',
        render: false,
      },
      {
        id: 'scope-condition:step',
        source_node_id: 'scope-condition',
        component: 'condition',
        render: false,
        config: {
          conditions: {
            rows: [
              {
                id: 'profile-scope',
                label: 'Profile scope requested',
                condition: { type: 'requested_scope', value: 'profile' },
                output_handle: 'needs_consent',
              },
            ],
            otherwise: { output_handle: 'skip_consent' },
          },
        },
      },
      {
        id: 'consent:step',
        source_node_id: 'consent',
        component: 'consent_policy',
        render: true,
      },
      {
        id: 'complete:step',
        source_node_id: 'complete',
        component: 'completion',
        render: true,
      },
    ],
  },
};

/** A condition on the user's roles: admins go to consent, others skip it. */
const roleConditionRuntime: FlowRuntimeContract = {
  ...conditionRuntime,
  ui: {
    steps: conditionRuntime.ui.steps.map((step) =>
      step.component === 'condition'
        ? {
            ...step,
            config: {
              conditions: {
                rows: [
                  {
                    id: 'admin-role',
                    condition: { type: 'user.role', value: 'admin' },
                    output_handle: 'needs_consent',
                  },
                ],
                otherwise: { output_handle: 'skip_consent' },
              },
            },
          }
        : step
    ),
  },
};

/** A condition on a user attribute: someone not from JP goes to consent, others skip it. */
const attributeConditionRuntime: FlowRuntimeContract = {
  ...conditionRuntime,
  ui: {
    steps: conditionRuntime.ui.steps.map((step) =>
      step.component === 'condition'
        ? {
            ...step,
            config: {
              conditions: {
                rows: [
                  {
                    id: 'abroad',
                    condition: {
                      type: 'user.attribute',
                      attribute: 'nationality',
                      operator: 'ne',
                      value: 'JP',
                    },
                    output_handle: 'needs_consent',
                  },
                ],
                otherwise: { output_handle: 'skip_consent' },
              },
            },
          }
        : step
    ),
  },
};

const conditionEditor = {
  nodes: [
    { id: 'entry', type: 'entry' },
    { id: 'scope-condition', type: 'condition' },
    { id: 'consent', type: 'consent' },
    { id: 'complete', type: 'complete' },
  ],
  edges: [
    {
      id: 'edge_entry_condition',
      source: 'entry',
      target: 'scope-condition',
      source_handle: 'next',
    },
    {
      id: 'edge_condition_consent',
      source: 'scope-condition',
      target: 'consent',
      source_handle: 'needs_consent',
    },
    {
      id: 'edge_condition_complete',
      source: 'scope-condition',
      target: 'complete',
      source_handle: 'skip_consent',
    },
  ],
};

function createContext(input: {
  body?: Record<string, unknown>;
  env?: Partial<Env> & { FLOW_RUNTIME_HMAC_SECRET?: string; ENABLE_LOGIN_RUNTIME_FLOW?: string };
  headers?: Record<string, string>;
  params?: Record<string, string>;
  url?: string;
}): RuntimeContext {
  const request = {
    json: vi.fn(async () => input.body ?? {}),
    param: vi.fn((name: string) => input.params?.[name] ?? ''),
    header: vi.fn((name: string) => input.headers?.[name] ?? input.headers?.[name.toLowerCase()]),
    url: input.url ?? 'https://first.test.authrim.com/api/v1/login/interactions/start',
  };

  return {
    req: request,
    env: {
      ENABLE_LOGIN_RUNTIME_FLOW: 'true',
      FLOW_RUNTIME_HMAC_SECRET: 'flow-runtime-secret',
      ...input.env,
    } as Env,
    json: (payload: unknown, status = 200) =>
      new Response(JSON.stringify(payload), {
        status,
        headers: { 'Content-Type': 'application/json' },
      }),
    header: vi.fn(),
  } as unknown as RuntimeContext;
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const data: unknown = await response.json();
  return data && typeof data === 'object' && !Array.isArray(data)
    ? (data as Record<string, unknown>)
    : {};
}

/** The statements run in the interaction's batches since the last reset. */
const txExecuteCalls: Array<[string, unknown[] | undefined]> = [];

/**
 * The selection and reading of the Mapping Set the app is bound to (tested in ar-lib-core): an app
 * that names a Mapping Set is bound to it, with `destination_oidc_1` as its Destination Profile,
 * and one that names none is bound to nothing.
 */
function oidcResolution(setId: string | null, destinationProfileId = 'destination_oidc_1') {
  const chain = [
    { tier: 'client', state: setId ? 'set' : 'unset' },
    { tier: 'tenant_default', state: 'unset' },
    { tier: 'platform_default', state: 'unset' },
  ];
  return setId
    ? {
        selection: { kind: 'bound', tier: 'client', setId, chain },
        binding: {
          fieldMappingSetId: setId,
          destinationProfileId,
          destinationProfileIds: [destinationProfileId],
        },
      }
    : { selection: { kind: 'none', reason: 'no_default', chain }, binding: null };
}

/** The selection's reading of the app's own choice is the real one: what it rejects fails here too. */
function failIfNotAChoice(clientSelector: unknown): void {
  const choice = readClientIdentityMappingChoice(clientSelector);
  if (choice.kind === 'invalid') {
    throw new IdentityMappingSelectionError(
      'client_selector_invalid',
      'client',
      undefined,
      choice.reason
    );
  }
}

function namedSetId(clientSelector: unknown): string | null {
  try {
    const value =
      typeof clientSelector === 'string' ? JSON.parse(clientSelector) : (clientSelector ?? {});
    return typeof value?.fieldMappingSetId === 'string' ? value.fieldMappingSetId : null;
  } catch {
    return null;
  }
}

function resetAdapter() {
  vi.clearAllMocks();
  mocks.statementFake.reset();
  mocks.resolveOidcIdentityMappingBinding.mockReset();
  mocks.resolveOidcIdentityMappingBinding.mockImplementation(
    async (input: { clientSelector: unknown }) => {
      failIfNotAChoice(input.clientSelector);
      return oidcResolution(namedSetId(input.clientSelector));
    }
  );
  txExecuteCalls.length = 0;
  mocks.coreAdapter.query.mockReset();
  mocks.coreAdapter.queryOne.mockReset();
  mocks.coreAdapter.execute.mockReset();
  mocks.coreAdapter.transaction.mockReset();
  mocks.coreAdapter.batch.mockReset();
  mocks.coreAdapter.isHealthy.mockReset();
  mocks.coreAdapter.getType.mockReset();
  mocks.coreAdapter.close.mockReset();
  mocks.adminAdapter.query.mockReset();
  mocks.adminAdapter.queryOne.mockReset();
  mocks.adminAdapter.execute.mockReset();
  mocks.sessionStore.getSessionRpc.mockReset();
  mocks.challengeStore.getChallengeRpc.mockReset();
  mocks.challengeStore.storeChallengeRpc.mockReset();
  mocks.challengeStore.consumeChallengeRpc.mockReset();
  mocks.runtimeUsers.findById.mockReset();
  mocks.runtimeUsers.updateProfileFields.mockReset().mockResolvedValue(true);
  mocks.runtimeUsers.hasProfile.mockReset().mockResolvedValue(true);
  mocks.piiAdapter.execute.mockReset().mockResolvedValue({ rowsAffected: 1 });
  mocks.publishEvent.mockReset().mockResolvedValue({ success: true });
  mocks.resolveCustomClaimRuntimeSourcesFromHono.mockReset().mockResolvedValue({
    schemaDb: mocks.coreAdapter,
    nonPiiDb: mocks.coreAdapter,
    piiDb: mocks.coreAdapter,
  });
  mocks.validateCustomClaimWrite
    .mockReset()
    .mockImplementation(async (input: { submitted: Record<string, unknown> }) => ({
      ok: true,
      schemas: [],
      nonPiiValues: input.submitted,
      piiValues: {},
      nonPiiKeysToDelete: [],
      piiKeysToDelete: [],
    }));
  mocks.persistCustomClaimWrite.mockReset().mockResolvedValue(undefined);
  mocks.resolveAccountDataContextFromHono.mockReset().mockResolvedValue(undefined);
  mocks.consumeAuthorizationChallengeContinuation.mockReset();
  mocks.readAuthorizationChallengeFreshness.mockReset();
  mocks.readAuthorizationChallengeFreshness.mockResolvedValue(null);
  // No account unless a test gives one (a user without an account has no roles).
  mocks.resolveAccountCoreDataContext.mockReset();
  mocks.resolveAccountCoreDataContext.mockRejectedValue(new Error('account_data_route_not_found'));
  mocks.readConditionAttributes.mockReset();
  clearLoginRuntimeFlowVersionCacheForTests();
  mocks.idQueue.splice(
    0,
    mocks.idQueue.length,
    'interaction_1',
    'step_1',
    'audit_1',
    'audit_2',
    'step_2',
    'audit_3'
  );
  mocks.coreAdapter.getType.mockReturnValue('mock');
  mocks.coreAdapter.transaction.mockImplementation(
    async (fn: (tx: DatabaseAdapter) => Promise<unknown>) => {
      const tx = {
        execute: vi.fn(async (sql: string, params?: unknown[]) => {
          txExecuteCalls.push([sql, params]);
          return { success: true, rowsAffected: 1 };
        }),
      } as unknown as DatabaseAdapter;
      return fn(tx);
    }
  );
  // The interaction's writes go in one batch (atomic, one round trip).
  mocks.coreAdapter.batch.mockImplementation(
    async (statements: Array<{ sql: string; params?: unknown[] }>) =>
      statements.map((statement) => {
        txExecuteCalls.push([statement.sql, statement.params]);
        return { success: true, rowsAffected: 1 };
      })
  );
  mocks.coreAdapter.query.mockResolvedValue([]);
  mocks.coreAdapter.execute.mockResolvedValue({ success: true, rowsAffected: 1 });
  mocks.getFeatureFlag.mockImplementation((_key: string, env: Env) => {
    return (
      (env as Env & { ENABLE_LOGIN_RUNTIME_FLOW?: string }).ENABLE_LOGIN_RUNTIME_FLOW === 'true'
    );
  });
}

function mockStartQueries(
  runtimeSnapshot: FlowRuntimeContract = runtime,
  editorSnapshot: Record<string, unknown> | null = null
) {
  mocks.coreAdapter.queryOne
    .mockResolvedValueOnce({
      flow_id: 'flow_login',
      target_type: 'tenant',
      target_id: null,
      flow_kind: 'login',
      published_version_id: 'fv_1',
    })
    .mockResolvedValueOnce({
      id: 'fv_1',
      flow_id: 'flow_login',
      schema_version: 'authrim.login_ui.contract.v1',
      runtime_snapshot_json: JSON.stringify(runtimeSnapshot),
      editor_snapshot_json: editorSnapshot ? JSON.stringify(editorSnapshot) : null,
      published_at: 1782770000,
    });
}

function mockSubmitQueries(input: {
  state?: string;
  expiresAt: number;
  contractHash: string;
  signature: string;
  currentNodeId?: string;
  currentStepId?: string;
  stepState?: string;
  runtimeSnapshot?: FlowRuntimeContract;
  editorSnapshot?: Record<string, unknown> | null;
  context?: Record<string, unknown>;
  clientId?: string | null;
  samlSpId?: string | null;
  userId?: string | null;
  extraSteps?: Array<Record<string, unknown>>;
}) {
  const currentNodeId = input.currentNodeId ?? 'entry';
  const currentStepId = input.currentStepId ?? 'entry:step';
  mocks.coreAdapter.queryOne
    .mockResolvedValueOnce({
      id: 'interaction_1',
      flow_id: 'flow_login',
      flow_version_id: 'fv_1',
      user_id: input.userId ?? null,
      client_id: input.clientId ?? null,
      saml_sp_id: input.samlSpId ?? null,
      state: input.state ?? 'active',
      current_node_id: currentNodeId,
      current_step_id: currentStepId,
      context_json: JSON.stringify({
        protocol: 'oidc',
        target_type: 'tenant',
        target_id: null,
        client_id: null,
        saml_sp_id: null,
        requested_scope: ['openid', 'profile'],
        locale: 'en',
        ...input.context,
      }),
      contract_hash: input.contractHash,
      signature: input.signature,
      expires_at: input.expiresAt,
    })
    .mockResolvedValueOnce({
      steps_json: JSON.stringify([
        ...(input.extraSteps ?? []),
        {
          id: 'step_1',
          node_id: currentNodeId,
          step_id: currentStepId,
          state: input.stepState ?? 'pending',
          selected_handle: null,
          state_json: null,
          created_at: 2,
          updated_at: 2,
        },
      ]),
    })
    .mockResolvedValueOnce({
      id: 'fv_1',
      flow_id: 'flow_login',
      schema_version: 'authrim.login_ui.contract.v1',
      runtime_snapshot_json: JSON.stringify(input.runtimeSnapshot ?? runtime),
      editor_snapshot_json:
        input.editorSnapshot === undefined ? null : JSON.stringify(input.editorSnapshot),
      published_at: 1782770000,
    });
}

async function startInteraction(
  body: Record<string, unknown> = { flow_kind: 'login' },
  runtimeSnapshot: FlowRuntimeContract = runtime,
  editorSnapshot: Record<string, unknown> | null = null
) {
  if (typeof body.authorization_challenge_id === 'string') {
    mocks.challengeStore.getChallengeRpc.mockResolvedValueOnce({
      id: body.authorization_challenge_id,
      tenantId: 'tenant_test',
      type: 'login',
      userId: 'anonymous',
      challenge: body.authorization_challenge_id,
      metadata: {
        client_id: body.client_id,
      },
      createdAt: Date.now(),
      expiresAt: Date.now() + 600_000,
      consumed: false,
    });
  }
  mockStartQueries(runtimeSnapshot, editorSnapshot);
  const response = await loginRuntimeInteractionStartHandler(createContext({ body }));
  const data = await readJson(response);
  return { response, data };
}

describe('LoginUI runtime Flow handlers', () => {
  beforeEach(() => {
    resetAdapter();
  });

  it('keeps only the hash of a SAML login nonce, and refuses one of the wrong form', async () => {
    const nonce = 'n'.repeat(43);
    const { response } = await startInteraction({
      flow_kind: 'login',
      saml_request_id: 'req_1',
      saml_login_nonce: nonce,
    });
    expect(response.status).toBe(200);
    const written = JSON.stringify(txExecuteCalls);
    expect(written).toContain('saml_login_nonce_hash');
    expect(written).not.toContain(nonce);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(nonce));
    expect(written).toContain(
      Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
    );

    resetAdapter();
    const bad = await startInteraction({
      flow_kind: 'login',
      saml_request_id: 'req_1',
      saml_login_nonce: 'short',
    });
    expect(bad.response.status).toBe(400);
  });

  it('never coerces VC server-side flow kinds into a login flow', async () => {
    const response = await loginRuntimeInteractionStartHandler(
      createContext({ body: { flow_kind: 'credential_issuance' } })
    );
    const data = await readJson(response);
    expect(response.status).toBe(400);
    expect(data.error).toBe('unsupported_flow_kind');
    expect(mocks.coreAdapter.queryOne).not.toHaveBeenCalled();
    expect(mocks.coreAdapter.batch).not.toHaveBeenCalled();
  });

  it('creates an interaction from the tenant default published Flow assignment', async () => {
    const { response, data } = await startInteraction();

    expect(response.status).toBe(200);
    expect(data.schema_version).toBe('authrim.login_ui.contract.v1');
    expect(data.resumed).toBe(false);
    expect(data.contract_hash).toEqual(expect.any(String));
    expect(data.signature).toEqual(expect.any(String));
    expect(data.interaction).toMatchObject({
      current_node_id: 'auth',
      current_step_id: 'auth:step',
    });
    expect(mocks.coreAdapter.batch).toHaveBeenCalledTimes(2);
  });

  it.each([
    {
      protocol: 'oidc',
      body: { flow_kind: 'login', client_id: 'client_1' },
      expectedStep: 'oidc-complete',
    },
    {
      protocol: 'saml',
      body: { flow_kind: 'login', saml_sp_id: 'saml_sp_1' },
      expectedStep: 'saml-complete',
    },
  ])(
    'routes a $protocol request through the matching protocol branch',
    async ({ body, expectedStep }) => {
      const { response, data } = await startInteraction(
        body,
        protocolBranchRuntime,
        protocolBranchEditor
      );

      expect(response.status).toBe(200);
      expect(data.interaction).toMatchObject({
        current_node_id: expectedStep,
        current_step_id: `${expectedStep}:step`,
      });
    }
  );

  it('rejects an authorization challenge bound to a different OIDC client', async () => {
    mocks.challengeStore.getChallengeRpc.mockResolvedValueOnce({
      id: 'login_challenge_1',
      tenantId: 'tenant_test',
      type: 'login',
      userId: 'anonymous',
      challenge: 'login_challenge_1',
      metadata: {
        client_id: 'client_2',
      },
      createdAt: Date.now(),
      expiresAt: Date.now() + 600_000,
      consumed: false,
    });

    const response = await loginRuntimeInteractionStartHandler(
      createContext({
        body: {
          flow_kind: 'login',
          client_id: 'client_1',
          authorization_challenge_id: 'login_challenge_1',
        },
      })
    );
    const data = await readJson(response);

    expect(response.status).toBe(403);
    expect(data.error).toBe('authorization_challenge_mismatch');
    expect(data.error_code).toBe('AR_FLOW_AUTH_CHALLENGE_MISMATCH');
    expect(mocks.coreAdapter.queryOne).not.toHaveBeenCalled();
    expect(mocks.coreAdapter.batch).not.toHaveBeenCalled();
  });

  it('rejects a missing authorization challenge before creating a runtime interaction', async () => {
    mocks.challengeStore.getChallengeRpc.mockResolvedValueOnce(null);

    const response = await loginRuntimeInteractionStartHandler(
      createContext({
        body: {
          flow_kind: 'login',
          client_id: 'client_1',
          authorization_challenge_id: 'login_challenge_1',
        },
      })
    );
    const data = await readJson(response);

    expect(response.status).toBe(400);
    expect(data.error).toBe('authorization_request_expired');
    expect(data.error_code).toBe('AR_FLOW_AUTH_REQUEST_EXPIRED');
    expect(mocks.coreAdapter.queryOne).not.toHaveBeenCalled();
    expect(mocks.coreAdapter.batch).not.toHaveBeenCalled();
  });

  it('includes bridge external IdP providers in authentication runtime handles', async () => {
    const externalIdp = {
      fetch: vi.fn(async () => {
        return new Response(
          JSON.stringify({
            providers: [
              {
                id: 'c86b7c28-7351-4587-a155-b578fa133702',
                slug: 'samplesauth0',
                name: 'samples.auth0',
                enabled: true,
              },
              {
                id: 'disabled-provider',
                slug: 'disabled',
                name: 'Disabled',
                enabled: false,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }),
    };
    mockStartQueries();

    const response = await loginRuntimeInteractionStartHandler(
      createContext({
        body: { flow_kind: 'login' },
        env: { EXTERNAL_IDP: externalIdp as unknown as Fetcher },
        headers: { Host: 'first.test.authrim.com', 'X-Forwarded-Proto': 'https' },
      })
    );
    const data = await readJson(response);
    const runtimeData = data.contract as FlowRuntimeContract;
    const authStep = runtimeData.ui.steps.find((step) => step.id === 'auth:step');
    const outputHandles = (authStep?.config as Record<string, unknown> | undefined)?.output_handles;

    expect(response.status).toBe(200);
    expect(outputHandles).toContain('samplesauth0');
    expect(outputHandles).not.toContain('disabled');
    expect(externalIdp.fetch).toHaveBeenCalledWith(
      'https://external-idp/api/external/providers',
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({
          Accept: 'application/json',
          'X-Tenant-Id': 'tenant_test',
          'X-Authrim-Forwarded-Host': 'first.test.authrim.com',
          'X-Forwarded-Host': 'first.test.authrim.com',
          'X-Forwarded-Proto': 'https',
        }),
      })
    );
  });

  it('auto-advances hidden session check steps during interaction start', async () => {
    const { response, data } = await startInteraction(
      { flow_kind: 'login' },
      sessionCheckRuntime,
      sessionCheckEditor
    );

    expect(response.status).toBe(200);
    expect(data.interaction).toMatchObject({
      current_node_id: 'auth',
      current_step_id: 'auth:step',
    });
    expect(mocks.coreAdapter.batch).toHaveBeenCalledTimes(2);
  });

  it('uses the active-session branch while auto-advancing session check during start', async () => {
    mockStartQueries(sessionCheckRuntime, sessionCheckEditor);
    mocks.sessionStore.getSessionRpc.mockResolvedValueOnce({
      userId: 'user_1',
      expiresAt: Date.now() + 60_000,
      createdAt: 1_700_000_000_000,
      data: { authTime: 1_700_000_123 },
    });

    const response = await loginRuntimeInteractionStartHandler(
      createContext({
        body: { flow_kind: 'login' },
        headers: { Cookie: 'authrim_session=sess_runtime_1' },
      })
    );
    const data = await readJson(response);

    expect(response.status).toBe(200);
    expect(data.interaction).toMatchObject({
      current_node_id: 'complete',
      current_step_id: 'complete:step',
    });
    expect(mocks.sessionStore.getSessionRpc).toHaveBeenCalledWith('sess_runtime_1');
  });

  it('evaluates hidden condition steps during interaction start', async () => {
    const { response, data } = await startInteraction(
      { flow_kind: 'login', requested_scope: 'openid profile' },
      conditionRuntime,
      conditionEditor
    );

    expect(response.status).toBe(200);
    expect(data.interaction).toMatchObject({
      current_node_id: 'consent',
      current_step_id: 'consent:step',
    });
  });

  it('does not auto-advance email verification steps without the verified handle', async () => {
    const { response, data } = await startInteraction(
      { flow_kind: 'login' },
      emailVerificationRuntime
    );

    expect(response.status).toBe(200);
    expect(data.interaction).toMatchObject({
      current_node_id: 'email-verify',
      current_step_id: 'email-verify:step',
    });
  });

  it('creates an EVP nonce only for a mail-OTP branch with explicit email verification', async () => {
    const { data: startData } = await startInteraction(
      { flow_kind: 'login' },
      explicitEmailVerificationRuntime,
      explicitEmailVerificationEditor
    );
    const interaction = startData.interaction as Record<string, unknown>;
    resetAdapter();
    mocks.coreAdapter.queryOne
      .mockResolvedValueOnce({
        id: 'interaction_1',
        flow_id: 'flow_login',
        flow_version_id: 'fv_1',
        user_id: null,
        client_id: null,
        saml_sp_id: null,
        state: 'active',
        current_node_id: 'auth',
        current_step_id: 'auth:step',
        context_json: JSON.stringify({
          protocol: 'oidc',
          target_type: 'tenant',
          target_id: null,
          requested_scope: ['openid'],
          locale: 'en',
        }),
        contract_hash: startData.contract_hash,
        signature: startData.signature,
        expires_at: interaction.expires_at,
      })
      .mockResolvedValueOnce({
        id: 'fv_1',
        flow_id: 'flow_login',
        schema_version: 'authrim.login_ui.contract.v1',
        runtime_snapshot_json: JSON.stringify(explicitEmailVerificationRuntime),
        editor_snapshot_json: JSON.stringify(explicitEmailVerificationEditor),
        published_at: 1782770000,
      });

    const response = await loginRuntimeEmailVerificationChallengeHandler(
      createContext({
        params: { interaction_id: 'interaction_1' },
        url: 'https://api.example.com/api/v1/login/interactions/interaction_1/email-verification/challenge',
        headers: { origin: 'https://login.example.com' },
        body: {
          step_id: 'auth:step',
          contract_hash: startData.contract_hash,
          signature: startData.signature,
        },
      })
    );
    const data = await readJson(response);

    expect(response.status).toBe(200);
    expect(data).toMatchObject({
      available: true,
      interaction_id: 'interaction_1',
      step_id: 'auth:step',
      expires_in: expect.any(Number),
      nonce: expect.any(String),
      challenge_id: expect.any(String),
    });
    expect(mocks.challengeStore.storeChallengeRpc).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant_test',
        type: 'email_verification_protocol',
        challenge: data.nonce,
        metadata: expect.objectContaining({
          interaction_id: 'interaction_1',
          source_step_id: 'auth:step',
          verification_step_id: 'email-verify:step',
          expected_origin: 'https://login.example.com',
          contract_hash: startData.contract_hash,
        }),
      })
    );
  });

  it('does not create an EVP nonce when the Flow has no explicit email-verification step', async () => {
    const { data: startData } = await startInteraction();
    const interaction = startData.interaction as Record<string, unknown>;
    resetAdapter();
    mocks.coreAdapter.queryOne
      .mockResolvedValueOnce({
        id: 'interaction_1',
        flow_id: 'flow_login',
        flow_version_id: 'fv_1',
        user_id: null,
        client_id: null,
        saml_sp_id: null,
        state: 'active',
        current_node_id: 'auth',
        current_step_id: 'auth:step',
        context_json: JSON.stringify({
          protocol: 'oidc',
          target_type: 'tenant',
          target_id: null,
          requested_scope: ['openid'],
          locale: 'en',
        }),
        contract_hash: startData.contract_hash,
        signature: startData.signature,
        expires_at: interaction.expires_at,
      })
      .mockResolvedValueOnce({
        id: 'fv_1',
        flow_id: 'flow_login',
        schema_version: 'authrim.login_ui.contract.v1',
        runtime_snapshot_json: JSON.stringify(runtime),
        editor_snapshot_json: null,
        published_at: 1782770000,
      })
      .mockResolvedValueOnce({
        steps_json: JSON.stringify([
          {
            id: 'visit_1',
            node_id: interaction.current_node_id,
            step_id: interaction.current_step_id,
            state: 'waiting_input',
            selected_handle: null,
            state_json: null,
            created_at: 1,
            updated_at: 1,
          },
        ]),
      });

    const response = await loginRuntimeEmailVerificationChallengeHandler(
      createContext({
        params: { interaction_id: 'interaction_1' },
        body: {
          step_id: 'auth:step',
          contract_hash: startData.contract_hash,
          signature: startData.signature,
        },
      })
    );

    await expect(response.json()).resolves.toEqual({ available: false });
    expect(mocks.challengeStore.storeChallengeRpc).not.toHaveBeenCalled();
  });

  it('rejects a manually selected verified handle without email authentication', async () => {
    const { data: startData } = await startInteraction(
      { flow_kind: 'login' },
      explicitEmailVerificationRuntime,
      explicitEmailVerificationEditor
    );
    const interaction = startData.interaction as Record<string, unknown>;
    resetAdapter();
    mockSubmitQueries({
      contractHash: String(startData.contract_hash),
      signature: String(startData.signature),
      expiresAt: Number(interaction.expires_at),
      currentNodeId: 'email-verify',
      currentStepId: 'email-verify:step',
      stepState: 'waiting_input',
      runtimeSnapshot: explicitEmailVerificationRuntime,
      editorSnapshot: explicitEmailVerificationEditor,
    });

    const response = await loginRuntimeInteractionSubmitHandler(
      createContext({
        params: { interaction_id: 'interaction_1' },
        body: {
          step_id: 'email-verify:step',
          node_id: 'email-verify',
          selected_handle: 'verified',
          contract_hash: startData.contract_hash,
          signature: startData.signature,
        },
      })
    );
    const data = await readJson(response);

    expect(response.status).toBe(403);
    expect(data).toMatchObject({
      error: 'email_verification_required',
      error_code: 'AR_FLOW_EMAIL_VERIFICATION_REQUIRED',
      category: 'security_error',
    });
  });

  it('accepts a recent verified-email session bound to the same runtime interaction', async () => {
    const { data: startData } = await startInteraction(
      { flow_kind: 'login' },
      explicitEmailVerificationRuntime,
      explicitEmailVerificationEditor
    );
    const interaction = startData.interaction as Record<string, unknown>;
    resetAdapter();
    mockSubmitQueries({
      contractHash: String(startData.contract_hash),
      signature: String(startData.signature),
      expiresAt: Number(interaction.expires_at),
      currentNodeId: 'email-verify',
      currentStepId: 'email-verify:step',
      stepState: 'waiting_input',
      runtimeSnapshot: explicitEmailVerificationRuntime,
      editorSnapshot: explicitEmailVerificationEditor,
    });
    mocks.sessionStore.getSessionRpc.mockResolvedValue({
      id: 'sess_runtime_1',
      userId: 'user_1',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      data: {
        amr: ['email_verification_protocol'],
        authTime: Math.floor(Date.now() / 1000),
        runtime_interaction_id: 'interaction_1',
      },
    });
    mocks.runtimeUsers.findById.mockResolvedValueOnce({
      id: 'user_1',
      active: 1,
      email: 'user@example.com',
      email_verified: 1,
    });

    const response = await loginRuntimeInteractionSubmitHandler(
      createContext({
        params: { interaction_id: 'interaction_1' },
        headers: { Cookie: 'authrim_session=sess_runtime_1' },
        body: {
          step_id: 'email-verify:step',
          node_id: 'email-verify',
          selected_handle: 'verified',
          contract_hash: startData.contract_hash,
          signature: startData.signature,
        },
      })
    );
    const data = await readJson(response);

    expect(response.status).toBe(200);
    expect(data.completed).toBe(true);
    expect(mocks.runtimeUsers.findById).toHaveBeenCalledWith('user_1', {
      includeInactive: true,
    });
    expect(mocks.resolveAccountDataContextFromHono).toHaveBeenCalledWith(
      expect.anything(),
      'user_1'
    );
  });

  it('retains the email-verification rejection and metadata audit for a known inactive owner', async () => {
    const { data: startData } = await startInteraction(
      { flow_kind: 'login' },
      explicitEmailVerificationRuntime,
      explicitEmailVerificationEditor
    );
    const interaction = startData.interaction as Record<string, unknown>;
    resetAdapter();
    mockSubmitQueries({
      contractHash: String(startData.contract_hash),
      signature: String(startData.signature),
      expiresAt: Number(interaction.expires_at),
      currentNodeId: 'email-verify',
      currentStepId: 'email-verify:step',
      stepState: 'waiting_input',
      runtimeSnapshot: explicitEmailVerificationRuntime,
      editorSnapshot: explicitEmailVerificationEditor,
    });
    mocks.sessionStore.getSessionRpc.mockResolvedValue({
      id: 'sess_runtime_1',
      userId: 'user_1',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      data: {
        amr: ['email_verification_protocol'],
        authTime: Math.floor(Date.now() / 1000),
        runtime_interaction_id: 'interaction_1',
      },
    });
    mocks.resolveAccountDataContextFromHono.mockRejectedValueOnce(
      new Error('lookup_destination_revalidation_failed', { cause: 'account_inactive' })
    );

    const response = await loginRuntimeInteractionSubmitHandler(
      createContext({
        params: { interaction_id: 'interaction_1' },
        headers: { Cookie: 'authrim_session=sess_runtime_1' },
        body: {
          step_id: 'email-verify:step',
          node_id: 'email-verify',
          selected_handle: 'verified',
          contract_hash: startData.contract_hash,
          signature: startData.signature,
        },
      })
    );
    const data = await readJson(response);

    expect(response.status).toBe(403);
    expect(data).toMatchObject({
      error: 'email_verification_required',
      error_code: 'AR_FLOW_EMAIL_VERIFICATION_REQUIRED',
    });
    expect(mocks.runtimeUsers.findById).not.toHaveBeenCalled();
    expect(mocks.emitLog.mock.calls.at(-1)?.[1]).toMatchObject({
      sourceDataset: 'core.flow_audit_events',
      row: {
        event_type: 'flow.interaction.failed',
        error_code: 'AR_FLOW_EMAIL_VERIFICATION_REQUIRED',
      },
    });
    expect(mocks.resolveAccountDataContextFromHono).toHaveBeenCalledWith(
      expect.anything(),
      'user_1'
    );
  });

  it('rejects start when the runtime feature flag is disabled', async () => {
    const response = await loginRuntimeInteractionStartHandler(
      createContext({
        body: { flow_kind: 'login' },
        env: { ENABLE_LOGIN_RUNTIME_FLOW: 'false' },
      })
    );
    const data = await readJson(response);

    expect(response.status).toBe(403);
    expect(data.error).toBe('flow_runtime_disabled');
    expect(mocks.coreAdapter.queryOne).not.toHaveBeenCalled();
  });

  it('caches the tenant runtime feature flag within the isolate', async () => {
    const authrimConfig = {
      get: vi.fn(async () =>
        JSON.stringify({
          'feature.enable_login_runtime_flow': true,
        })
      ),
    } as unknown as KVNamespace;

    mockStartQueries();
    const firstResponse = await loginRuntimeInteractionStartHandler(
      createContext({
        body: { flow_kind: 'login' },
        env: { AUTHRIM_CONFIG: authrimConfig },
      })
    );
    mockStartQueries();
    const secondResponse = await loginRuntimeInteractionStartHandler(
      createContext({
        body: { flow_kind: 'login' },
        env: { AUTHRIM_CONFIG: authrimConfig },
      })
    );

    expect(firstResponse.status).toBe(200);
    expect(secondResponse.status).toBe(200);
    expect(authrimConfig.get).toHaveBeenCalledTimes(1);
    expect(authrimConfig.get).toHaveBeenCalledWith('settings:tenant:tenant_test:feature-flags');
  });

  it('rejects resume when only the interaction ID is supplied', async () => {
    mocks.coreAdapter.queryOne.mockResolvedValueOnce({
      id: 'interaction_1',
      flow_id: 'flow_login',
      flow_version_id: 'fv_1',
      client_id: null,
      saml_sp_id: null,
      state: 'active',
      current_node_id: 'entry',
      current_step_id: 'entry:step',
      context_json: null,
      contract_hash: 'hash',
      signature: 'sig',
      expires_at: Math.floor(Date.now() / 1000) + 600,
    });

    const response = await loginRuntimeInteractionStartHandler(
      createContext({ body: { resume_interaction_id: 'interaction_1' } })
    );
    const data = await readJson(response);

    expect(response.status).toBe(403);
    expect(data.error).toBe('invalid_runtime_signature');
    expect(data.category).toBe('security_error');
  });

  it('rebuilds and persists a resumed interaction contract for the requested locale', async () => {
    const { data: started } = await startInteraction({ flow_kind: 'login', locale: 'en' });
    const startedInteraction = started.interaction as {
      id: string;
      flow_id: string;
      flow_version_id: string;
      current_node_id: string;
      current_step_id: string;
      expires_at: number;
    };
    const startedContractHash = String(started.contract_hash);
    const startedSignature = String(started.signature);
    mocks.coreAdapter.queryOne
      .mockResolvedValueOnce({
        id: startedInteraction.id,
        flow_id: startedInteraction.flow_id,
        flow_version_id: startedInteraction.flow_version_id,
        client_id: null,
        saml_sp_id: null,
        state: 'active',
        current_node_id: startedInteraction.current_node_id,
        current_step_id: startedInteraction.current_step_id,
        context_json: JSON.stringify({
          protocol: 'direct',
          target_type: 'tenant',
          target_id: null,
          locale: 'en',
        }),
        contract_hash: startedContractHash,
        signature: startedSignature,
        expires_at: startedInteraction.expires_at,
      })
      .mockResolvedValueOnce({
        steps_json: JSON.stringify([
          {
            id: 'visit_1',
            node_id: startedInteraction.current_node_id,
            step_id: startedInteraction.current_step_id,
            state: 'waiting_input',
            selected_handle: null,
            state_json: null,
            created_at: 1,
            updated_at: 1,
          },
        ]),
      });

    const response = await loginRuntimeInteractionStartHandler(
      createContext({
        body: {
          resume_interaction_id: startedInteraction.id,
          contract_hash: startedContractHash,
          signature: startedSignature,
          locale: 'ko',
        },
      })
    );
    const resumed = await readJson(response);

    expect(response.status, JSON.stringify(resumed)).toBe(200);
    expect(resumed.resumed).toBe(true);
    expect(mocks.coreAdapter.execute).toHaveBeenCalledWith(
      expect.stringContaining('SET context_json = ?'),
      expect.arrayContaining([expect.stringContaining('"locale":"ko"')])
    );
    // Written back only while it is open: a context read before it ended (its screen answers
    // removed then) is not written over the one it ended with.
    const writeBack = mocks.coreAdapter.execute.mock.calls.find(([sql]) =>
      String(sql).includes('SET context_json = ?')
    );
    expect(String(writeBack?.[0])).toContain("state IN ('created', 'active')");
  });

  it('hydrates screen steps with the active screen snapshot', async () => {
    mocks.coreAdapter.queryOne
      .mockResolvedValueOnce({
        flow_id: 'flow_registration',
        target_type: 'tenant',
        target_id: null,
        flow_kind: 'registration',
        published_version_id: 'fv_1',
      })
      .mockResolvedValueOnce({
        id: 'fv_1',
        flow_id: 'flow_registration',
        schema_version: 'authrim.login_ui.contract.v1',
        runtime_snapshot_json: JSON.stringify(screenRuntime),
        editor_snapshot_json: null,
        published_at: 1782770000,
      })
      .mockResolvedValueOnce({
        id: 'profile_1',
        screen_key: 'registration',
        display_name: 'Registration',
        description: 'Registration screen',
        screen_kind: 'registration',
        fields_json: JSON.stringify([
          {
            field: 'email',
            label: 'Email',
            required: true,
            block_type: 'identity_field',
          },
          {
            field: 'auth.mail_otp',
            label: 'Send verification code',
            text: 'Send a code to your email address.',
            required: false,
            block_type: 'auth_widget',
            auth_method: 'mail_otp',
          },
        ]),
        localizations_json: JSON.stringify({
          ja: {
            display_name: '新規登録',
            description: '標準の新規登録スクリーンです。',
            fields: {
              'auth.mail_otp-1': {
                label: '認証コードを送信',
                text: 'メールアドレスにコードを送信します。',
              },
            },
          },
        }),
        settings_json: JSON.stringify({ canvas_layout: 'narrow' }),
      });
    mocks.coreAdapter.query.mockResolvedValueOnce([
      { field_key: 'email', registration_required: 0 },
    ]);

    const response = await loginRuntimeInteractionStartHandler(
      createContext({ body: { flow_kind: 'registration', requested_locale: 'ja' } })
    );
    const data = await readJson(response);
    const runtimeData = data.contract as FlowRuntimeContract;

    expect(response.status).toBe(200);
    expect(runtimeData.ui.steps[0].config).toMatchObject({
      screen_ref: 'registration',
      screen: {
        id: 'profile_1',
        screen_key: 'registration',
        display_name: '新規登録',
        description: '標準の新規登録スクリーンです。',
        fields: [
          {
            field: 'email',
            label: 'Email',
            required: false,
            block_type: 'identity_field',
          },
          {
            label: '認証コードを送信',
            text: 'メールアドレスにコードを送信します。',
            block_type: 'auth_widget',
            auth_method: 'mail_otp',
          },
        ],
      },
    });
  });

  it('reconciles every registration identity field with the active schema requirement', async () => {
    mocks.coreAdapter.queryOne
      .mockResolvedValueOnce({
        flow_id: 'flow_registration',
        target_type: 'tenant',
        target_id: null,
        flow_kind: 'registration',
        published_version_id: 'fv_1',
      })
      .mockResolvedValueOnce({
        id: 'fv_1',
        flow_id: 'flow_registration',
        schema_version: 'authrim.login_ui.contract.v1',
        runtime_snapshot_json: JSON.stringify(screenRuntime),
        editor_snapshot_json: null,
        published_at: 1782770000,
      })
      .mockResolvedValueOnce({
        id: 'profile_1',
        screen_key: 'registration_custom',
        display_name: 'Registration',
        description: 'Registration screen',
        screen_kind: 'registration',
        fields_json: JSON.stringify([
          {
            field: 'field.canonical.email',
            label: 'Email',
            required: false,
            block_type: 'identity_field',
          },
          {
            field: 'department',
            label: 'Department',
            required: false,
            block_type: 'identity_field',
          },
          {
            field: 'locale',
            label: 'Locale',
            required: true,
            block_type: 'identity_field',
          },
          {
            field: 'unmanaged',
            label: 'Unmanaged',
            required: true,
            block_type: 'identity_field',
          },
          // A checkbox answers its attribute as a text input does.
          { field: 'newsletter', label: 'Newsletter', required: false, block_type: 'checkbox' },
          // An answer of its own is no attribute, whatever its key: its own setting stands.
          {
            field: 'locale',
            label: 'Locale (asked)',
            required: true,
            block_type: 'checkbox',
            store_to_profile: false,
            answer_targets: ['record'],
          },
        ]),
        localizations_json: JSON.stringify({}),
        settings_json: JSON.stringify({ canvas_layout: 'narrow' }),
      });
    mocks.coreAdapter.query.mockResolvedValueOnce([
      { field_key: 'email', registration_required: 1 },
      { field_key: 'department', registration_required: 1 },
      { field_key: 'locale', registration_required: 0 },
      { field_key: 'newsletter', registration_required: 1 },
    ]);

    const response = await loginRuntimeInteractionStartHandler(
      createContext({ body: { flow_kind: 'registration' } })
    );
    const data = await readJson(response);
    const runtimeData = data.contract as FlowRuntimeContract;

    expect(response.status).toBe(200);
    expect(runtimeData.ui.steps[0].config).toMatchObject({
      screen: {
        fields: [
          { field: 'field.canonical.email', required: true },
          { field: 'department', required: true },
          { field: 'locale', required: false },
          { field: 'unmanaged', required: true },
          { field: 'newsletter', required: true },
          { field: 'locale', required: true, store_to_profile: false },
        ],
      },
    });
  });

  it('hydrates authentication steps with selected form and consent statement content', async () => {
    mocks.statementFake.seed({ id: 'statement_login_terms', slug: 'login_terms' });
    mocks.coreAdapter.queryOne
      .mockResolvedValueOnce({
        flow_id: 'flow_login',
        target_type: 'tenant',
        target_id: null,
        flow_kind: 'login',
        published_version_id: 'fv_1',
      })
      .mockResolvedValueOnce({
        id: 'fv_1',
        flow_id: 'flow_login',
        schema_version: 'authrim.login_ui.contract.v1',
        runtime_snapshot_json: JSON.stringify(authScreenConsentRuntime),
        editor_snapshot_json: null,
        published_at: 1782770000,
      })
      .mockResolvedValueOnce({
        id: 'profile_login',
        screen_key: 'login',
        display_name: 'Login',
        description: 'Login form',
        screen_kind: 'login',
        fields_json: JSON.stringify([
          {
            field: 'auth.passkey',
            label: 'Sign in with Passkey',
            required: false,
            block_type: 'auth_widget',
            auth_method: 'passkey',
          },
          {
            field: 'divider.or',
            label: 'or',
            required: false,
            block_type: 'divider',
            text: 'or',
          },
          {
            field: 'divider.other_accounts',
            label: 'Continue with another account',
            required: false,
            block_type: 'divider',
            text: 'Continue with another account',
          },
          {
            field: 'consent.policy',
            label: 'Consent',
            required: true,
            block_type: 'consent_widget',
          },
        ]),
        localizations_json: JSON.stringify({}),
        settings_json: JSON.stringify({ canvas_layout: 'narrow' }),
      })
      .mockResolvedValueOnce({
        localizations_json: JSON.stringify({
          en: {
            title: 'Login terms',
            description: '',
            document_url: 'https://example.com/login-terms',
            inline_content: null,
          },
        }),
      });

    const response = await loginRuntimeInteractionStartHandler(
      createContext({ body: { flow_kind: 'login' } })
    );
    const data = await readJson(response);
    const runtimeData = data.contract as FlowRuntimeContract;

    expect(response.status).toBe(200);
    expect(runtimeData.ui.steps[0].config).toMatchObject({
      screen_ref: 'login',
      screen: {
        id: 'profile_login',
        screen_key: 'login',
        fields: [
          {
            block_type: 'auth_widget',
            auth_method: 'passkey',
          },
          {
            block_type: 'divider',
            display_condition: { mode: 'feature_enabled', feature: 'mail_otp' },
          },
          {
            block_type: 'divider',
            display_condition: { mode: 'feature_enabled', feature: 'external_idp' },
          },
          {
            block_type: 'consent_widget',
          },
        ],
      },
    });
    expect(runtimeData.ui.steps[0].content).toMatchObject({
      consent_policy: {
        // The step's statements are its own content: the step is its identity.
        id: 'auth:step',
        items: [
          {
            statement_id: 'statement_login_terms',
            title: 'Login terms',
            version: '20260701',
            is_required: true,
            content_mode: 'checkbox',
            checkbox_mode: 'required',
          },
        ],
      },
    });
  });

  it('hydrates built-in screens from the default system seed when initial tenant screens are missing', async () => {
    mocks.coreAdapter.queryOne
      .mockResolvedValueOnce({
        flow_id: 'flow_login',
        target_type: 'tenant',
        target_id: null,
        flow_kind: 'login',
        published_version_id: 'fv_1',
      })
      .mockResolvedValueOnce({
        id: 'fv_1',
        flow_id: 'flow_login',
        schema_version: 'authrim.login_ui.contract.v1',
        runtime_snapshot_json: JSON.stringify({
          flow_kind: 'login',
          ui: {
            steps: [
              {
                id: 'auth:step',
                source_node_id: 'auth',
                component: 'authentication_method_selector',
                render: true,
                config: {
                  screen_ref: 'login',
                },
              },
            ],
          },
        } satisfies FlowRuntimeContract),
        editor_snapshot_json: null,
        published_at: 1782770000,
      })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: 'screen-login-default',
        screen_key: 'login',
        display_name: 'Login',
        description: 'Default login screen.',
        screen_kind: 'login',
        fields_json: JSON.stringify([
          {
            field: 'auth.passkey',
            label: 'Sign in with Passkey',
            required: false,
            block_type: 'auth_widget',
            auth_method: 'passkey',
          },
        ]),
        localizations_json: JSON.stringify({}),
        settings_json: JSON.stringify({ canvas_layout: 'narrow' }),
      });

    const response = await loginRuntimeInteractionStartHandler(
      createContext({ body: { flow_kind: 'login' } })
    );
    const data = await readJson(response);
    const runtimeData = data.contract as FlowRuntimeContract;

    expect(response.status).toBe(200);
    expect(runtimeData.ui.steps[0].config).toMatchObject({
      screen_ref: 'login',
      screen: {
        id: 'screen-login-default',
        screen_key: 'login',
        fields: [
          {
            block_type: 'auth_widget',
            auth_method: 'passkey',
          },
        ],
      },
    });
    expect(mocks.coreAdapter.queryOne).toHaveBeenNthCalledWith(
      4,
      expect.stringContaining('AND is_system = 1'),
      ['default', 'login', 'login']
    );
  });

  it("does not ask an OIDC app's Destination Profile fields in the Flow (the consent screen asks the information release)", async () => {
    mockStartQueries(consentRuntime);
    mocks.coreAdapter.queryOne.mockResolvedValue({
      identity_mapping: JSON.stringify({ fieldMappingSetId: 'set_1' }),
    });
    mocks.adminAdapter.queryOne.mockResolvedValue({
      profile_id: 'destination_oidc_1',
      destination_type: 'oidc',
      version_id: 'destination_oidc_version_1',
      schema_json: JSON.stringify({
        claims: [
          { claimName: 'sub', label: 'Subject', required: true, requiredScopes: ['openid'] },
          { claimName: 'name', label: 'Name', required: false, requiredScopes: ['profile'] },
        ],
      }),
    });

    const startResponse = await loginRuntimeInteractionStartHandler(
      createContext({
        env: { DB_ADMIN: mocks.adminAdapter as never },
        body: {
          flow_kind: 'login',
          client_id: 'client_1',
          requested_scope: ['openid', 'profile'],
        },
      })
    );

    expect(startResponse.status).toBe(200);
    const startContract = (await readJson(startResponse)).contract as FlowRuntimeContract;
    expect(startContract.ui.steps[0]?.content?.destination_field_consent).toBeUndefined();
    // Neither the app's Mapping Set nor its Destination Profile is read for it.
    expect(mocks.adminAdapter.queryOne).not.toHaveBeenCalled();
    expect(mocks.resolveOidcIdentityMappingBinding).not.toHaveBeenCalled();
  });

  it('records no Destination Profile consent for an OIDC consent step, whatever the answer carries', async () => {
    mockStartQueries(consentRuntime);
    const startResponse = await loginRuntimeInteractionStartHandler(
      createContext({
        env: { DB_ADMIN: mocks.adminAdapter as never },
        body: { flow_kind: 'login', client_id: 'client_1', requested_scope: ['openid', 'profile'] },
      })
    );
    const startData = await readJson(startResponse);

    resetAdapter();
    mockSubmitQueries({
      expiresAt: Number((startData.interaction as Record<string, unknown>).expires_at),
      contractHash: String(startData.contract_hash),
      signature: String(startData.signature),
      currentNodeId: 'consent',
      currentStepId: 'consent:step',
      stepState: 'waiting_input',
      runtimeSnapshot: consentRuntime,
      clientId: 'client_1',
      context: {
        protocol: 'oidc',
        target_type: 'oidc_client',
        target_id: 'client_1',
        client_id: 'client_1',
        requested_scope: ['openid', 'profile'],
      },
    });
    mocks.sessionStore.getSessionRpc.mockResolvedValueOnce({
      userId: 'user_1',
      expiresAt: Date.now() + 60_000,
      createdAt: 1_700_000_000_000,
      data: { authTime: 1_700_000_123 },
    });

    const submitResponse = await loginRuntimeInteractionSubmitHandler(
      createContext({
        env: { DB_ADMIN: mocks.adminAdapter as never },
        params: { interaction_id: 'interaction_1' },
        headers: { Cookie: 'authrim_session=sess_runtime_1', 'User-Agent': 'Vitest' },
        body: {
          step_id: 'consent:step',
          node_id: 'consent',
          selected_handle: 'accepted',
          contract_hash: startData.contract_hash,
          signature: startData.signature,
          input: { destination_field_decisions: { sub: true, name: false } },
        },
      })
    );

    expect(submitResponse.status).toBe(200);
    expect(await readJson(submitResponse)).not.toMatchObject({ error: 'consent_required' });
    expect(mocks.coreAdapter.execute).not.toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO consent_records'),
      expect.arrayContaining(['destination_field_mapping_set'])
    );
  });

  it('advances a signed active interaction to the next runtime step', async () => {
    const { data: startData } = await startInteraction();
    resetAdapter();
    mockSubmitQueries({
      expiresAt: Number((startData.interaction as Record<string, unknown>).expires_at),
      contractHash: String(startData.contract_hash),
      signature: String(startData.signature),
    });

    const response = await loginRuntimeInteractionSubmitHandler(
      createContext({
        params: { interaction_id: 'interaction_1' },
        body: {
          step_id: 'entry:step',
          node_id: 'entry',
          contract_hash: startData.contract_hash,
          signature: startData.signature,
        },
      })
    );
    const data = await readJson(response);

    expect(response.status).toBe(200);
    expect(data.completed).toBe(false);
    expect(data.step).toMatchObject({
      id: 'auth:step',
      source_node_id: 'auth',
      component: 'authentication_method_selector',
    });
    expect(mocks.coreAdapter.batch).toHaveBeenCalledTimes(1);
  });

  it('uses editor edge handles after the clock advances without changing the signed expiry', async () => {
    const startedAt = Date.UTC(2026, 8, 22);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(startedAt);
    try {
      const { data: startData } = await startInteraction();
      clock.mockReturnValue(startedAt + 2000);
      resetAdapter();
      mockSubmitQueries({
        expiresAt: Number((startData.interaction as Record<string, unknown>).expires_at),
        contractHash: String(startData.contract_hash),
        signature: String(startData.signature),
        currentNodeId: 'auth',
        currentStepId: 'auth:step',
        stepState: 'waiting_input',
        runtimeSnapshot: branchingRuntime,
        editorSnapshot: branchingEditor,
      });

      mocks.sessionStore.getSessionRpc.mockResolvedValue({
        userId: 'user_1',
        expiresAt: startedAt + 60_000,
        createdAt: startedAt - 1000,
        data: { authTime: Math.floor(startedAt / 1000) },
      });

      const response = await loginRuntimeInteractionSubmitHandler(
        createContext({
          params: { interaction_id: 'interaction_1' },
          headers: { Cookie: 'authrim_session=sess_runtime_1' },
          body: {
            step_id: 'auth:step',
            node_id: 'auth',
            selected_handle: 'passkey',
            contract_hash: startData.contract_hash,
            signature: startData.signature,
          },
        })
      );
      const data = await readJson(response);

      expect(response.status).toBe(200);
      expect(data.completed).toBe(true);
      expect(data.step).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });

  it.each([
    ['the tenant with an OIDC client', { target_type: 'tenant', client_id: 'client_1' }],
    ['the tenant with a SAML SP', { target_type: 'tenant', saml_sp_id: 'https://sp.example' }],
    [
      'one client with another',
      { target_type: 'oidc_client', target_id: 'client_a', client_id: 'client_b' },
    ],
    [
      'one SP with another',
      { target_type: 'saml_sp', target_id: 'https://a.example', saml_sp_id: 'https://b.example' },
    ],
    ['both an OIDC client and a SAML SP', { client_id: 'client_1', saml_sp_id: 'https://sp' }],
  ])('refuses a Flow target naming %s', async (_name, target) => {
    const response = await loginRuntimeInteractionStartHandler(
      createContext({ body: { flow_kind: 'login', ...target } })
    );
    const data = await readJson(response);
    expect(response.status).toBe(400);
    expect(data.error).toBe('invalid_target');
    expect(mocks.coreAdapter.batch).not.toHaveBeenCalled();
  });

  describe('a session made while the interaction runs', () => {
    /** The branching Flow, whose sign-in step names its own session profile. */
    const profiledRuntime: FlowRuntimeContract = {
      ...branchingRuntime,
      ui: {
        steps: branchingRuntime.ui.steps.map((step) =>
          step.id === 'auth:step' ? { ...step, config: { session_profile_ref: 'short' } } : step
        ),
      },
    };

    async function submitWithSession(
      runtimeSnapshot: FlowRuntimeContract,
      session: { createdOffsetMs: number; data: Record<string, unknown> },
      extra: { env?: Partial<Env>; context?: Record<string, unknown> } = {}
    ) {
      const startedAt = Date.UTC(2026, 10, 11);
      const clock = vi.spyOn(Date, 'now').mockReturnValue(startedAt);
      try {
        const { data: startData } = await startInteraction();
        clock.mockReturnValue(startedAt + 5000);
        resetAdapter();
        mockSubmitQueries({
          expiresAt: Number((startData.interaction as Record<string, unknown>).expires_at),
          contractHash: String(startData.contract_hash),
          signature: String(startData.signature),
          currentNodeId: 'auth',
          currentStepId: 'auth:step',
          stepState: 'waiting_input',
          runtimeSnapshot,
          editorSnapshot: branchingEditor,
          context: {
            protocol: 'direct',
            target_type: 'tenant',
            started_at_ms: startedAt,
            ...extra.context,
          },
        });
        mocks.sessionStore.getSessionRpc.mockResolvedValue({
          userId: 'user_1',
          expiresAt: startedAt + 60_000,
          createdAt: startedAt + session.createdOffsetMs,
          data: { authTime: Math.floor(startedAt / 1000), ...session.data },
        });
        const response = await loginRuntimeInteractionSubmitHandler(
          createContext({
            params: { interaction_id: 'interaction_1' },
            headers: { Cookie: 'authrim_session=sess_runtime_1' },
            env: extra.env,
            body: {
              step_id: 'auth:step',
              node_id: 'auth',
              selected_handle: 'passkey',
              contract_hash: startData.contract_hash,
              signature: startData.signature,
            },
          })
        );
        return { response, data: await readJson(response) };
      } finally {
        clock.mockRestore();
      }
    }

    function settingsEnv(settings: Record<string, Record<string, unknown>>): Partial<Env> {
      return {
        SETTINGS: {
          get: async (key: string) => {
            const group = key.split(':').pop() ?? '';
            return settings[group] ? JSON.stringify(settings[group]) : null;
          },
        },
      } as unknown as Partial<Env>;
    }

    describe('where a sign-in of the Login UI itself goes', () => {
      const done = { createdOffsetMs: -1000, data: {} };

      it('is the account page when the tenant sends people there and it is enabled', async () => {
        const { data } = await submitWithSession(branchingRuntime, done, {
          env: settingsEnv({
            'login-entry': { 'login-entry.post_login_behavior': 'account' },
            'self-service': {
              'self-service.account_page_enabled': true,
              'self-service.account_page_path': '/my-account',
            },
          }),
        });
        expect(data.completed).toBe(true);
        expect(data.output).toMatchObject({ action: 'complete', redirect_url: '/my-account' });
      });

      it('is the home page when the account page is disabled', async () => {
        const { data } = await submitWithSession(branchingRuntime, done, {
          env: settingsEnv({
            'login-entry': { 'login-entry.post_login_behavior': 'account' },
            'self-service': { 'self-service.account_page_enabled': false },
          }),
        });
        expect(data.output).toMatchObject({ action: 'complete', redirect_url: '/' });
      });

      it('follows the tenant setting for home too', async () => {
        const { data } = await submitWithSession(branchingRuntime, done, {
          env: settingsEnv({ 'login-entry': { 'login-entry.post_login_behavior': 'home' } }),
        });
        expect(data.output).toMatchObject({ redirect_url: '/' });
      });

      it('gives no destination of its own to an application sign-in', async () => {
        const { data } = await submitWithSession(branchingRuntime, done, {
          env: settingsEnv({
            'login-entry': { 'login-entry.post_login_behavior': 'account' },
            'self-service': { 'self-service.account_page_enabled': true },
          }),
          context: {
            protocol: 'oidc',
            target_type: 'oidc_client',
            target_id: 'client_1',
            client_id: 'client_1',
          },
        });
        expect(data.output).not.toHaveProperty('redirect_url');
      });
    });

    it('completes the Flow when it was made in this interaction', async () => {
      const { response, data } = await submitWithSession(profiledRuntime, {
        createdOffsetMs: 2000,
        data: { runtime_interaction_id: 'interaction_1' },
      });
      expect(response.status).toBe(200);
      expect(data.completed).toBe(true);
    });

    it.each([
      ['in another interaction', { runtime_interaction_id: 'interaction_other' }],
      ['by a route that records no interaction', {}],
    ])('does not complete the Flow with one made %s', async (_label, sessionData) => {
      const { data } = await submitWithSession(profiledRuntime, {
        createdOffsetMs: 2000,
        data: sessionData,
      });
      expect(data.completed).not.toBe(true);
    });

    it('takes one made before the interaction (single sign-on)', async () => {
      const { response, data } = await submitWithSession(profiledRuntime, {
        createdOffsetMs: -1000,
        data: { runtime_interaction_id: 'interaction_other' },
      });
      expect(response.status).toBe(200);
      expect(data.completed).toBe(true);
    });

    it('takes one from a route that records no interaction while the Flow sets nothing', async () => {
      const { response, data } = await submitWithSession(branchingRuntime, {
        createdOffsetMs: 2000,
        data: {},
      });
      expect(response.status).toBe(200);
      expect(data.completed).toBe(true);
    });
  });

  describe("a sign-up's email check, for an account that has no address", () => {
    /** The sign-up a new tenant is given: method step, email check, account creation, completion. */
    const registrationRuntime: FlowRuntimeContract = {
      flow_kind: 'registration',
      ui: {
        steps: [
          {
            id: 'entry:step',
            source_node_id: 'entry',
            component: 'interaction_context',
            render: false,
          },
          {
            id: 'reg:step',
            source_node_id: 'reg',
            component: 'registration_method_selector',
            render: true,
          },
          {
            id: 'email-check:step',
            source_node_id: 'email-check',
            component: 'email_verification',
            render: true,
          },
          {
            id: 'account-create:step',
            source_node_id: 'account-create',
            component: 'account_action',
            render: false,
          },
          { id: 'output:step', source_node_id: 'output', component: 'completion', render: true },
        ],
      },
    };
    const registrationEditor = {
      nodes: [
        { id: 'entry', type: 'entry' },
        { id: 'reg', type: 'registration' },
        { id: 'email-check', type: 'email_verification' },
        { id: 'account-create', type: 'account_action' },
        { id: 'output', type: 'complete' },
      ],
      edges: [
        { id: 'e1', source: 'entry', target: 'reg', source_handle: 'next' },
        { id: 'e2', source: 'email-check', target: 'account-create', source_handle: 'verified' },
        { id: 'e3', source: 'account-create', target: 'output', source_handle: 'completed' },
      ],
    };
    /** The same steps as a sign-in Flow. */
    const loginWithCheckRuntime: FlowRuntimeContract = {
      ...registrationRuntime,
      flow_kind: 'login',
      ui: {
        steps: registrationRuntime.ui.steps.map((step) =>
          step.id === 'reg:step'
            ? {
                ...step,
                id: 'auth:step',
                source_node_id: 'auth',
                component: 'authentication_method_selector' as const,
              }
            : step
        ),
      },
    };
    const loginWithCheckEditor = {
      nodes: registrationEditor.nodes.map((node) =>
        node.id === 'reg' ? { id: 'auth', type: 'authentication' } : node
      ),
      edges: registrationEditor.edges.map((edge) =>
        edge.target === 'reg' ? { ...edge, target: 'auth' } : edge
      ),
    };

    function settingsEnv(settings: Record<string, Record<string, unknown>>): Partial<Env> {
      return {
        SETTINGS: {
          get: async (key: string) => {
            const group = key.split(':').pop() ?? '';
            return settings[group] ? JSON.stringify(settings[group]) : null;
          },
        },
      } as unknown as Partial<Env>;
    }
    const accountPageOn = settingsEnv({
      'self-service': {
        'self-service.account_page_enabled': true,
        'self-service.account_page_path': '/my-account',
      },
    });

    async function submit(options: {
      kind: 'registration' | 'login';
      user: { email: string | null; email_verified?: 0 | 1; active?: 0 | 1 } | null;
      session?: boolean;
      sessionUserId?: string;
      interactionUserId?: string;
      handle?: string;
      stepOn?: 'method' | 'check';
      env?: Partial<Env>;
      requestInput?: Record<string, unknown>;
      emailRecord?: 'contact' | 'profile';
    }) {
      const runtimeSnapshot =
        options.kind === 'login' ? loginWithCheckRuntime : registrationRuntime;
      const editorSnapshot = options.kind === 'login' ? loginWithCheckEditor : registrationEditor;
      const methodNode = options.kind === 'login' ? 'auth' : 'reg';
      const startedAt = Date.UTC(2026, 10, 11);
      const clock = vi.spyOn(Date, 'now').mockReturnValue(startedAt);
      try {
        const { data: startData } = await startInteraction(
          { flow_kind: options.kind },
          runtimeSnapshot,
          editorSnapshot
        );
        clock.mockReturnValue(startedAt + 5000);
        resetAdapter();
        mocks.flowCompletionRedirect.mockImplementation(async (c: unknown, tenantId: unknown) => {
          const { resolveRegistrationCompletionRedirectUrl } = await import('@authrim/ar-lib-core');
          return (
            await resolveRegistrationCompletionRedirectUrl(
              (c as { env: Env }).env,
              tenantId as string,
              { behavior: 'account' }
            )
          ).redirectUrl;
        });
        const onCheck = options.stepOn === 'check';
        mockSubmitQueries({
          expiresAt: Number((startData.interaction as Record<string, unknown>).expires_at),
          contractHash: String(startData.contract_hash),
          signature: String(startData.signature),
          currentNodeId: onCheck ? 'email-check' : methodNode,
          currentStepId: onCheck ? 'email-check:step' : `${methodNode}:step`,
          stepState: 'waiting_input',
          runtimeSnapshot,
          editorSnapshot,
          context: { protocol: 'direct', target_type: 'tenant', started_at_ms: startedAt },
          userId: options.interactionUserId ?? (onCheck ? 'user_1' : null),
        });
        mocks.coreAdapter.queryOne.mockImplementation(async (sql: string) => {
          if (
            options.emailRecord === 'contact' &&
            sql.includes('SELECT 1 AS present FROM contact_points')
          ) {
            return { present: 1 };
          }
          if (
            options.emailRecord === 'profile' &&
            sql.includes('SELECT profile_json FROM identity_subjects')
          ) {
            return {
              profile_json: JSON.stringify({
                'field.canonical.email': { $ref: 'canonical-sensitive://tenant_test/user_1/email' },
              }),
            };
          }
          return null;
        });
        if (options.session !== false) {
          mocks.sessionStore.getSessionRpc.mockResolvedValue({
            userId: options.sessionUserId ?? 'user_1',
            expiresAt: startedAt + 60_000,
            createdAt: startedAt + 2000,
            data: {
              authTime: Math.floor(startedAt / 1000),
              amr: ['passkey'],
              runtime_interaction_id: 'interaction_1',
            },
          });
        }
        if (options.user) {
          mocks.runtimeUsers.findById.mockResolvedValue({
            id: 'user_1',
            account_id: 'account_1',
            subject_id: 'subject_1',
            active: 1,
            email_verified: 0,
            ...options.user,
          });
        }
        const response = await loginRuntimeInteractionSubmitHandler(
          createContext({
            params: { interaction_id: 'interaction_1' },
            headers: options.session === false ? {} : { Cookie: 'authrim_session=sess_runtime_1' },
            env: options.env,
            body: {
              step_id: onCheck ? 'email-check:step' : `${methodNode}:step`,
              node_id: onCheck ? 'email-check' : methodNode,
              selected_handle: options.handle ?? 'passkey',
              ...(options.requestInput && { input: options.requestInput }),
              contract_hash: startData.contract_hash,
              signature: startData.signature,
            },
          })
        );
        return { response, data: await readJson(response) };
      } finally {
        clock.mockRestore();
      }
    }

    it("completes at the registration's destination: the account page when it is enabled", async () => {
      const { response, data } = await submit({
        kind: 'registration',
        user: { email: null },
        env: accountPageOn,
      });
      expect(response.status).toBe(200);
      expect(data.completed).toBe(true);
      expect(data.output).toMatchObject({ action: 'complete', redirect_url: '/my-account' });
      expect(mocks.coreAdapter.queryOne).toHaveBeenCalledWith(
        expect.stringContaining('SELECT 1 AS present FROM contact_points'),
        ['tenant_test', 'account_1', 'subject_1']
      );
      expect(mocks.coreAdapter.queryOne).toHaveBeenCalledWith(
        expect.stringContaining('SELECT profile_json FROM identity_subjects'),
        ['tenant_test', 'subject_1']
      );
    });

    it('completes at the home page when the account page is disabled', async () => {
      const { data } = await submit({
        kind: 'registration',
        user: { email: null },
        env: settingsEnv({ 'self-service': { 'self-service.account_page_enabled': false } }),
      });
      expect(data.completed).toBe(true);
      expect(data.output).toMatchObject({ action: 'complete', redirect_url: '/' });
    });

    it('does not mark an address verified or write a proof it did not earn', async () => {
      await submit({ kind: 'registration', user: { email: null }, env: accountPageOn });
      const statements = txExecuteCalls.map(([sql]) => sql).join('\n');
      expect(statements).not.toMatch(/email_verified|amr/u);
      expect(mocks.runtimeUsers.updateProfileFields).not.toHaveBeenCalled();
    });

    it('holds an account that has an address that is not verified, as before', async () => {
      const { response, data } = await submit({
        kind: 'registration',
        user: { email: 'person@example.com', email_verified: 0 },
        env: accountPageOn,
      });
      expect(response.status).toBe(200);
      expect(data.completed).not.toBe(true);
      expect((data.step as Record<string, unknown>).id).toBe('email-check:step');
    });

    it('uses the stored address even when the request claims there is none', async () => {
      const { data } = await submit({
        kind: 'registration',
        user: { email: 'person@example.com', email_verified: 0 },
        requestInput: { email: null },
        env: accountPageOn,
      });
      expect(data.completed).not.toBe(true);
      expect((data.step as Record<string, unknown>).id).toBe('email-check:step');
    });

    it.each(['contact', 'profile'] as const)(
      'holds an account with an unreadable email %s record',
      async (emailRecord) => {
        const { data } = await submit({
          kind: 'registration',
          user: { email: null },
          emailRecord,
          env: accountPageOn,
        });
        expect(data.completed).not.toBe(true);
        expect((data.step as Record<string, unknown>).id).toBe('email-check:step');
      }
    );

    it('holds a sign-up with no session', async () => {
      const { data } = await submit({
        kind: 'registration',
        user: { email: null },
        session: false,
        env: accountPageOn,
      });
      expect(data.completed).not.toBe(true);
    });

    it('holds a sign-up when the session belongs to another account', async () => {
      const { data } = await submit({
        kind: 'registration',
        user: { email: null },
        sessionUserId: 'user_2',
        interactionUserId: 'user_1',
        env: accountPageOn,
      });
      expect(data.completed).not.toBe(true);
      expect((data.step as Record<string, unknown>).id).toBe('email-check:step');
    });

    it('holds a sign-up when the stored account is inactive', async () => {
      const { data } = await submit({
        kind: 'registration',
        user: { email: null, active: 0 },
        env: accountPageOn,
      });
      expect(data.completed).not.toBe(true);
      expect((data.step as Record<string, unknown>).id).toBe('email-check:step');
    });

    it('never skips the email check of a sign-in Flow', async () => {
      const { data } = await submit({
        kind: 'login',
        user: { email: null },
        env: accountPageOn,
      });
      expect(data.completed).not.toBe(true);
      expect((data.step as Record<string, unknown>)?.id).toBe('email-check:step');
    });

    it.each(['completed', 'verified', 'failed', 'passkey'])(
      'refuses %s posted at the email check by a person who does not qualify',
      async (handle) => {
        const { response, data } = await submit({
          kind: 'registration',
          user: { email: 'person@example.com', email_verified: 0 },
          stepOn: 'check',
          handle,
          env: accountPageOn,
        });
        expect(data.completed).not.toBe(true);
        expect(response.status).toBeGreaterThanOrEqual(400);
      }
    );

    it.each(['completed', 'verified'])(
      'judges %s posted at the check by the existing rule even when there is no address',
      async (handle) => {
        // The skip is the server's own decision while it advances, never a handle a client posts:
        // `completed` is not an edge of the check, and `verified` needs a verified address.
        const { response, data } = await submit({
          kind: 'registration',
          user: { email: null },
          stepOn: 'check',
          handle,
          env: accountPageOn,
        });
        expect(data.completed).not.toBe(true);
        expect(response.status).toBeGreaterThanOrEqual(400);
      }
    );
  });

  it('skips implicit account action nodes instead of returning a Continue step', async () => {
    const { data: startData } = await startInteraction(
      { flow_kind: 'registration', client_id: 'client_1' },
      implicitAccountActionRuntime
    );
    resetAdapter();
    mockSubmitQueries({
      expiresAt: Number((startData.interaction as Record<string, unknown>).expires_at),
      contractHash: String(startData.contract_hash),
      signature: String(startData.signature),
      currentNodeId: 'auth',
      currentStepId: 'auth:step',
      stepState: 'waiting_input',
      runtimeSnapshot: implicitAccountActionRuntime,
      editorSnapshot: implicitAccountActionEditor,
      clientId: 'client_1',
      context: {
        protocol: 'oidc',
        target_type: 'oidc_client',
        target_id: 'client_1',
        client_id: 'client_1',
        started_at_ms: Date.now() - 1000,
      },
    });

    mocks.sessionStore.getSessionRpc.mockResolvedValue({
      userId: 'user_1',
      expiresAt: Date.now() + 60_000,
      createdAt: Date.now(),
      data: { authTime: 1_700_000_123 },
    });

    const response = await loginRuntimeInteractionSubmitHandler(
      createContext({
        params: { interaction_id: 'interaction_1' },
        headers: { Cookie: 'authrim_session=sess_runtime_1' },
        body: {
          step_id: 'auth:step',
          node_id: 'auth',
          selected_handle: 'passkey',
          contract_hash: startData.contract_hash,
          signature: startData.signature,
        },
      })
    );
    const data = await readJson(response);

    expect(response.status).toBe(200);
    expect(data.completed).toBe(true);
    expect(data.step).toBeNull();
    expect(data.output).toMatchObject({
      protocol_continuation: {
        completion_block: {
          id: 'oidc-registration-completion',
          protocol: 'oidc',
          purpose: 'registration',
          role: 'output',
        },
      },
    });
  });

  it('evaluates condition nodes with request context and resolves the selected branch', async () => {
    const { data: startData } = await startInteraction(
      { flow_kind: 'login', requested_scope: 'openid profile' },
      conditionRuntime
    );
    resetAdapter();
    mockSubmitQueries({
      expiresAt: Number((startData.interaction as Record<string, unknown>).expires_at),
      contractHash: String(startData.contract_hash),
      signature: String(startData.signature),
      currentNodeId: 'scope-condition',
      currentStepId: 'scope-condition:step',
      stepState: 'pending',
      runtimeSnapshot: conditionRuntime,
      editorSnapshot: conditionEditor,
    });

    const response = await loginRuntimeInteractionSubmitHandler(
      createContext({
        params: { interaction_id: 'interaction_1' },
        body: {
          step_id: 'scope-condition:step',
          node_id: 'scope-condition',
          contract_hash: startData.contract_hash,
          signature: startData.signature,
        },
      })
    );
    const data = await readJson(response);

    expect(response.status).toBe(200);
    expect(data.completed).toBe(false);
    expect(data.step).toMatchObject({
      id: 'consent:step',
      source_node_id: 'consent',
      component: 'consent_policy',
    });
  });

  describe("a condition on the user's roles", () => {
    async function submitRoleCondition() {
      const { data: startData } = await startInteraction(
        { flow_kind: 'login' },
        roleConditionRuntime
      );
      resetAdapter();
      mockSubmitQueries({
        expiresAt: Number((startData.interaction as Record<string, unknown>).expires_at),
        contractHash: String(startData.contract_hash),
        signature: String(startData.signature),
        currentNodeId: 'scope-condition',
        currentStepId: 'scope-condition:step',
        stepState: 'pending',
        runtimeSnapshot: roleConditionRuntime,
        editorSnapshot: conditionEditor,
        userId: 'user_1',
      });
      return { startData };
    }

    it('reads the assignment from the account database and the role from the metadata', async () => {
      const { startData } = await submitRoleCondition();
      // The metadata database (the request's core adapter) defines the role, nothing more.
      mocks.coreAdapter.query.mockImplementation(async (sql: string) =>
        sql.includes('FROM roles')
          ? [{ id: 'role_ar_tenant_admin', name: 'admin', permissions_json: '[]' }]
          : []
      );
      const account = {
        query: vi.fn(async (sql: string) =>
          sql.includes('FROM role_assignments')
            ? [
                {
                  id: 'ra_1',
                  role_id: 'role_ar_tenant_admin',
                  scope_type: 'global',
                  scope_target: '',
                },
              ]
            : []
        ),
        queryOne: vi.fn(),
        execute: vi.fn(),
        batch: vi.fn(),
        transaction: vi.fn(),
        isHealthy: vi.fn(),
        getType: () => 'mock',
        close: vi.fn(),
      };
      mocks.resolveAccountCoreDataContext.mockResolvedValue({ coreDb: account });

      const response = await loginRuntimeInteractionSubmitHandler(
        createContext({
          params: { interaction_id: 'interaction_1' },
          body: {
            step_id: 'scope-condition:step',
            node_id: 'scope-condition',
            contract_hash: startData.contract_hash,
            signature: startData.signature,
          },
        })
      );
      const data = await readJson(response);

      expect(response.status).toBe(200);
      expect(data.step).toMatchObject({ id: 'consent:step' });
      expect(mocks.resolveAccountCoreDataContext).toHaveBeenCalledWith(expect.anything(), {
        tenantId: 'tenant_test',
        accountId: 'user_1',
      });
    });

    it('chooses no branch when the account cannot be read', async () => {
      const { startData } = await submitRoleCondition();
      mocks.coreAdapter.query.mockResolvedValue([]);
      mocks.resolveAccountCoreDataContext.mockRejectedValue(
        new Error('account_data_runtime_registry_unavailable')
      );

      const response = await loginRuntimeInteractionSubmitHandler(
        createContext({
          params: { interaction_id: 'interaction_1' },
          body: {
            step_id: 'scope-condition:step',
            node_id: 'scope-condition',
            contract_hash: startData.contract_hash,
            signature: startData.signature,
          },
        })
      );
      const data = await readJson(response);

      expect(data.step).not.toMatchObject({ id: 'complete:step' });
      expect(data.step).not.toMatchObject({ id: 'consent:step' });
      expect(JSON.stringify(data)).toContain('AR_FLOW_CONDITION_CONTEXT_UNAVAILABLE');
      // No condition of this Flow reads an attribute: none is read.
      expect(mocks.readConditionAttributes).not.toHaveBeenCalled();
    });
  });

  describe("a condition on the user's attributes", () => {
    const emptyAccount = {
      query: vi.fn(async () => []),
      queryOne: vi.fn(),
      execute: vi.fn(),
      batch: vi.fn(),
      transaction: vi.fn(),
      isHealthy: vi.fn(),
      getType: () => 'mock',
      close: vi.fn(),
    };

    /** `attributes`: what reading the user's attributes answers (after the adapter is reset). */
    async function submitAttributeCondition(attributes: () => void) {
      const { data: startData } = await startInteraction(
        { flow_kind: 'login' },
        attributeConditionRuntime
      );
      resetAdapter();
      mockSubmitQueries({
        expiresAt: Number((startData.interaction as Record<string, unknown>).expires_at),
        contractHash: String(startData.contract_hash),
        signature: String(startData.signature),
        currentNodeId: 'scope-condition',
        currentStepId: 'scope-condition:step',
        stepState: 'pending',
        runtimeSnapshot: attributeConditionRuntime,
        editorSnapshot: conditionEditor,
        userId: 'user_1',
      });
      mocks.coreAdapter.query.mockResolvedValue([]);
      mocks.resolveAccountCoreDataContext.mockResolvedValue({ coreDb: emptyAccount });
      attributes();
      return loginRuntimeInteractionSubmitHandler(
        createContext({
          params: { interaction_id: 'interaction_1' },
          body: {
            step_id: 'scope-condition:step',
            node_id: 'scope-condition',
            contract_hash: startData.contract_hash,
            signature: startData.signature,
          },
        })
      );
    }

    it('reads only the attributes the conditions name, and branches on them', async () => {
      const data = await readJson(
        await submitAttributeCondition(() =>
          mocks.readConditionAttributes.mockResolvedValue({ nationality: 'US' })
        )
      );

      expect(data.step).toMatchObject({ id: 'consent:step' });
      expect(mocks.readConditionAttributes).toHaveBeenCalledWith(['nationality']);
    });

    it('takes the other way for someone the condition does not hold for', async () => {
      const data = await readJson(
        await submitAttributeCondition(() =>
          mocks.readConditionAttributes.mockResolvedValue({ nationality: 'JP' })
        )
      );

      expect(data.step).toMatchObject({ id: 'complete:step' });
    });

    it('chooses no branch when the attributes cannot be read', async () => {
      const data = await readJson(
        await submitAttributeCondition(() =>
          mocks.readConditionAttributes.mockRejectedValue(new Error('pii_unavailable'))
        )
      );

      expect(data.step).not.toMatchObject({ id: 'consent:step' });
      expect(data.step).not.toMatchObject({ id: 'complete:step' });
      expect(JSON.stringify(data)).toContain('AR_FLOW_CONDITION_CONTEXT_UNAVAILABLE');
    });
  });

  describe('a condition that reads the person, after a method chosen before its sign-in', () => {
    // Sign in → a condition on the person → an extra screen for some, then the completion.
    const heldRuntime: FlowRuntimeContract = {
      flow_kind: 'login',
      ui: {
        steps: [
          {
            id: 'auth:step',
            source_node_id: 'auth',
            component: 'authentication_method_selector',
            render: true,
          },
          {
            id: 'who:step',
            source_node_id: 'who',
            component: 'condition',
            render: false,
            config: {
              conditions: {
                rows: [
                  {
                    id: 'show',
                    condition: { type: 'user.attribute', attribute: 'nationality', value: 'US' },
                    output_handle: 'show',
                  },
                ],
                otherwise: { output_handle: 'skip' },
              },
            },
          },
          { id: 'extra:step', source_node_id: 'extra', component: 'screen', render: true },
          {
            id: 'complete:step',
            source_node_id: 'complete',
            component: 'completion',
            render: true,
          },
        ],
      },
    };
    const heldEditor = {
      nodes: [
        { id: 'auth', type: 'authentication' },
        { id: 'who', type: 'condition' },
        { id: 'extra', type: 'screen' },
        { id: 'complete', type: 'complete' },
      ],
      edges: [
        { id: 'e_auth', source: 'auth', target: 'who', source_handle: 'mail_otp' },
        { id: 'e_show', source: 'who', target: 'extra', source_handle: 'show' },
        { id: 'e_skip', source: 'who', target: 'complete', source_handle: 'skip' },
        { id: 'e_extra', source: 'extra', target: 'complete' },
      ],
    };
    const account = {
      query: vi.fn(async () => []),
      queryOne: vi.fn(),
      execute: vi.fn(),
      batch: vi.fn(),
      transaction: vi.fn(),
      isHealthy: vi.fn(),
      getType: () => 'mock',
      close: vi.fn(),
    };

    async function submit(input: {
      step: 'auth' | 'who';
      /** The method selection this run completed before (what a held condition waits after). */
      methodChosen?: boolean;
      signedIn?: boolean;
    }) {
      const { data: startData } = await startInteraction({ flow_kind: 'login' }, heldRuntime);
      resetAdapter();
      mockSubmitQueries({
        expiresAt: Number((startData.interaction as Record<string, unknown>).expires_at),
        contractHash: String(startData.contract_hash),
        signature: String(startData.signature),
        currentNodeId: input.step,
        currentStepId: `${input.step}:step`,
        stepState: input.step === 'auth' ? 'waiting_input' : 'pending',
        runtimeSnapshot: heldRuntime,
        editorSnapshot: heldEditor,
      });
      mocks.coreAdapter.query.mockResolvedValue([]);
      // The run's method selection, as the held condition asks it (after the submit's own reads).
      const readRows = mocks.coreAdapter.queryOne.getMockImplementation();
      mocks.coreAdapter.queryOne.mockImplementation(async (sql: string, ...rest: unknown[]) =>
        sql.includes('SELECT steps_json FROM flow_interactions') && input.methodChosen
          ? {
              steps_json: JSON.stringify([
                {
                  id: 'step_auth',
                  node_id: 'auth',
                  step_id: 'auth:step',
                  state: 'completed',
                  selected_handle: 'mail_otp',
                  state_json: null,
                  created_at: 1,
                  updated_at: 1,
                },
                {
                  id: 'step_1',
                  node_id: input.step,
                  step_id: `${input.step}:step`,
                  state: input.step === 'auth' ? 'waiting_input' : 'pending',
                  selected_handle: null,
                  state_json: null,
                  created_at: 2,
                  updated_at: 2,
                },
              ]),
            }
          : (readRows?.(sql, ...rest) as unknown)
      );
      mocks.sessionStore.getSessionRpc.mockResolvedValue(
        input.signedIn
          ? {
              userId: 'user_1',
              expiresAt: Date.now() + 60_000,
              createdAt: 1_700_000_000_000,
              data: { authTime: 1_700_000_123 },
            }
          : null
      );
      mocks.resolveAccountCoreDataContext.mockResolvedValue({ coreDb: account });
      mocks.readConditionAttributes.mockResolvedValue({ nationality: 'US' });
      const response = await loginRuntimeInteractionSubmitHandler(
        createContext({
          params: { interaction_id: 'interaction_1' },
          headers: input.signedIn ? { Cookie: 'authrim_session=sess_runtime_1' } : {},
          body: {
            step_id: `${input.step}:step`,
            node_id: input.step,
            ...(input.step === 'auth' ? { selected_handle: 'mail_otp' } : {}),
            contract_hash: startData.contract_hash,
            signature: startData.signature,
          },
        })
      );
      return { response, data: await readJson(response) };
    }

    it('holds the condition when the method is chosen before anyone is signed in', async () => {
      const { response, data } = await submit({ step: 'auth' });

      expect(response.status).toBe(200);
      expect(data.completed).toBe(false);
      // Not judged for nobody (which would skip the screen): it waits as the current step.
      expect(data.step).toMatchObject({ id: 'who:step', component: 'condition' });
      expect(mocks.readConditionAttributes).not.toHaveBeenCalled();
    });

    it('asks for the sign-in when the held condition is submitted before it', async () => {
      const { response, data } = await submit({ step: 'who', methodChosen: true });

      expect(response.status).toBe(401);
      expect(data).toMatchObject({ error: 'authentication_required' });
      expect(JSON.stringify(data)).toContain('AR_FLOW_CONDITION_AUTH_REQUIRED');
    });

    it('judges the held condition for the person signed in since', async () => {
      const { response, data } = await submit({ step: 'who', methodChosen: true, signedIn: true });

      expect(response.status).toBe(200);
      expect(mocks.readConditionAttributes).toHaveBeenCalledWith(['nationality']);
      expect(data.step).toMatchObject({ id: 'extra:step' });
      // The interaction is now theirs.
      expect(
        mocks.coreAdapter.execute.mock.calls.some(
          ([sql, params]) =>
            typeof sql === 'string' &&
            sql.includes('SET user_id = ?') &&
            Array.isArray(params) &&
            params[0] === 'user_1'
        )
      ).toBe(true);
    });

    it('judges a condition as before when no method was chosen yet', async () => {
      const { response, data } = await submit({ step: 'who' });

      expect(response.status).toBe(200);
      // For nobody, as a condition before the sign-in always was: the screen is skipped.
      expect(data.step).toMatchObject({ id: 'complete:step' });
    });
  });

  it('routes a session check node to authentication when no active session exists', async () => {
    const { data: startData } = await startInteraction({ flow_kind: 'login' }, sessionCheckRuntime);
    resetAdapter();
    mockSubmitQueries({
      expiresAt: Number((startData.interaction as Record<string, unknown>).expires_at),
      contractHash: String(startData.contract_hash),
      signature: String(startData.signature),
      currentNodeId: 'session-check',
      currentStepId: 'session-check:step',
      stepState: 'pending',
      runtimeSnapshot: sessionCheckRuntime,
      editorSnapshot: sessionCheckEditor,
    });

    const response = await loginRuntimeInteractionSubmitHandler(
      createContext({
        params: { interaction_id: 'interaction_1' },
        body: {
          step_id: 'session-check:step',
          node_id: 'session-check',
          contract_hash: startData.contract_hash,
          signature: startData.signature,
        },
      })
    );
    const data = await readJson(response);

    expect(response.status).toBe(200);
    expect(data.completed).toBe(false);
    expect(data.step).toMatchObject({
      id: 'auth:step',
      source_node_id: 'auth',
      component: 'authentication_method_selector',
    });
  });

  it('routes a session check node to continue when an active session exists', async () => {
    const { data: startData } = await startInteraction({ flow_kind: 'login' }, sessionCheckRuntime);
    resetAdapter();
    mockSubmitQueries({
      expiresAt: Number((startData.interaction as Record<string, unknown>).expires_at),
      contractHash: String(startData.contract_hash),
      signature: String(startData.signature),
      currentNodeId: 'session-check',
      currentStepId: 'session-check:step',
      stepState: 'pending',
      runtimeSnapshot: sessionCheckRuntime,
      editorSnapshot: sessionCheckEditor,
    });
    mocks.sessionStore.getSessionRpc.mockResolvedValue({
      userId: 'user_1',
      expiresAt: Date.now() + 60_000,
      createdAt: 1_700_000_000_000,
      data: { authTime: 1_700_000_123 },
    });

    const response = await loginRuntimeInteractionSubmitHandler(
      createContext({
        params: { interaction_id: 'interaction_1' },
        headers: { Cookie: 'authrim_session=sess_runtime_1' },
        body: {
          step_id: 'session-check:step',
          node_id: 'session-check',
          contract_hash: startData.contract_hash,
          signature: startData.signature,
        },
      })
    );
    const data = await readJson(response);

    expect(response.status).toBe(200);
    expect(data.completed).toBe(true);
    expect(data.step).toBeNull();
  });

  it.each([
    ['older than', 1_700_000_124_000, 'auth:step', undefined],
    ['newer than', 1_700_000_122_000, null, 1_700_000_123_000],
    // A session that did not record when it was proven cannot show it came after the request.
    ['of unknown proof time, after', 1_700_000_100_000, 'auth:step', undefined],
    // An external IdP login that was not asked to renew proves no re-authentication.
    ['from an unrenewed external login', 1_700_000_100_000, 'auth:step', 'external'],
    ['from a renewed external login', 1_700_000_100_000, null, 'external-renewed'],
    ['unreadable for', new Error('challenge store unavailable'), 'auth:step', undefined],
    // Within the same second, the session's proof time in milliseconds decides.
    ['proven just before', 1_700_000_123_500, 'auth:step', 1_700_000_123_400],
    ['proven just after', 1_700_000_123_500, null, 1_700_000_123_600],
  ] as const)(
    'routes a session %s a re-authentication request accordingly',
    async (_label, reauthIssuedAt, nextStepId, provenAt) => {
      const { data: startData } = await startInteraction(
        { flow_kind: 'login' },
        sessionCheckRuntime
      );
      resetAdapter();
      mockSubmitQueries({
        expiresAt: Number((startData.interaction as Record<string, unknown>).expires_at),
        contractHash: String(startData.contract_hash),
        signature: String(startData.signature),
        currentNodeId: 'session-check',
        currentStepId: 'session-check:step',
        stepState: 'pending',
        runtimeSnapshot: sessionCheckRuntime,
        editorSnapshot: sessionCheckEditor,
        context: { authorization_challenge_id: 'reauth_challenge_1' },
      });
      if (reauthIssuedAt instanceof Error) {
        mocks.readAuthorizationChallengeFreshness.mockRejectedValue(reauthIssuedAt);
      } else {
        mocks.readAuthorizationChallengeFreshness.mockResolvedValue(
          reauthIssuedAt === null ? null : { kind: 'reauth', issuedAt: reauthIssuedAt }
        );
      }
      mocks.consumeAuthorizationChallengeContinuation.mockResolvedValue({
        redirectUrl: 'https://rp.example.com/callback?code=abc',
      });
      mocks.sessionStore.getSessionRpc.mockResolvedValue({
        userId: 'user_1',
        expiresAt: Date.now() + 60_000,
        createdAt: 1_700_000_000_000,
        data: {
          amr: typeof provenAt === 'string' ? ['external_idp'] : ['passkey'],
          authTime: 1_700_000_123,
          ...(typeof provenAt === 'number' ? { proven_at: provenAt } : {}),
          ...(provenAt === 'external-renewed'
            ? { reauth_proven_amr: ['external_idp'], reauth_proven_at: 1_700_000_123_000 }
            : {}),
        },
      });

      const response = await loginRuntimeInteractionSubmitHandler(
        createContext({
          params: { interaction_id: 'interaction_1' },
          headers: { Cookie: 'authrim_session=sess_runtime_1' },
          body: {
            step_id: 'session-check:step',
            node_id: 'session-check',
            contract_hash: startData.contract_hash,
            signature: startData.signature,
          },
        })
      );
      const data = await readJson(response);

      // A request that cannot be read is asked for again, not decided on.
      expect(response.status).toBe(reauthIssuedAt instanceof Error ? 503 : 200);
      expect(mocks.readAuthorizationChallengeFreshness).toHaveBeenCalledWith(
        expect.anything(),
        expect.any(String),
        'reauth_challenge_1'
      );
      if (reauthIssuedAt instanceof Error) {
        expect(data.error).toBe('temporarily_unavailable');
      } else if (nextStepId) {
        expect(data.completed).toBe(false);
        expect(data.step).toMatchObject({ id: nextStepId });
      } else {
        expect(data.completed).toBe(true);
        expect(data.step).toBeNull();
      }
    }
  );

  it('prefers the completion branch matching the active protocol when handles overlap', async () => {
    const { data: startData } = await startInteraction({ flow_kind: 'login' }, sessionCheckRuntime);
    resetAdapter();
    mockSubmitQueries({
      expiresAt: Number((startData.interaction as Record<string, unknown>).expires_at),
      contractHash: String(startData.contract_hash),
      signature: String(startData.signature),
      currentNodeId: 'session-check',
      currentStepId: 'session-check:step',
      stepState: 'pending',
      runtimeSnapshot: mixedProtocolCompletionRuntime,
      editorSnapshot: mixedProtocolCompletionEditor,
      clientId: 'client_1',
      context: {
        protocol: 'oidc',
        target_type: 'oidc_client',
        target_id: 'client_1',
        client_id: 'client_1',
      },
    });
    mocks.sessionStore.getSessionRpc.mockResolvedValue({
      userId: 'user_1',
      expiresAt: Date.now() + 60_000,
      createdAt: 1_700_000_000_000,
      data: { authTime: 1_700_000_123 },
    });

    const response = await loginRuntimeInteractionSubmitHandler(
      createContext({
        params: { interaction_id: 'interaction_1' },
        headers: { Cookie: 'authrim_session=sess_runtime_1' },
        body: {
          step_id: 'session-check:step',
          node_id: 'session-check',
          contract_hash: startData.contract_hash,
          signature: startData.signature,
        },
      })
    );
    const data = await readJson(response);

    expect(response.status).toBe(200);
    expect(data.completed).toBe(true);
    expect(data.output).toMatchObject({
      protocol_continuation: {
        protocol: 'oidc',
        completion_block: {
          id: 'oidc-authorization-completion',
          protocol: 'oidc',
          purpose: 'authorization',
        },
      },
    });
  });

  it('looks through a consent step to its completion when picking the protocol branch', async () => {
    // The console puts a consent step before each completion: the protocol is the completion's.
    const consentStep = (completion: string) => ({
      id: `sign-in-consent-${completion}:step`,
      source_node_id: `sign-in-consent-${completion}`,
      component: 'consent_policy' as const,
      render: true,
      config: { statements: [{ statement_id: 'tos', required: true }] },
    });
    const steps = mixedProtocolCompletionRuntime.ui.steps;
    const runtimeSnapshot: FlowRuntimeContract = {
      ...mixedProtocolCompletionRuntime,
      ui: {
        steps: [
          steps[0],
          consentStep('saml-complete'),
          steps[1],
          consentStep('oidc-complete'),
          steps[2],
        ],
      },
    };
    const editorSnapshot = {
      nodes: [
        { id: 'session-check', type: 'session_check' },
        { id: 'sign-in-consent-saml-complete', type: 'consent' },
        { id: 'saml-complete', type: 'complete' },
        { id: 'sign-in-consent-oidc-complete', type: 'consent' },
        { id: 'oidc-complete', type: 'complete' },
      ],
      edges: [
        {
          id: 'edge_session_saml',
          source: 'session-check',
          target: 'sign-in-consent-saml-complete',
          source_handle: 'continue',
        },
        {
          id: 'edge_session_oidc',
          source: 'session-check',
          target: 'sign-in-consent-oidc-complete',
          source_handle: 'continue',
        },
        {
          id: 'sign-in-consent-saml-complete:accepted',
          source: 'sign-in-consent-saml-complete',
          target: 'saml-complete',
          source_handle: 'accepted',
        },
        {
          id: 'sign-in-consent-oidc-complete:accepted',
          source: 'sign-in-consent-oidc-complete',
          target: 'oidc-complete',
          source_handle: 'accepted',
        },
      ],
    };
    const { data: startData } = await startInteraction({ flow_kind: 'login' }, sessionCheckRuntime);
    resetAdapter();
    mockSubmitQueries({
      expiresAt: Number((startData.interaction as Record<string, unknown>).expires_at),
      contractHash: String(startData.contract_hash),
      signature: String(startData.signature),
      currentNodeId: 'session-check',
      currentStepId: 'session-check:step',
      stepState: 'pending',
      runtimeSnapshot,
      editorSnapshot,
      clientId: 'client_1',
      context: {
        protocol: 'oidc',
        target_type: 'oidc_client',
        target_id: 'client_1',
        client_id: 'client_1',
      },
    });
    mocks.sessionStore.getSessionRpc.mockResolvedValue({
      userId: 'user_1',
      expiresAt: Date.now() + 60_000,
      createdAt: 1_700_000_000_000,
      data: { authTime: 1_700_000_123 },
    });

    const response = await loginRuntimeInteractionSubmitHandler(
      createContext({
        params: { interaction_id: 'interaction_1' },
        headers: { Cookie: 'authrim_session=sess_runtime_1' },
        body: {
          step_id: 'session-check:step',
          node_id: 'session-check',
          contract_hash: startData.contract_hash,
          signature: startData.signature,
        },
      })
    );
    const data = await readJson(response);

    // Nothing left to agree to here (the person has no open statements in this test), so the
    // consent step goes on by itself: to the OIDC completion, not the SAML one listed first.
    expect(response.status).toBe(200);
    expect(data.completed).toBe(true);
    expect(data.output).toMatchObject({
      protocol_continuation: {
        protocol: 'oidc',
        completion_block: { id: 'oidc-authorization-completion', protocol: 'oidc' },
      },
    });
  });

  it('looks through a condition and its consent step, judging the person the session found', async () => {
    // A consent step shown to some people only has a condition node before it.
    const when = (completion: string) => ({
      id: `sign-in-when-${completion}:step`,
      source_node_id: `sign-in-when-${completion}`,
      component: 'condition' as const,
      render: false,
      config: {
        conditions: {
          rows: [
            {
              id: 'show',
              condition: {
                type: 'user.attribute',
                attribute: 'nationality',
                operator: 'ne',
                value: 'JP',
              },
              output_handle: 'show',
            },
          ],
          otherwise: { output_handle: 'skip' },
        },
      },
    });
    const consentStep = (completion: string) => ({
      id: `sign-in-consent-${completion}:step`,
      source_node_id: `sign-in-consent-${completion}`,
      component: 'consent_policy' as const,
      render: true,
      config: { statements: [{ statement_id: 'tos', required: true }] },
    });
    const steps = mixedProtocolCompletionRuntime.ui.steps;
    const runtimeSnapshot: FlowRuntimeContract = {
      ...mixedProtocolCompletionRuntime,
      ui: {
        steps: [
          steps[0],
          when('saml-complete'),
          consentStep('saml-complete'),
          steps[1],
          when('oidc-complete'),
          consentStep('oidc-complete'),
          steps[2],
        ],
      },
    };
    const chain = (completion: string) => [
      {
        id: `w-${completion}-show`,
        source: `sign-in-when-${completion}`,
        target: `sign-in-consent-${completion}`,
        source_handle: 'show',
      },
      {
        id: `w-${completion}-skip`,
        source: `sign-in-when-${completion}`,
        target: completion,
        source_handle: 'skip',
      },
      {
        id: `c-${completion}`,
        source: `sign-in-consent-${completion}`,
        target: completion,
        source_handle: 'accepted',
      },
    ];
    const editorSnapshot = {
      nodes: [
        { id: 'session-check', type: 'session_check' },
        { id: 'sign-in-when-saml-complete', type: 'condition' },
        { id: 'sign-in-consent-saml-complete', type: 'consent' },
        { id: 'saml-complete', type: 'complete' },
        { id: 'sign-in-when-oidc-complete', type: 'condition' },
        { id: 'sign-in-consent-oidc-complete', type: 'consent' },
        { id: 'oidc-complete', type: 'complete' },
      ],
      edges: [
        {
          id: 'edge_session_saml',
          source: 'session-check',
          target: 'sign-in-when-saml-complete',
          source_handle: 'continue',
        },
        {
          id: 'edge_session_oidc',
          source: 'session-check',
          target: 'sign-in-when-oidc-complete',
          source_handle: 'continue',
        },
        ...chain('saml-complete'),
        ...chain('oidc-complete'),
      ],
    };
    const { data: startData } = await startInteraction({ flow_kind: 'login' }, sessionCheckRuntime);
    resetAdapter();
    mockSubmitQueries({
      expiresAt: Number((startData.interaction as Record<string, unknown>).expires_at),
      contractHash: String(startData.contract_hash),
      signature: String(startData.signature),
      currentNodeId: 'session-check',
      currentStepId: 'session-check:step',
      stepState: 'pending',
      runtimeSnapshot,
      editorSnapshot,
      clientId: 'client_1',
      context: {
        protocol: 'oidc',
        target_type: 'oidc_client',
        target_id: 'client_1',
        client_id: 'client_1',
      },
    });
    mocks.sessionStore.getSessionRpc.mockResolvedValue({
      userId: 'user_1',
      expiresAt: Date.now() + 60_000,
      createdAt: 1_700_000_000_000,
      data: { authTime: 1_700_000_123 },
    });
    mocks.resolveAccountCoreDataContext.mockResolvedValue({
      coreDb: {
        query: vi.fn(async () => []),
        queryOne: vi.fn(),
        execute: vi.fn(),
        batch: vi.fn(),
        transaction: vi.fn(),
        isHealthy: vi.fn(),
        getType: () => 'mock',
        close: vi.fn(),
      },
    });
    mocks.readConditionAttributes.mockResolvedValue({ nationality: 'US' });

    const response = await loginRuntimeInteractionSubmitHandler(
      createContext({
        params: { interaction_id: 'interaction_1' },
        headers: { Cookie: 'authrim_session=sess_runtime_1' },
        body: {
          step_id: 'session-check:step',
          node_id: 'session-check',
          contract_hash: startData.contract_hash,
          signature: startData.signature,
        },
      })
    );
    const data = await readJson(response);

    expect(response.status).toBe(200);
    // The interaction started with nobody: the condition reads the person the session found.
    expect(mocks.readConditionAttributes).toHaveBeenCalledWith(['nationality']);
    expect(data.output).toMatchObject({
      protocol_continuation: { protocol: 'oidc', completion_block: { protocol: 'oidc' } },
    });
  });

  it("carries a statement's presentation override to the shown item, beside what it asks", async () => {
    const withOverride: FlowRuntimeContract = {
      ...consentRuntime,
      ui: {
        steps: [
          {
            ...consentRuntime.ui.steps[0],
            config: {
              statements: [
                {
                  statement_id: 'statement_terms',
                  required: true,
                  display: 'modal',
                  require_scroll: true,
                },
              ],
            },
          },
          consentRuntime.ui.steps[1],
        ],
      },
    };
    mocks.statementFake.seed({ id: 'statement_terms', slug: 'terms_of_service' });
    const overridden = await startInteraction(
      { flow_kind: 'registration', client_id: 'client_1', requested_scope: 'openid profile' },
      withOverride
    );
    const itemOf = (data: Record<string, unknown>) =>
      (
        (data.contract as FlowRuntimeContract).ui.steps[0]?.content?.consent_policy as {
          items: Array<Record<string, unknown>>;
        }
      ).items[0];
    expect(itemOf(overridden.data)).toMatchObject({
      statement_id: 'statement_terms',
      is_required: true,
      text_display: 'modal',
      require_scroll: true,
    });
  });

  it('records the answer in the account when a consent step is submitted', async () => {
    const { data: startData } = await startInteraction(
      {
        flow_kind: 'registration',
        client_id: 'client_1',
        requested_scope: 'openid profile',
      },
      consentRuntime
    );
    resetAdapter();
    mockSubmitQueries({
      expiresAt: Number((startData.interaction as Record<string, unknown>).expires_at),
      contractHash: String(startData.contract_hash),
      signature: String(startData.signature),
      currentNodeId: 'consent',
      currentStepId: 'consent:step',
      stepState: 'waiting_input',
      runtimeSnapshot: consentRuntime,
      clientId: 'client_1',
      context: {
        protocol: 'oidc',
        target_type: 'oidc_client',
        target_id: 'client_1',
        client_id: 'client_1',
        requested_scope: ['openid', 'profile'],
      },
    });
    mocks.statementFake.seed({ id: 'statement_terms', slug: 'terms_of_service' });
    mocks.sessionStore.getSessionRpc.mockResolvedValueOnce({
      userId: 'user_1',
      expiresAt: Date.now() + 60_000,
      createdAt: 1_700_000_000_000,
      data: { authTime: 1_700_000_123 },
    });

    const response = await loginRuntimeInteractionSubmitHandler(
      createContext({
        params: { interaction_id: 'interaction_1' },
        headers: {
          Cookie: 'authrim_session=sess_runtime_1',
          'User-Agent': 'Vitest',
        },
        body: {
          step_id: 'consent:step',
          node_id: 'consent',
          contract_hash: startData.contract_hash,
          signature: startData.signature,
          input: {
            consent_item_decisions: {
              statement_terms: 'granted',
            },
          },
        },
      })
    );
    const data = await readJson(response);

    expect(response.status).toBe(200);
    expect(data.completed).toBe(true);
    expect(data.step).toBeNull();
    // The answer is the subject's own, kept with the account: one record per statement, in the
    // version that was shown, and not a consent_records row of the Flow.
    expect(mocks.statementFake.writes).toEqual([
      {
        userId: 'user_1',
        statementId: 'statement_terms',
        decision: 'granted',
        version: '20260701',
        versionId: 'statement_terms_v1',
        clientId: 'client_1',
      },
    ]);
    expect(mocks.statementFake.record('user_1', 'statement_terms')).toMatchObject({
      status: 'granted',
      version: '20260701',
    });
    expect(mocks.coreAdapter.execute).not.toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO consent_records'),
      expect.anything()
    );
  });

  it("does not record consent for another user's session once the interaction is bound to a user", async () => {
    const { data: startData } = await startInteraction(
      { flow_kind: 'registration', client_id: 'client_1', requested_scope: 'openid profile' },
      consentRuntime
    );
    resetAdapter();
    mockSubmitQueries({
      expiresAt: Number((startData.interaction as Record<string, unknown>).expires_at),
      contractHash: String(startData.contract_hash),
      signature: String(startData.signature),
      currentNodeId: 'consent',
      currentStepId: 'consent:step',
      stepState: 'waiting_input',
      runtimeSnapshot: consentRuntime,
      clientId: 'client_1',
      userId: 'user_1',
      context: {
        protocol: 'oidc',
        target_type: 'oidc_client',
        target_id: 'client_1',
        client_id: 'client_1',
        requested_scope: ['openid', 'profile'],
      },
    });
    mocks.statementFake.seed({ id: 'statement_terms', slug: 'terms_of_service' });
    // A session another tab made for someone else.
    mocks.sessionStore.getSessionRpc.mockResolvedValue({
      userId: 'user_2',
      expiresAt: Date.now() + 60_000,
      createdAt: 1_700_000_000_000,
      data: { authTime: 1_700_000_123 },
    });

    const response = await loginRuntimeInteractionSubmitHandler(
      createContext({
        params: { interaction_id: 'interaction_1' },
        headers: { Cookie: 'authrim_session=sess_runtime_1', 'User-Agent': 'Vitest' },
        body: {
          step_id: 'consent:step',
          node_id: 'consent',
          contract_hash: startData.contract_hash,
          signature: startData.signature,
          input: { consent_item_decisions: { statement_terms: 'granted' } },
        },
      })
    );
    const data = await readJson(response);

    expect(response.status).toBe(403);
    expect(data.error).toBe('access_denied');
    expect(mocks.statementFake.writes).toEqual([]);
    expect(mocks.processConsentItemDecisions).not.toHaveBeenCalled();
    expect(mocks.coreAdapter.batch).not.toHaveBeenCalled();
  });

  it('skips a consent step when every statement it asks for is already answered in the account', async () => {
    const { data: startData } = await startInteraction(
      {
        flow_kind: 'login',
        client_id: 'client_1',
        requested_scope: 'openid profile',
      },
      acceptedConsentRuntime
    );
    resetAdapter();
    mockSubmitQueries({
      expiresAt: Number((startData.interaction as Record<string, unknown>).expires_at),
      contractHash: String(startData.contract_hash),
      signature: String(startData.signature),
      currentNodeId: 'auth',
      currentStepId: 'auth:step',
      stepState: 'waiting_input',
      runtimeSnapshot: acceptedConsentRuntime,
      editorSnapshot: acceptedConsentEditor,
      clientId: 'client_1',
      context: {
        protocol: 'oidc',
        target_type: 'oidc_client',
        target_id: 'client_1',
        client_id: 'client_1',
        requested_scope: ['openid', 'profile'],
      },
    });
    // The app's row, read to select its Mapping Set (none: no Destination Profile fields).
    mocks.coreAdapter.queryOne.mockResolvedValueOnce({ identity_mapping: null });
    mocks.statementFake.seed({ id: 'statement_terms', slug: 'terms_of_service' });
    mocks.statementFake.answer('user_1', 'statement_terms');
    mocks.sessionStore.getSessionRpc.mockResolvedValueOnce({
      userId: 'user_1',
      expiresAt: Date.now() + 60_000,
      createdAt: 1_700_000_000_000,
      data: { authTime: 1_700_000_123 },
    });

    const response = await loginRuntimeInteractionSubmitHandler(
      createContext({
        params: { interaction_id: 'interaction_1' },
        headers: { Cookie: 'authrim_session=sess_runtime_1' },
        body: {
          step_id: 'auth:step',
          node_id: 'auth',
          selected_handle: 'passkey',
          contract_hash: startData.contract_hash,
          signature: startData.signature,
        },
      })
    );
    const data = await readJson(response);

    expect(response.status).toBe(200);
    expect(data.completed).toBe(true);
    expect(data.step).toBeNull();
    expect(mocks.statementFake.writes).toEqual([]);
  });

  describe('answers to the statements of a consent step', () => {
    const twoStatements: FlowRuntimeContract = {
      flow_kind: 'login',
      ui: {
        steps: [
          {
            id: 'consent:step',
            source_node_id: 'consent',
            component: 'consent_policy',
            render: true,
            config: {
              statements: [
                { statement_id: 'statement_terms', required: true },
                { statement_id: 'statement_news', required: false },
              ],
            },
          },
          consentRuntime.ui.steps[1],
        ],
      },
    };

    async function submitConsent(
      decisions: Record<string, string>,
      setup: () => void = () => undefined
    ) {
      const { data: startData } = await startInteraction(
        { flow_kind: 'registration', client_id: 'client_1', requested_scope: 'openid' },
        twoStatements
      );
      resetAdapter();
      mockSubmitQueries({
        expiresAt: Number((startData.interaction as Record<string, unknown>).expires_at),
        contractHash: String(startData.contract_hash),
        signature: String(startData.signature),
        currentNodeId: 'consent',
        currentStepId: 'consent:step',
        stepState: 'waiting_input',
        runtimeSnapshot: twoStatements,
        clientId: 'client_1',
        context: {
          protocol: 'oidc',
          target_type: 'oidc_client',
          target_id: 'client_1',
          client_id: 'client_1',
          requested_scope: ['openid'],
        },
      });
      mocks.statementFake.seed({ id: 'statement_terms', slug: 'terms_of_service' });
      mocks.statementFake.seed({ id: 'statement_news', slug: 'news', category: 'marketing' });
      setup();
      mocks.sessionStore.getSessionRpc.mockResolvedValueOnce({
        userId: 'user_1',
        expiresAt: Date.now() + 60_000,
        createdAt: 1_700_000_000_000,
        data: { authTime: 1_700_000_123 },
      });
      const response = await loginRuntimeInteractionSubmitHandler(
        createContext({
          params: { interaction_id: 'interaction_1' },
          headers: { Cookie: 'authrim_session=sess_runtime_1', 'User-Agent': 'Vitest' },
          body: {
            step_id: 'consent:step',
            node_id: 'consent',
            contract_hash: startData.contract_hash,
            signature: startData.signature,
            input: { consent_item_decisions: decisions },
          },
        })
      );
      return { response, data: await readJson(response) };
    }

    it('records an optional statement that is declined as declined, beside the one agreed to', async () => {
      const { response } = await submitConsent({
        statement_terms: 'granted',
        statement_news: 'denied',
      });
      expect(response.status).toBe(200);
      expect(mocks.statementFake.writes.map((w) => [w.statementId, w.decision])).toEqual([
        ['statement_terms', 'granted'],
        ['statement_news', 'denied'],
      ]);
      expect(mocks.statementFake.record('user_1', 'statement_news')).toMatchObject({
        status: 'denied',
      });
    });

    it('records nothing when a required statement is not agreed to', async () => {
      const { response, data } = await submitConsent({
        statement_terms: 'denied',
        statement_news: 'granted',
      });
      expect(response.status).toBe(400);
      expect(data.error).toBe('consent_required');
      expect(mocks.statementFake.writes).toEqual([]);
    });

    it('neither asks for nor records again a statement already agreed to', async () => {
      const { response } = await submitConsent(
        { statement_terms: 'granted', statement_news: 'denied' },
        () => mocks.statementFake.answer('user_1', 'statement_news')
      );
      expect(response.status).toBe(200);
      expect(mocks.statementFake.writes.map((w) => w.statementId)).toEqual(['statement_terms']);
      expect(mocks.statementFake.record('user_1', 'statement_news')).toMatchObject({
        status: 'granted',
      });
    });

    it('answers a write refused by the statement consent transition like a changed document', async () => {
      const { response, data } = await submitConsent({ statement_terms: 'granted' }, () =>
        mocks.processConsentItemDecisions.mockRejectedValueOnce(
          new Error('statement_consent_transition_rejected')
        )
      );
      expect(response.status).toBe(400);
      expect(data.error).toBe('consent_changed');
    });

    it('asks again, recording nothing, when a statement was published anew after it was shown', async () => {
      const { response, data } = await submitConsent(
        { statement_terms: 'granted', statement_news: 'denied' },
        () =>
          // The write finds a version other than the one shown.
          mocks.processConsentItemDecisions.mockRejectedValueOnce(new Error('document_changed'))
      );
      expect(response.status).toBe(400);
      expect(data.error).toBe('consent_changed');
      expect(mocks.statementFake.writes).toEqual([]);
    });
  });

  describe('a statement the subject answered before', () => {
    /** The sign-in step is submitted by user_1; the consent step after it asks for statement_terms. */
    async function afterSignIn(setup: () => void, required = true) {
      const runtimeSnapshot: FlowRuntimeContract = {
        ...acceptedConsentRuntime,
        ui: {
          steps: acceptedConsentRuntime.ui.steps.map((step) =>
            step.component === 'consent_policy'
              ? {
                  ...step,
                  config: { statements: [{ statement_id: 'statement_terms', required }] },
                }
              : step
          ),
        },
      };
      const { data: startData } = await startInteraction(
        { flow_kind: 'login', client_id: 'client_1', requested_scope: 'openid profile' },
        runtimeSnapshot
      );
      resetAdapter();
      mockSubmitQueries({
        expiresAt: Number((startData.interaction as Record<string, unknown>).expires_at),
        contractHash: String(startData.contract_hash),
        signature: String(startData.signature),
        currentNodeId: 'auth',
        currentStepId: 'auth:step',
        stepState: 'waiting_input',
        runtimeSnapshot,
        editorSnapshot: acceptedConsentEditor,
        clientId: 'client_1',
        context: {
          protocol: 'oidc',
          target_type: 'oidc_client',
          target_id: 'client_1',
          client_id: 'client_1',
          requested_scope: ['openid', 'profile'],
        },
      });
      mocks.coreAdapter.queryOne.mockResolvedValueOnce({ identity_mapping: null });
      mocks.statementFake.seed({ id: 'statement_terms', slug: 'terms_of_service' });
      setup();
      mocks.sessionStore.getSessionRpc.mockResolvedValueOnce({
        userId: 'user_1',
        expiresAt: Date.now() + 60_000,
        createdAt: 1_700_000_000_000,
        data: { authTime: 1_700_000_123 },
      });
      const response = await loginRuntimeInteractionSubmitHandler(
        createContext({
          params: { interaction_id: 'interaction_1' },
          headers: { Cookie: 'authrim_session=sess_runtime_1' },
          body: {
            step_id: 'auth:step',
            node_id: 'auth',
            selected_handle: 'passkey',
            contract_hash: startData.contract_hash,
            signature: startData.signature,
          },
        })
      );
      expect(response.status).toBe(200);
      return readJson(response);
    }

    const askedAgain = (data: Record<string, unknown>) =>
      expect(data.step).toMatchObject({
        id: 'consent:step',
        content: { consent_policy: { items: [{ statement_id: 'statement_terms' }] } },
      });

    it('is asked when the subject has no record of it', async () => {
      askedAgain(await afterSignIn(() => undefined));
    });

    it('is asked again when the record is of a version before the one agreement is required from', async () => {
      askedAgain(
        await afterSignIn(() => {
          mocks.statementFake.seed({
            id: 'statement_terms',
            slug: 'terms_of_service',
            version: '20260901',
            required_consent_version: '20260801',
          });
          mocks.statementFake.answer('user_1', 'statement_terms', { version: '20260701' });
        })
      );
    });

    it('is not asked again when the record is of a version since that boundary, though not the current one', async () => {
      const data = await afterSignIn(() => {
        mocks.statementFake.seed({
          id: 'statement_terms',
          slug: 'terms_of_service',
          version: '20260901',
          required_consent_version: '20260801',
        });
        mocks.statementFake.answer('user_1', 'statement_terms', { version: '20260815' });
      });
      expect(data.completed).toBe(true);
    });

    it('is asked again when the agreement has been withdrawn', async () => {
      askedAgain(
        await afterSignIn(() =>
          mocks.statementFake.answer('user_1', 'statement_terms', { status: 'withdrawn' })
        )
      );
    });

    it('is asked again when the agreement has expired', async () => {
      askedAgain(
        await afterSignIn(() =>
          mocks.statementFake.answer('user_1', 'statement_terms', { expires_at: Date.now() - 1000 })
        )
      );
    });

    it('is not asked again, when it is optional, once it was declined since the boundary', async () => {
      const data = await afterSignIn(
        () => mocks.statementFake.answer('user_1', 'statement_terms', { status: 'denied' }),
        false
      );
      expect(data.completed).toBe(true);
    });

    it('is asked again, when it is required, though it was declined', async () => {
      askedAgain(
        await afterSignIn(() =>
          mocks.statementFake.answer('user_1', 'statement_terms', { status: 'denied' })
        )
      );
    });
  });

  async function submitWithExistingDestinationConsent(
    existing: Record<string, unknown>,
    request: {
      scope?: string[];
      claims?: string[];
      profileClaims?: Array<Record<string, unknown>>;
    } = {}
  ) {
    const requestedScope = request.scope ?? ['openid'];
    const { data: startData } = await startInteraction(
      {
        flow_kind: 'login',
        client_id: 'client_1',
        requested_scope: requestedScope.join(' '),
      },
      acceptedConsentRuntime
    );
    resetAdapter();
    mockSubmitQueries({
      expiresAt: Number((startData.interaction as Record<string, unknown>).expires_at),
      contractHash: String(startData.contract_hash),
      signature: String(startData.signature),
      currentNodeId: 'auth',
      currentStepId: 'auth:step',
      stepState: 'waiting_input',
      runtimeSnapshot: acceptedConsentRuntime,
      editorSnapshot: acceptedConsentEditor,
      clientId: 'client_1',
      context: {
        protocol: 'oidc',
        target_type: 'oidc_client',
        target_id: 'client_1',
        client_id: 'client_1',
        requested_scope: requestedScope,
        requested_claims: request.claims ?? ['name'],
      },
    });
    mocks.coreAdapter.queryOne
      .mockResolvedValueOnce({
        identity_mapping: JSON.stringify({ fieldMappingSetId: 'set_1' }),
        allow_claims_without_scope: 1,
      })
      .mockResolvedValueOnce({
        id: 'existing_destination_consent_record',
        released_scopes_json: JSON.stringify(requestedScope),
        ...existing,
      });
    mocks.statementFake.seed({ id: 'statement_terms', slug: 'terms_of_service' });
    mocks.statementFake.answer('user_1', 'statement_terms');
    mocks.adminAdapter.queryOne.mockResolvedValueOnce({
      profile_id: 'destination_oidc_1',
      destination_type: 'oidc',
      version_id: 'destination_oidc_version_1',
      schema_json: JSON.stringify({
        claims: request.profileClaims ?? [
          { claimName: 'sub', label: 'Subject', required: true, requiredScopes: ['openid'] },
          { claimName: 'name', label: 'Name', required: false, requiredScopes: ['profile'] },
        ],
      }),
    });
    mocks.sessionStore.getSessionRpc.mockResolvedValueOnce({
      userId: 'user_1',
      expiresAt: Date.now() + 60_000,
      createdAt: 1_700_000_000_000,
      data: { authTime: 1_700_000_123 },
    });

    const response = await loginRuntimeInteractionSubmitHandler(
      createContext({
        env: { DB_ADMIN: mocks.adminAdapter as never },
        params: { interaction_id: 'interaction_1' },
        headers: { Cookie: 'authrim_session=sess_runtime_1' },
        body: {
          step_id: 'auth:step',
          node_id: 'auth',
          selected_handle: 'passkey',
          contract_hash: startData.contract_hash,
          signature: startData.signature,
        },
      })
    );
    const data = await readJson(response);

    expect(response.status).toBe(200);
    return data;
  }

  describe('an OIDC app after the authentication step', () => {
    it.each([
      ['no Destination Profile consent recorded', {}],
      [
        'one that presented only sub',
        { evidence_json: JSON.stringify({ presented_field_keys: ['sub'] }) },
      ],
      ['one that stored no list of strings', { released_claims_json: JSON.stringify([1, 2]) }],
    ])('is not asked Destination Profile fields again, with %s', async (_name, existing) => {
      const data = await submitWithExistingDestinationConsent(existing, { scope: ['openid'] });

      // The information an OIDC app is given is approved on the consent screen, not in the Flow.
      expect(JSON.stringify(data)).not.toContain('"destination_field_consent"');
    });
  });

  it('rejects an unknown selected edge handle instead of falling back to the default branch', async () => {
    const { data: startData } = await startInteraction();
    resetAdapter();
    mockSubmitQueries({
      expiresAt: Number((startData.interaction as Record<string, unknown>).expires_at),
      contractHash: String(startData.contract_hash),
      signature: String(startData.signature),
      currentNodeId: 'auth',
      currentStepId: 'auth:step',
      stepState: 'waiting_input',
      runtimeSnapshot: branchingRuntime,
      editorSnapshot: branchingEditor,
    });

    const response = await loginRuntimeInteractionSubmitHandler(
      createContext({
        params: { interaction_id: 'interaction_1' },
        body: {
          step_id: 'auth:step',
          node_id: 'auth',
          selected_handle: 'twitter',
          contract_hash: startData.contract_hash,
          signature: startData.signature,
        },
      })
    );
    const data = await readJson(response);

    expect(response.status).toBe(400);
    expect(data.error).toBe('authentication_method_unavailable');
    expect(data.error_code).toBe('AR_FLOW_AUTH_METHOD_UNAVAILABLE');
    expect(data.category).toBe('recoverable');
    expect(mocks.coreAdapter.batch).not.toHaveBeenCalled();
  });

  it('returns protocol continuation metadata when the completion step finishes', async () => {
    const { data: startData } = await startInteraction(
      { flow_kind: 'login', client_id: 'client_1', requested_scope: 'openid profile' },
      oidcCompletionRuntime
    );
    resetAdapter();
    mockSubmitQueries({
      expiresAt: Number((startData.interaction as Record<string, unknown>).expires_at),
      contractHash: String(startData.contract_hash),
      signature: String(startData.signature),
      currentNodeId: 'complete',
      currentStepId: 'complete:step',
      stepState: 'waiting_input',
      runtimeSnapshot: oidcCompletionRuntime,
      editorSnapshot: null,
    });

    mocks.sessionStore.getSessionRpc.mockResolvedValue({
      userId: 'user_1',
      expiresAt: Date.now() + 60_000,
      createdAt: 1_700_000_000_000,
      data: { authTime: 1_700_000_123 },
    });

    const response = await loginRuntimeInteractionSubmitHandler(
      createContext({
        params: { interaction_id: 'interaction_1' },
        headers: { Cookie: 'authrim_session=sess_runtime_1' },
        body: {
          step_id: 'complete:step',
          node_id: 'complete',
          selected_handle: 'completed',
          contract_hash: startData.contract_hash,
          signature: startData.signature,
        },
      })
    );
    const data = await readJson(response);

    expect(response.status).toBe(200);
    expect(data.completed).toBe(true);
    expect(data.output).toMatchObject({
      action: 'continue_protocol',
      protocol_continuation: {
        type: 'protocol_continuation',
        protocol: 'oidc',
        flow_id: 'flow_login',
        flow_version_id: 'fv_1',
        interaction_id: 'interaction_1',
        completion_block: {
          id: 'oidc-authorization-completion',
          protocol: 'oidc',
          purpose: 'authorization',
          role: 'output',
        },
      },
    });
  });

  it('returns an OIDC continuation redirect when completion uses an existing session', async () => {
    const { data: startData } = await startInteraction(
      {
        flow_kind: 'login',
        client_id: 'client_1',
        requested_scope: 'openid profile',
        authorization_challenge_id: 'login_challenge_1',
      },
      oidcCompletionRuntime
    );
    resetAdapter();
    mockSubmitQueries({
      expiresAt: Number((startData.interaction as Record<string, unknown>).expires_at),
      contractHash: String(startData.contract_hash),
      signature: String(startData.signature),
      currentNodeId: 'complete',
      currentStepId: 'complete:step',
      stepState: 'waiting_input',
      runtimeSnapshot: oidcCompletionRuntime,
      editorSnapshot: null,
      context: {
        target_type: 'oidc_client',
        target_id: 'client_1',
        client_id: 'client_1',
        authorization_challenge_id: 'login_challenge_1',
      },
    });
    mocks.coreAdapter.queryOne.mockResolvedValueOnce(null);
    mocks.coreAdapter.query.mockResolvedValueOnce([
      { step_id: 'complete:step', selected_handle: 'completed' },
    ]);
    mocks.sessionStore.getSessionRpc
      .mockResolvedValueOnce({
        userId: 'user_1',
        expiresAt: Date.now() + 60_000,
        createdAt: 1_700_000_000_000,
        data: { authTime: 1_700_000_123 },
      })
      .mockResolvedValueOnce({
        userId: 'user_1',
        expiresAt: Date.now() + 60_000,
        createdAt: 1_700_000_000_000,
        data: { authTime: 1_700_000_123 },
      });
    mocks.consumeAuthorizationChallengeContinuation.mockResolvedValueOnce({
      type: 'login',
      redirectUrl: 'https://first.test.authrim.com/authorize?_confirmation_challenge=confirm_1',
    });

    const response = await loginRuntimeInteractionSubmitHandler(
      createContext({
        params: { interaction_id: 'interaction_1' },
        headers: { Cookie: 'authrim_session=sess_runtime_1' },
        url: 'https://first.test.authrim.com/api/v1/login/interactions/interaction_1/submit',
        body: {
          step_id: 'complete:step',
          node_id: 'complete',
          selected_handle: 'completed',
          contract_hash: startData.contract_hash,
          signature: startData.signature,
        },
      })
    );
    const data = await readJson(response);

    expect(response.status).toBe(200);
    expect(data.output).toMatchObject({
      action: 'continue_protocol',
      redirect_url: 'https://first.test.authrim.com/authorize?_confirmation_challenge=confirm_1',
      protocol_continuation: {
        protocol: 'oidc',
        authorization_challenge_id: 'login_challenge_1',
      },
    });
    expect(mocks.consumeAuthorizationChallengeContinuation).toHaveBeenCalledWith(
      expect.any(Object),
      'tenant_test',
      'login_challenge_1',
      'user_1',
      1_700_000_123,
      'https://first.test.authrim.com',
      // The session's recorded method (its amr) and proof time; this fixture records neither.
      undefined,
      undefined
    );
  });

  it("refuses to continue with a session that is not the interaction user's", async () => {
    const { data: startData } = await startInteraction(
      {
        flow_kind: 'login',
        client_id: 'client_1',
        requested_scope: 'openid profile',
        authorization_challenge_id: 'login_challenge_1',
      },
      oidcCompletionRuntime
    );
    resetAdapter();
    mockSubmitQueries({
      expiresAt: Number((startData.interaction as Record<string, unknown>).expires_at),
      contractHash: String(startData.contract_hash),
      signature: String(startData.signature),
      currentNodeId: 'complete',
      currentStepId: 'complete:step',
      stepState: 'waiting_input',
      runtimeSnapshot: oidcCompletionRuntime,
      editorSnapshot: null,
      userId: 'user_1',
      context: {
        target_type: 'oidc_client',
        target_id: 'client_1',
        client_id: 'client_1',
        authorization_challenge_id: 'login_challenge_1',
      },
    });
    mocks.coreAdapter.queryOne.mockResolvedValueOnce(null);
    mocks.coreAdapter.query.mockResolvedValueOnce([
      { step_id: 'complete:step', selected_handle: 'completed' },
    ]);
    mocks.sessionStore.getSessionRpc.mockResolvedValueOnce({
      userId: 'user_2',
      expiresAt: Date.now() + 60_000,
      createdAt: 1_700_000_000_000,
      data: { authTime: 1_700_000_123 },
    });

    const response = await loginRuntimeInteractionSubmitHandler(
      createContext({
        params: { interaction_id: 'interaction_1' },
        headers: { Cookie: 'authrim_session=sess_runtime_1' },
        url: 'https://first.test.authrim.com/api/v1/login/interactions/interaction_1/submit',
        body: {
          step_id: 'complete:step',
          node_id: 'complete',
          selected_handle: 'completed',
          contract_hash: startData.contract_hash,
          signature: startData.signature,
        },
      })
    );
    expect(response.status).toBe(403);
    expect(mocks.consumeAuthorizationChallengeContinuation).not.toHaveBeenCalled();
  });

  it('returns an OIDC continuation redirect after an authentication method step completes', async () => {
    const { data: startData } = await startInteraction(
      {
        flow_kind: 'login',
        client_id: 'client_1',
        requested_scope: 'openid profile',
        authorization_challenge_id: 'login_challenge_1',
      },
      oidcAuthCompletionRuntime
    );
    resetAdapter();
    mockSubmitQueries({
      expiresAt: Number((startData.interaction as Record<string, unknown>).expires_at),
      contractHash: String(startData.contract_hash),
      signature: String(startData.signature),
      currentNodeId: 'complete',
      currentStepId: 'complete:step',
      stepState: 'waiting_input',
      runtimeSnapshot: oidcAuthCompletionRuntime,
      editorSnapshot: null,
      context: {
        target_type: 'oidc_client',
        target_id: 'client_1',
        client_id: 'client_1',
        authorization_challenge_id: 'login_challenge_1',
      },
    });
    mocks.coreAdapter.query.mockResolvedValueOnce([
      { step_id: 'auth:step', selected_handle: 'external:github' },
    ]);
    mocks.sessionStore.getSessionRpc
      .mockResolvedValueOnce({
        userId: 'user_1',
        expiresAt: Date.now() + 60_000,
        createdAt: 1_700_000_000_000,
        data: { authTime: 1_700_000_123 },
      })
      .mockResolvedValueOnce({
        userId: 'user_1',
        expiresAt: Date.now() + 60_000,
        createdAt: 1_700_000_000_000,
        data: { authTime: 1_700_000_123 },
      });
    mocks.consumeAuthorizationChallengeContinuation.mockResolvedValueOnce({
      type: 'login',
      redirectUrl: 'https://first.test.authrim.com/authorize?_confirmation_challenge=confirm_1',
    });

    const response = await loginRuntimeInteractionSubmitHandler(
      createContext({
        params: { interaction_id: 'interaction_1' },
        headers: { Cookie: 'authrim_session=sess_runtime_1' },
        url: 'https://first.test.authrim.com/api/v1/login/interactions/interaction_1/submit',
        body: {
          step_id: 'complete:step',
          node_id: 'complete',
          selected_handle: 'completed',
          contract_hash: startData.contract_hash,
          signature: startData.signature,
        },
      })
    );
    const data = await readJson(response);

    expect(response.status).toBe(200);
    expect(data.output).toMatchObject({
      action: 'continue_protocol',
      redirect_url: 'https://first.test.authrim.com/authorize?_confirmation_challenge=confirm_1',
      protocol_continuation: {
        protocol: 'oidc',
        authorization_challenge_id: 'login_challenge_1',
      },
    });
  });

  describe('a completion waits for someone who is signed in', () => {
    const session = {
      userId: 'user_1',
      expiresAt: Date.now() + 60_000,
      createdAt: 1_700_000_000_000,
      data: { amr: ['email_code'], authTime: 1_700_000_300, proven_at: 1_700_000_300_000 },
    };
    const consentSelectorRuntime: FlowRuntimeContract = {
      flow_kind: 'login',
      ui: {
        steps: [
          {
            id: 'auth:step',
            source_node_id: 'auth',
            component: 'authentication_method_selector',
            render: true,
            config: { statements: [{ statement_id: 'statement_terms', required: true }] },
          },
          oidcAuthCompletionRuntime.ui.steps[1],
        ],
      },
    };

    async function submitStep(options: {
      runtime: FlowRuntimeContract;
      editor?: Record<string, unknown> | null;
      flowKind?: string;
      currentStep: { node: string; step: string };
      handle?: string;
      withSession?: boolean;
      body?: Record<string, unknown>;
      context?: Record<string, unknown>;
      userId?: string;
      authorizationChallengeId?: string;
      /** Mocks for what the step reads, set after the interaction's own rows are mocked. */
      beforeSubmit?: () => void;
      sessionCreatedAt?: number;
      startedAtMs?: number;
      extraSteps?: Array<Record<string, unknown>>;
    }) {
      // A step may be submitted more than once in a test; each starts from a clean state.
      resetAdapter();
      const { data: startData } = await startInteraction(
        {
          flow_kind: options.flowKind ?? 'login',
          client_id: 'client_1',
          requested_scope: 'openid profile',
          ...(options.authorizationChallengeId
            ? { authorization_challenge_id: options.authorizationChallengeId }
            : {}),
        },
        options.runtime,
        options.editor ?? null
      );
      resetAdapter();
      mockSubmitQueries({
        expiresAt: Number((startData.interaction as Record<string, unknown>).expires_at),
        contractHash: String(startData.contract_hash),
        signature: String(startData.signature),
        currentNodeId: options.currentStep.node,
        currentStepId: options.currentStep.step,
        stepState: 'waiting_input',
        runtimeSnapshot: options.runtime,
        editorSnapshot: options.editor ?? null,
        clientId: 'client_1',
        userId: options.userId,
        extraSteps: options.extraSteps,
        context: {
          target_type: 'oidc_client',
          target_id: 'client_1',
          client_id: 'client_1',
          started_at_ms: options.startedAtMs ?? Date.now() - 1000,
          ...(options.authorizationChallengeId
            ? { authorization_challenge_id: options.authorizationChallengeId }
            : {}),
          ...options.context,
        },
      });
      options.beforeSubmit?.();
      mocks.sessionStore.getSessionRpc.mockResolvedValue(
        options.withSession
          ? { ...session, createdAt: options.sessionCreatedAt ?? session.createdAt }
          : null
      );
      if (!mocks.consumeAuthorizationChallengeContinuation.getMockImplementation()) {
        mocks.consumeAuthorizationChallengeContinuation.mockResolvedValue({
          type: 'login',
          redirectUrl: 'https://first.test.authrim.com/authorize?_confirmation_challenge=confirm_1',
        });
      }
      const response = await loginRuntimeInteractionSubmitHandler(
        createContext({
          params: { interaction_id: 'interaction_1' },
          headers: options.withSession ? { Cookie: 'authrim_session=sess_runtime_1' } : {},
          url: 'https://first.test.authrim.com/api/v1/login/interactions/interaction_1/submit',
          body: {
            step_id: options.currentStep.step,
            node_id: options.currentStep.node,
            selected_handle: options.handle,
            contract_hash: startData.contract_hash,
            signature: startData.signature,
            ...options.body,
          },
        })
      );
      return { response, data: await readJson(response) };
    }

    function interactionUserWasSet() {
      return mocks.coreAdapter.execute.mock.calls.some(
        ([sql]) => typeof sql === 'string' && sql.includes('SET user_id = COALESCE(user_id')
      );
    }

    /** What the interaction's transaction ran, as [sql, params]. */
    const transactionStatements = () => txExecuteCalls;

    const expectNothingWritten = () => {
      expect(mocks.coreAdapter.batch).not.toHaveBeenCalled();
      expect(mocks.consumeAuthorizationChallengeContinuation).not.toHaveBeenCalled();
      expect(
        mocks.coreAdapter.execute.mock.calls.filter(([sql]) =>
          String(sql).includes('user_id IS NULL')
        )
      ).toEqual([]);
    };

    const auditEventTypes = () => mocks.emitLog.mock.calls.map(([, input]) => input.row.event_type);

    it.each([
      [
        'a login Flow',
        'login',
        oidcAuthCompletionRuntime,
        null,
        { node: 'auth', step: 'auth:step' },
        'mail_otp',
      ],
      [
        'a registration Flow (the account action is skipped)',
        'registration',
        implicitAccountActionRuntime,
        implicitAccountActionEditor,
        { node: 'auth', step: 'auth:step' },
        'passkey',
      ],
    ])(
      'keeps %s at its completion after a method is chosen before anyone is signed in',
      async (_label, flowKind, runtime, editor, currentStep, handle) => {
        const { response, data } = await submitStep({
          runtime,
          editor,
          flowKind,
          currentStep,
          handle,
        });

        expect(response.status).toBe(200);
        expect(data.completed).toBe(false);
        expect(data.interaction).toMatchObject({
          state: 'active',
          current_step_id: 'complete:step',
        });
        expect(data.step).toMatchObject({ id: 'complete:step', component: 'completion' });
        expect(data.output).toBeNull();
        expect(mocks.consumeAuthorizationChallengeContinuation).not.toHaveBeenCalled();
        // The interaction is not recorded as complete before anyone has signed in.
        expect(auditEventTypes()).toEqual(
          expect.arrayContaining(['flow.auth_method.selected', 'flow.node.entered'])
        );
        expect(auditEventTypes()).not.toContain('flow.interaction.completed');
        expect(auditEventTypes()).not.toContain('flow.output.completed');
      }
    );

    it('answers a completion submitted with no session with a sign-in request and records nothing', async () => {
      const { response, data } = await submitStep({
        runtime: oidcAuthCompletionRuntime,
        currentStep: { node: 'complete', step: 'complete:step' },
        handle: 'completed',
        withSession: false,
      });

      expect(response.status).toBe(401);
      expect(data).toMatchObject({
        error: 'authentication_required',
        category: 'reauthentication_required',
        action: 'reauthenticate',
      });
      expect(mocks.coreAdapter.batch).not.toHaveBeenCalled();
      expect(mocks.consumeAuthorizationChallengeContinuation).not.toHaveBeenCalled();
      expect(auditEventTypes()).toEqual([]);
    });

    it('does not complete a Flow for the protocol-less /login either', async () => {
      const { response } = await submitStep({
        runtime: oidcAuthCompletionRuntime,
        currentStep: { node: 'complete', step: 'complete:step' },
        handle: 'completed',
        context: { protocol: 'direct', target_type: 'tenant', target_id: null, client_id: null },
      });

      expect(response.status).toBe(401);
    });

    it('completes with the continuation once the sign-in has given a session', async () => {
      const { response, data } = await submitStep({
        runtime: oidcAuthCompletionRuntime,
        currentStep: { node: 'complete', step: 'complete:step' },
        handle: 'completed',
        withSession: true,
        authorizationChallengeId: 'login_challenge_1',
      });

      expect(response.status).toBe(200);
      expect(data.completed).toBe(true);
      expect(data.output).toMatchObject({
        action: 'continue_protocol',
        redirect_url: 'https://first.test.authrim.com/authorize?_confirmation_challenge=confirm_1',
      });
      expect(auditEventTypes()).toContain('flow.interaction.completed');
    });

    it('completes a /login without an authorization request for a signed-in browser', async () => {
      const { response, data } = await submitStep({
        runtime: oidcAuthCompletionRuntime,
        currentStep: { node: 'complete', step: 'complete:step' },
        handle: 'completed',
        withSession: true,
        context: { protocol: 'direct', target_type: 'tenant', target_id: null, client_id: null },
      });

      expect(response.status).toBe(200);
      expect(data.completed).toBe(true);
      expect(data.output).toMatchObject({ action: 'complete' });
    });

    it('does not let a session from before a registration began answer it', async () => {
      // The browser holds a session from long ago (another account's, or the same one's): a new
      // registration is not completed by it.
      const { response, data } = await submitStep({
        runtime: implicitAccountActionRuntime,
        editor: implicitAccountActionEditor,
        flowKind: 'registration',
        currentStep: { node: 'auth', step: 'auth:step' },
        handle: 'passkey',
        withSession: true,
      });

      expect(response.status).toBe(200);
      expect(data.completed).toBe(false);
      expect(data.step).toMatchObject({ component: 'completion' });
      expect(mocks.consumeAuthorizationChallengeContinuation).not.toHaveBeenCalled();
    });

    it.each([
      ['within the second the registration began, but before it', 1_700_000_000_100, false],
      ['at the moment it began', 1_700_000_000_900, true],
      ['after it began', 1_700_000_000_950, true],
    ])('judges a session made %s to the millisecond', async (_label, createdAt, answers) => {
      const { data } = await submitStep({
        runtime: implicitAccountActionRuntime,
        editor: implicitAccountActionEditor,
        flowKind: 'registration',
        currentStep: { node: 'auth', step: 'auth:step' },
        handle: 'passkey',
        withSession: true,
        startedAtMs: 1_700_000_000_900,
        sessionCreatedAt: createdAt,
      });

      expect(data.completed).toBe(answers);
    });

    it('lets a session made since the registration began answer it', async () => {
      const { response, data } = await submitStep({
        runtime: implicitAccountActionRuntime,
        editor: implicitAccountActionEditor,
        flowKind: 'registration',
        currentStep: { node: 'auth', step: 'auth:step' },
        handle: 'passkey',
        withSession: true,
        sessionCreatedAt: Date.now() + 1000,
      });

      expect(response.status).toBe(200);
      expect(data.completed).toBe(true);
    });

    it('answers a challenge that is gone and left no confirmation with an expired request, not a sign-in request', async () => {
      const { response, data } = await submitStep({
        runtime: oidcAuthCompletionRuntime,
        currentStep: { node: 'complete', step: 'complete:step' },
        handle: 'completed',
        withSession: true,
        authorizationChallengeId: 'login_challenge_1',
        beforeSubmit: () =>
          mocks.readAuthorizationChallengeFreshness.mockResolvedValue({
            kind: 'login',
            issuedAt: Infinity,
            gone: true,
          }),
      });

      expect(response.status).toBe(400);
      expect(data).toMatchObject({
        error: 'authorization_request_expired',
        action: 'restart_interaction',
      });
      expectNothingWritten();
    });

    it('lets no session answer a challenge that was continued for another user, and writes nothing', async () => {
      const { response, data } = await submitStep({
        runtime: oidcAuthCompletionRuntime,
        currentStep: { node: 'complete', step: 'complete:step' },
        handle: 'completed',
        withSession: true,
        authorizationChallengeId: 'login_challenge_1',
        beforeSubmit: () =>
          mocks.readAuthorizationChallengeFreshness.mockResolvedValue({
            kind: 'login',
            issuedAt: 0,
            confirmedFor: 'user_2',
          }),
      });

      expect(response.status).toBe(401);
      expect(data.error).toBe('authentication_required');
      expectNothingWritten();
    });

    it('ends a session check on a challenge that is gone, instead of signing in', async () => {
      const { data: startData } = await startInteraction(
        { flow_kind: 'login' },
        sessionCheckRuntime
      );
      resetAdapter();
      mockSubmitQueries({
        expiresAt: Number((startData.interaction as Record<string, unknown>).expires_at),
        contractHash: String(startData.contract_hash),
        signature: String(startData.signature),
        currentNodeId: 'session-check',
        currentStepId: 'session-check:step',
        stepState: 'pending',
        runtimeSnapshot: sessionCheckRuntime,
        editorSnapshot: sessionCheckEditor,
        context: { authorization_challenge_id: 'login_challenge_1' },
      });
      mocks.readAuthorizationChallengeFreshness.mockResolvedValue({
        kind: 'login',
        issuedAt: Infinity,
        gone: true,
      });
      mocks.sessionStore.getSessionRpc.mockResolvedValue({
        userId: 'user_1',
        expiresAt: Date.now() + 60_000,
        createdAt: 1_700_000_000_000,
        data: { authTime: 1_700_000_123 },
      });

      const response = await loginRuntimeInteractionSubmitHandler(
        createContext({
          params: { interaction_id: 'interaction_1' },
          headers: { Cookie: 'authrim_session=sess_runtime_1' },
          body: {
            step_id: 'session-check:step',
            node_id: 'session-check',
            contract_hash: startData.contract_hash,
            signature: startData.signature,
          },
        })
      );
      const data = await readJson(response);

      expect(data.error).toBe('authorization_request_expired');
      expect(data.step ?? null).toBeNull();
    });

    it("does not let another user's session answer a re-authentication, whatever is held", async () => {
      const { response, data } = await submitStep({
        runtime: oidcAuthCompletionRuntime,
        currentStep: { node: 'complete', step: 'complete:step' },
        handle: 'completed',
        withSession: true,
        authorizationChallengeId: 'reauth_challenge_1',
        beforeSubmit: () =>
          mocks.readAuthorizationChallengeFreshness.mockResolvedValue({
            kind: 'reauth',
            issuedAt: 1_700_000_000_000,
            subjectUserId: 'user_2',
          }),
      });

      expect(response.status).toBe(401);
      expect(data.error).toBe('authentication_required');
      expect(mocks.coreAdapter.batch).not.toHaveBeenCalled();
      expect(mocks.consumeAuthorizationChallengeContinuation).not.toHaveBeenCalled();
      expect(auditEventTypes()).toEqual([]);
    });

    it('does not complete the interaction when the authorization request cannot be continued', async () => {
      const { response, data } = await submitStep({
        runtime: oidcAuthCompletionRuntime,
        currentStep: { node: 'complete', step: 'complete:step' },
        handle: 'completed',
        withSession: true,
        authorizationChallengeId: 'login_challenge_1',
        beforeSubmit: () =>
          mocks.consumeAuthorizationChallengeContinuation.mockResolvedValue({
            error: new Response(JSON.stringify({ error: 'temporarily_unavailable' }), {
              status: 503,
              headers: { 'Content-Type': 'application/json' },
            }),
          }),
      });

      expect(response.status).toBe(503);
      expect(data.error).toBe('temporarily_unavailable');
      // Nothing is saved as complete or audited as a success: the browser can submit again.
      expect(mocks.coreAdapter.batch).not.toHaveBeenCalled();
      expect(auditEventTypes()).toEqual([]);
    });

    describe('consent given at the method selection', () => {
      /**
       * What the statement holds, for whatever the step reads after the interaction's own rows
       * (those come first, from the queue mockSubmitQueries fills). `queryOne` and `query` may
       * answer other statements first.
       */
      function withPolicy(
        extra: {
          queryOne?: (sql: string) => unknown;
          query?: (sql: string) => unknown[] | undefined;
          /** The statement has a newer version by now. */
          newerVersion?: boolean;
        } = {}
      ) {
        mocks.statementFake.seed(
          extra.newerVersion
            ? { id: 'statement_terms', version: '20260901', version_id: 'version_terms_next' }
            : { id: 'statement_terms', version: '20260701', version_id: 'version_terms_current' }
        );
        mocks.coreAdapter.queryOne.mockImplementation(async (sql: string) => {
          const answered = extra.queryOne?.(sql);
          if (answered !== undefined) return answered;
          if (
            sql.includes('SELECT localizations_json') &&
            sql.includes('FROM consent_statement_versions')
          ) {
            return {
              localizations_json: JSON.stringify({
                en: {
                  title: 'Terms',
                  description: '',
                  document_url: 'https://example.com/tos',
                  inline_content: null,
                },
              }),
            };
          }
          return null;
        });
        mocks.coreAdapter.query.mockImplementation(async (sql: string) => {
          const answered = extra.query?.(sql);
          if (answered !== undefined) return answered;
          return [];
        });
      }

      /** The decisions written to the account, in order. */
      const consentRecords = () => mocks.statementFake.writes;

      const given = { input: { consent_item_decisions: { statement_terms: 'granted' } } };

      it('refuses a selection that leaves a required consent ungiven, with nobody signed in', async () => {
        const { response, data } = await submitStep({
          runtime: consentSelectorRuntime,
          currentStep: { node: 'auth', step: 'auth:step' },
          handle: 'mail_otp',
          beforeSubmit: withPolicy,
        });

        expect(response.status).toBe(400);
        expect(data.error).toBe('consent_required');
        expect(mocks.coreAdapter.batch).not.toHaveBeenCalled();
      });

      it('keeps what was given until someone is signed in, recording nothing for anyone yet', async () => {
        const { response, data } = await submitStep({
          runtime: consentSelectorRuntime,
          currentStep: { node: 'auth', step: 'auth:step' },
          handle: 'mail_otp',
          body: given,
          beforeSubmit: withPolicy,
        });

        expect(response.status).toBe(200);
        expect(data.step).toMatchObject({ component: 'completion' });
        expect(consentRecords()).toEqual([]);
        expect(interactionUserWasSet()).toBe(false);
        // The step is stored with the consent that was given.
        const stepUpdates = transactionStatements().filter(([sql]) =>
          String(sql).includes('UPDATE flow_interactions')
        );
        expect(JSON.stringify(stepUpdates)).toContain('held_consent');
        expect(JSON.stringify(stepUpdates)).toContain('statement_terms');
      });

      /** The consent a selection kept, as the step's stored state. */
      async function keptBySelection() {
        await submitStep({
          runtime: consentSelectorRuntime,
          currentStep: { node: 'auth', step: 'auth:step' },
          handle: 'mail_otp',
          body: given,
          beforeSubmit: withPolicy,
        });
        const update = transactionStatements().find(([sql]) =>
          String(sql).includes('UPDATE flow_interactions')
        );
        const steps = JSON.parse(String((update?.[1] as unknown[])[3])) as Array<{
          id: string;
          state_json: string | null;
        }>;
        return String(steps.find((s) => s.id === 'step_1')?.state_json);
      }

      function heldStep(stateJson: string) {
        return {
          id: 'step_auth_held',
          node_id: 'auth',
          step_id: 'auth:step',
          state: 'completed',
          selected_handle: 'mail_otp',
          state_json: stateJson,
          created_at: 1,
          updated_at: 1,
        };
      }

      function readsKept(
        stateJson: string,
        extra: { queryOne?: (sql: string) => unknown; newerVersion?: boolean } = {}
      ) {
        withPolicy({
          ...extra,
          queryOne: (sql) => {
            const custom = extra.queryOne?.(sql);
            if (custom !== undefined) return custom;
            if (sql.includes('SELECT steps_json FROM flow_interactions')) {
              return { steps_json: JSON.stringify([heldStep(stateJson)]) };
            }
            return undefined;
          },
        });
      }

      it('records it for the user who signs in, when the completion is submitted', async () => {
        const stateJson = await keptBySelection();
        const { response, data } = await submitStep({
          runtime: consentSelectorRuntime,
          currentStep: { node: 'complete', step: 'complete:step' },
          handle: 'completed',
          withSession: true,
          authorizationChallengeId: 'login_challenge_1',
          extraSteps: [heldStep(stateJson)],
          beforeSubmit: () => readsKept(stateJson),
        });

        expect(response.status, JSON.stringify(data)).toBe(200);
        expect(data.completed).toBe(true);
        // Recorded once, for the user who signed in, in the version it was given for.
        expect(consentRecords()).toEqual([
          expect.objectContaining({
            userId: 'user_1',
            statementId: 'statement_terms',
            decision: 'granted',
            version: '20260701',
            versionId: 'version_terms_current',
          }),
        ]);
        expect(mocks.statementFake.record('user_1', 'statement_terms')).toMatchObject({
          status: 'granted',
        });
        // Each is recorded once.
        expect(
          mocks.coreAdapter.execute.mock.calls.filter(
            ([sql, params]) =>
              String(sql).includes('UPDATE flow_interactions SET steps_json = ?') &&
              JSON.stringify(params).includes('held_consent_recorded')
          )
        ).toHaveLength(1);
      });

      it('records it in the version it was given for, and asks again when that version changed', async () => {
        const stateJson = await keptBySelection();
        expect(stateJson).toContain('20260701');

        const { response, data } = await submitStep({
          runtime: consentSelectorRuntime,
          currentStep: { node: 'complete', step: 'complete:step' },
          handle: 'completed',
          withSession: true,
          authorizationChallengeId: 'login_challenge_1',
          extraSteps: [heldStep(stateJson)],
          beforeSubmit: () =>
            // The statement has a newer version by now.
            readsKept(stateJson, { newerVersion: true }),
        });

        expect(response.status).toBe(400);
        expect(data.error).toBe('consent_changed');
        expect(consentRecords()).toEqual([]);
        expect(mocks.consumeAuthorizationChallengeContinuation).not.toHaveBeenCalled();
        // The interaction goes back to the step that took the consent, nothing held, and is not
        // completed.
        const stmts = transactionStatements();
        const stepsJsonParam = String((stmts[0]?.[1] as unknown[])[2]);
        expect(stepsJsonParam).toContain('"state":"waiting_input"');
        expect(stmts.some(([sql]) => String(sql).includes("state = 'completed'"))).toBe(false);
      });

      it('judges the conditions again when what was held is already recorded', async () => {
        const stateJson = await keptBySelection();
        const recordedStateJson = JSON.stringify({
          ...JSON.parse(stateJson),
          held_consent_recorded: true,
        });
        const { response, data } = await submitStep({
          runtime: consentSelectorRuntime,
          currentStep: { node: 'complete', step: 'complete:step' },
          handle: 'completed',
          withSession: true,
          authorizationChallengeId: 'login_challenge_1',
          extraSteps: [heldStep(recordedStateJson)],
          beforeSubmit: () =>
            // Recorded, and the statement has a newer version since.
            readsKept(recordedStateJson, {
              newerVersion: true,
            }),
        });

        expect(response.status).toBe(400);
        expect(data.error).toBe('consent_changed');
        expect(mocks.consumeAuthorizationChallengeContinuation).not.toHaveBeenCalled();
      });

      it('is not recorded for a user when another has already been given the interaction', async () => {
        const stateJson = await keptBySelection();
        const { response, data } = await submitStep({
          runtime: consentSelectorRuntime,
          currentStep: { node: 'complete', step: 'complete:step' },
          handle: 'completed',
          withSession: true,
          extraSteps: [heldStep(stateJson)],
          beforeSubmit: () => {
            // Another session claimed the interaction first.
            readsKept(stateJson, {
              queryOne: (sql) =>
                sql.includes('SELECT user_id FROM flow_interactions')
                  ? { user_id: 'user_2' }
                  : undefined,
            });
            mocks.coreAdapter.execute.mockImplementation(async (sql: string) => ({
              success: true,
              rowsAffected: String(sql).includes('user_id IS NULL') ? 0 : 1,
            }));
          },
        });

        expect(response.status, JSON.stringify(data)).toBe(403);
        expect(consentRecords()).toEqual([]);
        expect(mocks.coreAdapter.batch).not.toHaveBeenCalled();
      });

      it('still asks whom the interaction is about when what was held is already recorded', async () => {
        const stateJson = await keptBySelection();
        const recordedStateJson = JSON.stringify({
          ...JSON.parse(stateJson),
          held_consent_recorded: true,
        });
        const { response } = await submitStep({
          runtime: consentSelectorRuntime,
          currentStep: { node: 'complete', step: 'complete:step' },
          handle: 'completed',
          withSession: true,
          authorizationChallengeId: 'login_challenge_1',
          extraSteps: [heldStep(recordedStateJson)],
          beforeSubmit: () => {
            // Another session was given the interaction and recorded the consent; this one read the
            // interaction before that, and finds the consent already recorded.
            readsKept(recordedStateJson, {
              queryOne: (sql) =>
                sql.includes('SELECT user_id FROM flow_interactions')
                  ? { user_id: 'user_2' }
                  : undefined,
            });
            mocks.coreAdapter.execute.mockImplementation(async (sql: string) => ({
              success: true,
              rowsAffected: String(sql).includes('user_id IS NULL') ? 0 : 1,
            }));
          },
        });

        expect(response.status).toBe(403);
        expect(mocks.consumeAuthorizationChallengeContinuation).not.toHaveBeenCalled();
        expect(mocks.coreAdapter.batch).not.toHaveBeenCalled();
      });

      it('is recorded when the Flow ends at a step after the completion was reached', async () => {
        // A screen follows the selection; the completion is reached from the screen's own submit.
        const screenRuntime: FlowRuntimeContract = {
          flow_kind: 'login',
          ui: {
            steps: [
              consentSelectorRuntime.ui.steps[0],
              { id: 'screen:step', source_node_id: 'screen', component: 'screen', render: true },
              consentSelectorRuntime.ui.steps[1],
            ],
          },
        };
        const stateJson = await keptBySelection();
        const { response, data } = await submitStep({
          runtime: screenRuntime,
          currentStep: { node: 'screen', step: 'screen:step' },
          handle: 'submitted',
          withSession: true,
          authorizationChallengeId: 'login_challenge_1',
          extraSteps: [heldStep(stateJson)],
          beforeSubmit: () => readsKept(stateJson),
        });

        expect(response.status).toBe(200);
        expect(data.completed).toBe(true);
        expect(consentRecords()).toHaveLength(1);
        // Recorded before the continuation, so the continuation is not the first of the two to run.
        expect(mocks.consumeAuthorizationChallengeContinuation).toHaveBeenCalledTimes(1);
      });

      it('does not record it again once recorded', async () => {
        const stateJson = await keptBySelection();
        const { response } = await submitStep({
          runtime: consentSelectorRuntime,
          currentStep: { node: 'complete', step: 'complete:step' },
          handle: 'completed',
          withSession: true,
          beforeSubmit: () =>
            readsKept(JSON.stringify({ ...JSON.parse(stateJson), held_consent_recorded: true })),
        });

        expect(response.status).toBe(200);
        expect(consentRecords()).toEqual([]);
      });
    });

    it('keeps a spent challenge as it is when only a selection is made', async () => {
      const { response } = await submitStep({
        runtime: oidcAuthCompletionRuntime,
        currentStep: { node: 'auth', step: 'auth:step' },
        handle: 'mail_otp',
        authorizationChallengeId: 'login_challenge_1',
      });

      expect(response.status).toBe(200);
      expect(mocks.consumeAuthorizationChallengeContinuation).not.toHaveBeenCalled();
    });

    describe("a screen step's answers", () => {
      const profileScreen = {
        id: 'screen_profile',
        screen_key: 'profile_completion',
        display_name: 'Profile',
        description: null,
        screen_kind: 'profile_completion',
        fields_json: JSON.stringify([
          { field: 'given_name', label: 'Given name', required: true },
          { field: 'department', label: 'Department', block_type: 'select' },
          {
            field: 'survey',
            label: 'Survey',
            block_type: 'radio',
            store_to_profile: false,
            answer_targets: ['record'],
            options: [{ value: 'web', label: 'Web' }],
          },
        ]),
        localizations_json: null,
        settings_json: null,
      };
      const screenRuntime: FlowRuntimeContract = {
        flow_kind: 'login',
        ui: {
          steps: [
            {
              id: 'screen:step',
              source_node_id: 'screen',
              component: 'screen',
              render: true,
              config: { screen_ref: 'profile_completion' },
            },
            oidcAuthCompletionRuntime.ui.steps[1],
          ],
        },
      };
      const readsScreen = (screen: Record<string, unknown> = profileScreen) => {
        mocks.coreAdapter.queryOne.mockImplementation(async (sql: string) =>
          String(sql).includes('FROM screens') ? screen : undefined
        );
        mocks.coreAdapter.query.mockImplementation(async (sql: string) => {
          if (String(sql).includes('FROM custom_claim_schemas')) {
            return [
              {
                field_key: 'department',
                field_type: 'enum',
                validation_rules: JSON.stringify({ enum_values: ['sales', 'dev'] }),
              },
            ];
          }
          return [];
        });
      };
      const submitAnswers = (
        fields: unknown,
        withSession = true,
        alsoReads?: () => void,
        userId: string | undefined = 'user_1',
        screen: Record<string, unknown> = profileScreen
      ) =>
        submitStep({
          runtime: screenRuntime,
          currentStep: { node: 'screen', step: 'screen:step' },
          handle: 'submitted',
          withSession,
          userId,
          body: { input: { fields } },
          beforeSubmit: () => {
            readsScreen(screen);
            alsoReads?.();
          },
        });
      /** A survey kept off the profile, whose answers go to the Flow and its event. */
      const flowScreen = {
        ...profileScreen,
        id: 'screen_survey',
        screen_key: 'survey',
        screen_kind: 'custom',
        fields_json: JSON.stringify([
          {
            field: 'plan',
            label: 'Plan',
            block_type: 'select',
            store_to_profile: false,
            answer_targets: ['flow_event'],
            options: [
              { value: 'free', label: 'Free' },
              { value: 'pro', label: 'Pro' },
            ],
          },
          {
            field: 'note',
            label: 'Note',
            store_to_profile: false,
            answer_targets: ['flow_event'],
          },
          {
            field: 'newsletter',
            label: 'Newsletter',
            block_type: 'checkbox',
            store_to_profile: false,
            answer_targets: ['flow_event'],
          },
        ]),
      };
      /** The context the saving write keeps (`COALESCE(?, context_json)`: null keeps it as it is). */
      const contextWrites = () =>
        transactionStatements()
          .filter(([sql]) => String(sql).includes('context_json = COALESCE(?, context_json)'))
          .map(([, params]) => (params as unknown[])[7] as string | null)
          .filter((value): value is string => value !== null)
          .map((value) => JSON.parse(value) as Record<string, unknown>);
      const screenResponseWrites = () =>
        mocks.piiAdapter.execute.mock.calls.filter(([sql]) =>
          String(sql).includes('INSERT INTO screen_responses')
        );

      it('stores the profile answers for the signed-in user, never one kept off the profile', async () => {
        const { response } = await submitAnswers({
          given_name: 'Ada',
          department: 'dev',
          survey: 'web',
        });

        expect(response.status).toBe(200);
        expect(mocks.runtimeUsers.updateProfileFields).toHaveBeenCalledWith('user_1', {
          given_name: 'Ada',
        });
        expect(mocks.validateCustomClaimWrite).toHaveBeenCalledWith(
          expect.objectContaining({ userId: 'user_1', submitted: { department: 'dev' } })
        );
        expect(mocks.persistCustomClaimWrite).toHaveBeenCalledTimes(1);
      });

      it('keeps the choices sent to the Flow with the interaction, never the free text', async () => {
        const { response } = await submitAnswers(
          { plan: 'pro', note: 'Call me later', newsletter: true },
          false,
          undefined,
          undefined,
          flowScreen
        );

        expect(response.status).toBe(200);
        const [context] = contextWrites();
        expect(context?.screen_answers).toEqual([
          { step_id: 'screen:step', answers: { plan: 'pro', newsletter: true } },
        ]);
        expect(JSON.stringify(context)).not.toContain('Call me later');
        expect(screenResponseWrites()).toEqual([]);
        expect(mocks.runtimeUsers.updateProfileFields).not.toHaveBeenCalled();
      });

      it('carries every answer sent to the Flow on flow.screen.submitted, outside the audit log', async () => {
        const { response } = await submitAnswers(
          { plan: 'pro', note: 'Call me later', newsletter: null },
          false,
          undefined,
          undefined,
          flowScreen
        );

        expect(response.status).toBe(200);
        expect(mocks.publishEvent).toHaveBeenCalledTimes(1);
        const [, payload, options] = mocks.publishEvent.mock.calls[0] as [
          unknown,
          { type: string; data: Record<string, unknown> },
          { skipAuditLog?: boolean },
        ];
        expect(payload.type).toBe('flow.screen.submitted');
        expect(payload.data).toMatchObject({
          stepId: 'screen:step',
          screenId: 'screen_survey',
          screenKey: 'survey',
          // The interaction is already about the user (no session is needed for Flow answers).
          userId: 'user_1',
          answers: { plan: 'pro', note: 'Call me later' },
        });
        expect(options).toEqual({ skipAuditLog: true });
        // One visit of the step, the same for a submit sent again: a receiver can drop a repeat.
        expect(typeof payload.data.submissionId).toBe('string');
        // The box left untouched is no answer: the step's choices are the plan alone.
        expect(contextWrites()[0]?.screen_answers).toEqual([
          { step_id: 'screen:step', answers: { plan: 'pro' } },
        ]);
      });

      it('keeps no choices once the interaction ends at the screen', async () => {
        const { response } = await submitStep({
          runtime: { flow_kind: 'login', ui: { steps: [screenRuntime.ui.steps[0]] } },
          currentStep: { node: 'screen', step: 'screen:step' },
          handle: 'submitted',
          withSession: true,
          userId: 'user_1',
          body: { input: { fields: { plan: 'pro' } } },
          beforeSubmit: () => readsScreen(flowScreen),
        });

        expect(response.status).toBe(200);
        const [context] = contextWrites();
        expect(context).toBeDefined();
        expect(context).not.toHaveProperty('screen_answers');
        // The event still carries the answer.
        expect(mocks.publishEvent).toHaveBeenCalledTimes(1);
      });

      it('branches on the choice this submit sends to the Flow', async () => {
        const page = (id: string) => ({
          id: `${id}:step`,
          source_node_id: id,
          component: 'screen' as const,
          render: true,
          config: { screen_ref: 'profile_completion' },
        });
        const submitPlan = (plan: string, context?: Record<string, unknown>) =>
          submitStep({
            context,
            runtime: {
              flow_kind: 'login',
              ui: {
                steps: [
                  screenRuntime.ui.steps[0],
                  {
                    id: 'plan:step',
                    source_node_id: 'plan',
                    component: 'condition',
                    render: false,
                    config: {
                      conditions: {
                        rows: [
                          {
                            id: 'pro',
                            condition: { type: 'screen.answer', attribute: 'plan', value: 'pro' },
                            output_handle: 'pro',
                          },
                        ],
                        otherwise: { output_handle: 'otherwise' },
                      },
                    },
                  },
                  page('pro-page'),
                  page('free-page'),
                ],
              },
            },
            editor: {
              nodes: [
                { id: 'screen', type: 'screen' },
                { id: 'plan', type: 'condition' },
                { id: 'pro-page', type: 'screen' },
                { id: 'free-page', type: 'screen' },
              ],
              edges: [
                { id: 'a', source: 'screen', source_handle: 'submitted', target: 'plan' },
                { id: 'b', source: 'plan', source_handle: 'pro', target: 'pro-page' },
                { id: 'c', source: 'plan', source_handle: 'otherwise', target: 'free-page' },
              ],
            },
            currentStep: { node: 'screen', step: 'screen:step' },
            handle: 'submitted',
            withSession: false,
            userId: 'user_1',
            body: { input: { fields: { plan } } },
            beforeSubmit: () => readsScreen(flowScreen),
          });

        const pro = await submitPlan('pro');
        expect(pro.response.status).toBe(200);
        expect((pro.data.step as { id?: string } | null)?.id).toBe('pro-page:step');

        const free = await submitPlan('free');
        expect(free.response.status).toBe(200);
        expect((free.data.step as { id?: string } | null)?.id).toBe('free-page:step');

        // The step answered again (after a later step answered the same key) reads as the latest:
        // it moves to the end of the kept choices, an integer-like step id included (an object
        // would list that one first whatever the order it was set in).
        const again = await submitPlan('pro', {
          screen_answers: [
            { step_id: 'screen:step', answers: { plan: 'free' } },
            { step_id: '2', answers: { plan: 'free' } },
          ],
        });
        expect(again.response.status).toBe(200);
        expect((again.data.step as { id?: string } | null)?.id).toBe('pro-page:step');
        expect(contextWrites().at(-1)?.screen_answers).toEqual([
          { step_id: '2', answers: { plan: 'free' } },
          { step_id: 'screen:step', answers: { plan: 'pro' } },
        ]);

        // The object by step an earlier runtime kept is read, and written back as the list.
        const legacy = await submitPlan('free', {
          screen_answers: { 'screen:step': { plan: 'pro' }, 'later:step': { plan: 'pro' } },
        });
        expect((legacy.data.step as { id?: string } | null)?.id).toBe('free-page:step');
        expect(contextWrites().at(-1)?.screen_answers).toEqual([
          { step_id: 'later:step', answers: { plan: 'pro' } },
          { step_id: 'screen:step', answers: { plan: 'free' } },
        ]);
      });

      it('leaves by an exit a link part names: its own edge, else where the submit goes', async () => {
        const page = (id: string) => ({
          id: `${id}:step`,
          source_node_id: id,
          component: 'screen' as const,
          render: true,
          config: { screen_ref: 'profile_completion' },
        });
        const withExits = {
          ...flowScreen,
          fields_json: JSON.stringify([
            ...(JSON.parse(flowScreen.fields_json) as unknown[]),
            {
              field: 'link.social',
              label: 'Use a social account',
              block_type: 'link',
              link_action: 'exit',
              link_exit: 'social',
            },
            { field: 'link.later', label: 'Later', block_type: 'link', link_action: 'skip' },
          ]),
        };
        const leave = (handle: string, edges: Array<Record<string, string>>) =>
          submitStep({
            runtime: {
              flow_kind: 'login',
              ui: { steps: [screenRuntime.ui.steps[0], page('next-page'), page('social-page')] },
            },
            editor: {
              nodes: [
                { id: 'screen', type: 'screen' },
                { id: 'next-page', type: 'screen' },
                { id: 'social-page', type: 'screen' },
              ],
              edges: [
                { id: 'a', source: 'screen', source_handle: 'submitted', target: 'next-page' },
                ...edges,
              ],
            },
            currentStep: { node: 'screen', step: 'screen:step' },
            handle,
            withSession: false,
            userId: 'user_1',
            // Answers are not read by an exit: a required one may be left empty.
            body: { input: { fields: {} } },
            beforeSubmit: () => readsScreen(withExits),
          });
        const stepOf = (result: { data: Record<string, unknown> }) =>
          (result.data.step as { id?: string } | null)?.id;

        const connected = await leave('social', [
          { id: 'b', source: 'screen', source_handle: 'social', target: 'social-page' },
        ]);
        expect(connected.response.status).toBe(200);
        expect(stepOf(connected)).toBe('social-page:step');

        const unconnected = await leave('social', []);
        expect(unconnected.response.status).toBe(200);
        expect(stepOf(unconnected)).toBe('next-page:step');

        const skipped = await leave('skipped', []);
        expect(skipped.response.status).toBe(200);
        expect(stepOf(skipped)).toBe('next-page:step');

        // No way out named: the screen's submit, its answers read (the required plan is missing).
        const unnamed = await submitStep({
          runtime: {
            flow_kind: 'login',
            ui: { steps: [screenRuntime.ui.steps[0], page('next-page')] },
          },
          currentStep: { node: 'screen', step: 'screen:step' },
          withSession: false,
          userId: 'user_1',
          body: { input: { fields: {} } },
          beforeSubmit: () =>
            readsScreen({
              ...withExits,
              fields_json: JSON.stringify([
                {
                  field: 'plan',
                  label: 'Plan',
                  required: true,
                  store_to_profile: false,
                  answer_targets: ['flow_event'],
                },
              ]),
            }),
        });
        expect(unnamed.response.status).toBe(400);
        expect(unnamed.data.error_code).toBe('AR_FLOW_SCREEN_ANSWERS_INVALID');

        // An exit no part names is not offered, even with an edge left from it.
        const unknown = await leave('admin', [
          { id: 'c', source: 'screen', source_handle: 'admin', target: 'social-page' },
        ]);
        expect(unknown.response.status).toBe(409);
        expect(unknown.data.error_code).toBe('AR_FLOW_INVALID_SELECTED_HANDLE');
      });

      it('keeps the choices only while the interaction is still at the step', async () => {
        await submitAnswers({ plan: 'pro' }, false, undefined, undefined, flowScreen);

        const [statement] = transactionStatements().filter(([sql]) =>
          String(sql).includes('context_json = COALESCE(?, context_json)')
        );
        expect(String(statement?.[0])).toContain('current_step_id = ? AND submit_claim_id = ?');
        expect((statement?.[1] as unknown[]).slice(-2, -1)).toEqual(['screen:step']);
      });

      it('logs a delivery the event dispatcher refused, never the answers', async () => {
        const { response } = await submitAnswers(
          { note: 'Call me later' },
          false,
          () =>
            mocks.publishEvent.mockResolvedValue({
              success: false,
              errors: [
                { target: 'webhook', name: 'wh_1', error: 'Call me later', retryable: true },
              ],
            }),
          undefined,
          flowScreen
        );
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(response.status).toBe(200);
        expect(mocks.warn).toHaveBeenCalledWith(
          'Failed to publish flow.screen.submitted',
          expect.objectContaining({ failure: 'webhook:wh_1' })
        );
        expect(JSON.stringify(mocks.warn.mock.calls)).not.toContain('Call me later');
      });

      it('publishes nothing for a screen that sends nothing to the Flow', async () => {
        const { response } = await submitAnswers({ given_name: 'Ada' });

        expect(response.status).toBe(200);
        expect(mocks.publishEvent).not.toHaveBeenCalled();
        expect(contextWrites()).toHaveLength(1);
        expect(contextWrites()[0]).toHaveProperty('completed_result.output.action');
        expect(contextWrites()[0]).not.toHaveProperty('screen_answers');
        expect(JSON.stringify(contextWrites())).not.toContain('Ada');
      });

      const registered = () =>
        mocks.runtimeUsers.findById.mockResolvedValue({
          id: 'user_1',
          registration_state: 'registered',
        });

      it('keeps a response record for the signed-in user, one per visit of the step', async () => {
        const { response } = await submitAnswers(
          { given_name: 'Ada', survey: 'web' },
          true,
          registered
        );

        expect(response.status).toBe(200);
        const writes = screenResponseWrites();
        expect(writes).toHaveLength(1);
        const params = writes[0][1] as unknown[];
        expect(params.slice(1, 5)).toEqual([
          'tenant_test',
          'user_1',
          'screen_profile',
          'profile_completion',
        ]);
        expect(params[8]).toBe('screen:step');
        expect(JSON.parse(String(params[9]))).toEqual({ survey: 'web' });
        expect(String(writes[0][0])).toContain('ON CONFLICT (id) DO UPDATE');
        // Never for an account being deleted (its tombstone / anchor transition comes before its PII is erased).
        expect(String(writes[0][0])).toContain('NOT EXISTS');
        expect(String(writes[0][0])).toContain('pii_erasure_tombstones');
        expect(params.slice(12)).toEqual([
          'account:user_1',
          'tenant_test',
          'user_1',
          'account:user_1',
          'tenant_test',
          'account:user_1',
        ]);
        // Nor for a guest or account under erasure (the database refuses it, whatever the handler judged).
        expect(String(writes[0][0])).toContain('account_pii_records');
        expect(mocks.resolveAccountDataContextFromHono).toHaveBeenCalledWith(
          expect.anything(),
          'user_1'
        );
        // K1: written in one batch after the account's PII anchor upsert.
        const batch = mocks.piiAdapter.batch.mock.calls.find(([statements]) =>
          statements.some(({ sql }) => sql.includes('INSERT INTO screen_responses'))
        )?.[0];
        expect(batch?.map(({ sql }) => sql.match(/INSERT INTO (\w+)/)?.[1])).toEqual([
          'account_pii_records',
          'screen_responses',
        ]);
      });

      it('keeps no response record for a guest, and the Flow goes on', async () => {
        const { response } = await submitAnswers({ given_name: 'Ada', survey: 'web' }, true, () =>
          mocks.runtimeUsers.findById.mockResolvedValue({
            id: 'user_1',
            registration_state: 'guest',
          })
        );

        expect(response.status).toBe(200);
        expect(screenResponseWrites()).toEqual([]);
        expect(mocks.runtimeUsers.updateProfileFields).toHaveBeenCalledWith('user_1', {
          given_name: 'Ada',
        });
      });

      it('clears what an earlier submit of the visit kept when it is sent again all empty', async () => {
        const { response } = await submitAnswers({ given_name: 'Ada' }, true, registered);

        expect(response.status).toBe(200);
        expect(screenResponseWrites()).toEqual([]);
        const clears = mocks.piiAdapter.execute.mock.calls.filter(([sql]) =>
          String(sql).includes('DELETE FROM screen_responses')
        );
        expect(clears).toHaveLength(1);
        expect((clears[0][1] as unknown[]).slice(0, 2)).toEqual(['tenant_test', 'user_1']);
      });

      it('keeps no response record when a condition after the screen ends the interaction', async () => {
        const endingRuntime: FlowRuntimeContract = {
          flow_kind: 'login',
          ui: {
            steps: [
              screenRuntime.ui.steps[0],
              {
                id: 'gate:step',
                source_node_id: 'gate',
                component: 'condition',
                render: false,
                config: {
                  conditions: { rows: [], otherwise: { terminal_error: { error: 'not_allowed' } } },
                },
              },
            ],
          },
        };
        const { response } = await submitStep({
          runtime: endingRuntime,
          currentStep: { node: 'screen', step: 'screen:step' },
          handle: 'submitted',
          withSession: true,
          userId: 'user_1',
          body: { input: { fields: { given_name: 'Ada', survey: 'web' } } },
          beforeSubmit: () => {
            readsScreen();
            registered();
          },
        });

        expect(response.status).toBe(409);
        expect(screenResponseWrites()).toEqual([]);
        expect(mocks.publishEvent).not.toHaveBeenCalled();
      });

      it('does not make the interaction about anyone for a record a later condition refuses', async () => {
        const { response } = await submitStep({
          runtime: {
            flow_kind: 'login',
            ui: {
              steps: [
                screenRuntime.ui.steps[0],
                {
                  id: 'gate:step',
                  source_node_id: 'gate',
                  component: 'condition',
                  render: false,
                  config: {
                    conditions: {
                      rows: [],
                      otherwise: { terminal_error: { error: 'not_allowed' } },
                    },
                  },
                },
              ],
            },
          },
          currentStep: { node: 'screen', step: 'screen:step' },
          handle: 'submitted',
          withSession: true,
          userId: undefined,
          body: { input: { fields: { survey: 'web' } } },
          beforeSubmit: () => {
            readsScreen({
              ...profileScreen,
              fields_json: JSON.stringify([
                (JSON.parse(profileScreen.fields_json) as unknown[])[2],
              ]),
            });
            registered();
          },
        });

        expect(response.status).toBe(409);
        expect(screenResponseWrites()).toEqual([]);
        expectNothingWritten();
      });

      it('asks for a sign-in before keeping a response record', async () => {
        const { response, data } = await submitAnswers(
          { survey: 'web' },
          false,
          undefined,
          undefined,
          {
            ...profileScreen,
            fields_json: JSON.stringify([(JSON.parse(profileScreen.fields_json) as unknown[])[2]]),
          }
        );

        expect(response.status).toBe(401);
        expect(data.error_code).toBe('AR_FLOW_SCREEN_ANSWERS_AUTH_REQUIRED');
        expect(screenResponseWrites()).toEqual([]);
        expectNothingWritten();
      });

      it('keeps no response record when a profile answer is refused', async () => {
        const { response } = await submitAnswers(
          { given_name: 'Ada', department: 'dev', survey: 'web' },
          true,
          () =>
            mocks.validateCustomClaimWrite.mockResolvedValueOnce({
              ok: false,
              error: 'Department must be one of the allowed values',
            })
        );

        expect(response.status).toBe(400);
        expect(screenResponseWrites()).toEqual([]);
        expect(mocks.publishEvent).not.toHaveBeenCalled();
      });

      it('refuses answers the screen does not allow, before anything is stored', async () => {
        for (const fields of [
          { given_name: 'Ada', department: 'hr' },
          { department: 'dev' },
          { given_name: 'Ada', email: 'ada@example.com' },
          { given_name: 'Ada', survey: 'elsewhere' },
        ]) {
          const { response, data } = await submitAnswers(fields);
          expect(response.status).toBe(400);
          expect(data.error).toBe('invalid_screen_answers');
          expect(mocks.runtimeUsers.updateProfileFields).not.toHaveBeenCalled();
          expect(mocks.persistCustomClaimWrite).not.toHaveBeenCalled();
          expect(mocks.coreAdapter.batch).not.toHaveBeenCalled();
        }
      });

      it('asks for a sign-in before storing a profile answer', async () => {
        const { response } = await submitAnswers({ given_name: 'Ada' }, false);

        expect(response.status).toBe(401);
        expect(mocks.runtimeUsers.updateProfileFields).not.toHaveBeenCalled();
      });

      it('refuses a profile value the Identity Schema refuses', async () => {
        const { response, data } = await submitAnswers(
          { given_name: 'Ada', department: 'dev' },
          true,
          () =>
            mocks.validateCustomClaimWrite.mockResolvedValueOnce({
              ok: false,
              error: 'Department must be one of the allowed values',
            })
        );

        expect(response.status).toBe(400);
        expect(data.problem).toBe('invalid_profile_value');
        expect(mocks.coreAdapter.batch).not.toHaveBeenCalled();
      });

      it('changes nothing, not even whom the interaction is about, when an answer is refused', async () => {
        const { response } = await submitAnswers(
          { given_name: 'Ada', department: 'dev' },
          true,
          () =>
            mocks.validateCustomClaimWrite.mockResolvedValueOnce({
              ok: false,
              error: 'Department must be one of the allowed values',
            }),
          undefined
        );

        expect(response.status).toBe(400);
        expectNothingWritten();
        expect(mocks.runtimeUsers.updateProfileFields).not.toHaveBeenCalled();
      });

      it('refuses an answer the schema reads as empty, never deleting what is stored', async () => {
        const { response, data } = await submitAnswers(
          { given_name: 'Ada', department: 'dev' },
          true,
          () =>
            mocks.validateCustomClaimWrite.mockResolvedValueOnce({
              ok: true,
              schemas: [],
              nonPiiValues: {},
              piiValues: {},
              nonPiiKeysToDelete: ['department'],
              piiKeysToDelete: [],
            })
        );

        expect(response.status).toBe(400);
        expect(data.problem).toBe('invalid_profile_value');
        expect(mocks.persistCustomClaimWrite).not.toHaveBeenCalled();
        expect(mocks.runtimeUsers.updateProfileFields).not.toHaveBeenCalled();
      });

      it('writes nothing when the user has no profile to update', async () => {
        const { response } = await submitAnswers(
          { given_name: 'Ada', department: 'dev' },
          true,
          () => mocks.runtimeUsers.hasProfile.mockResolvedValue(false)
        );

        expect(response.status).toBe(400);
        expect(mocks.runtimeUsers.updateProfileFields).not.toHaveBeenCalled();
        expect(mocks.persistCustomClaimWrite).not.toHaveBeenCalled();
        expect(mocks.coreAdapter.batch).not.toHaveBeenCalled();
      });

      it('refuses answers for someone other than the user the interaction is about', async () => {
        const { response } = await submitAnswers({ given_name: 'Ada' }, true, undefined, 'user_2');

        expect(response.status).toBe(403);
        expect(mocks.runtimeUsers.updateProfileFields).not.toHaveBeenCalled();
      });
    });
  });

  describe('a session the authorization challenge would refuse as proof', () => {
    // A sign-in for a client whose SSO is off (login) and a re-authentication (reauth) are
    // answered only by a proof made after the challenge. The browser's older session is then not
    // used at all, so the user can sign in by a method of their own instead of being stopped.
    const challengeIssuedAt = 1_700_000_200_000;
    const staleSession = {
      userId: 'user_1',
      expiresAt: Date.now() + 60_000,
      createdAt: 1_700_000_000_000,
      data: { amr: ['passkey'], authTime: 1_700_000_123, proven_at: 1_700_000_123_000 },
    };
    const freshSession = {
      ...staleSession,
      data: { amr: ['passkey'], authTime: 1_700_000_300, proven_at: 1_700_000_300_000 },
    };

    async function submitMailOtpSelection(freshness: unknown, session: unknown, readError?: Error) {
      const { data: startData } = await startInteraction(
        {
          flow_kind: 'login',
          client_id: 'client_1',
          requested_scope: 'openid profile',
          authorization_challenge_id: 'login_challenge_1',
        },
        oidcAuthCompletionRuntime
      );
      resetAdapter();
      mockSubmitQueries({
        expiresAt: Number((startData.interaction as Record<string, unknown>).expires_at),
        contractHash: String(startData.contract_hash),
        signature: String(startData.signature),
        currentNodeId: 'auth',
        currentStepId: 'auth:step',
        stepState: 'waiting_input',
        runtimeSnapshot: oidcAuthCompletionRuntime,
        editorSnapshot: null,
        context: {
          target_type: 'oidc_client',
          target_id: 'client_1',
          client_id: 'client_1',
          authorization_challenge_id: 'login_challenge_1',
        },
      });
      if (readError) {
        mocks.readAuthorizationChallengeFreshness.mockRejectedValue(readError);
      } else {
        mocks.readAuthorizationChallengeFreshness.mockResolvedValue(freshness);
      }
      mocks.sessionStore.getSessionRpc.mockResolvedValue(session);
      mocks.consumeAuthorizationChallengeContinuation.mockResolvedValue({
        type: 'login',
        redirectUrl: 'https://first.test.authrim.com/authorize?_confirmation_challenge=confirm_1',
      });

      const response = await loginRuntimeInteractionSubmitHandler(
        createContext({
          params: { interaction_id: 'interaction_1' },
          headers: { Cookie: 'authrim_session=sess_runtime_1' },
          url: 'https://first.test.authrim.com/api/v1/login/interactions/interaction_1/submit',
          body: {
            step_id: 'auth:step',
            node_id: 'auth',
            selected_handle: 'mail_otp',
            contract_hash: startData.contract_hash,
            signature: startData.signature,
          },
        })
      );
      return { response, data: await readJson(response) };
    }

    function interactionUserWasSet() {
      return mocks.coreAdapter.execute.mock.calls.some(
        ([sql]) => typeof sql === 'string' && sql.includes('SET user_id = COALESCE(user_id')
      );
    }

    it.each([
      ['a sign-in for a client whose SSO is off', 'login'],
      ['a re-authentication', 'reauth'],
    ] as const)(
      'selects a sign-in method without using an older session for %s',
      async (_label, kind) => {
        const { response, data } = await submitMailOtpSelection(
          { kind, issuedAt: challengeIssuedAt },
          staleSession
        );

        expect(response.status).toBe(200);
        expect(mocks.consumeAuthorizationChallengeContinuation).not.toHaveBeenCalled();
        expect(interactionUserWasSet()).toBe(false);
        // Not complete: the completion waits for the sign-in the selected method will give.
        expect(data.completed).toBe(false);
        expect(data.step).toMatchObject({ id: 'complete:step', component: 'completion' });
        expect(data.output).toBeNull();
      }
    );

    it('does not attribute consent given at the selector to an older session the challenge refuses', async () => {
      const consentSelectorRuntime: FlowRuntimeContract = {
        flow_kind: 'login',
        ui: {
          steps: [
            {
              id: 'auth:step',
              source_node_id: 'auth',
              component: 'authentication_method_selector',
              render: true,
              config: { statements: [{ statement_id: 'statement_terms', required: true }] },
            },
            oidcAuthCompletionRuntime.ui.steps[1],
          ],
        },
      };
      const { data: startData } = await startInteraction(
        {
          flow_kind: 'login',
          client_id: 'client_1',
          requested_scope: 'openid profile',
          authorization_challenge_id: 'login_challenge_1',
        },
        consentSelectorRuntime
      );
      resetAdapter();
      mockSubmitQueries({
        expiresAt: Number((startData.interaction as Record<string, unknown>).expires_at),
        contractHash: String(startData.contract_hash),
        signature: String(startData.signature),
        currentNodeId: 'auth',
        currentStepId: 'auth:step',
        stepState: 'waiting_input',
        runtimeSnapshot: consentSelectorRuntime,
        editorSnapshot: null,
        context: {
          target_type: 'oidc_client',
          target_id: 'client_1',
          client_id: 'client_1',
          authorization_challenge_id: 'login_challenge_1',
        },
      });
      // The consent policy exists and has no item to record: only the user it is attributed to
      // is in question.
      const readRows = mocks.coreAdapter.queryOne.getMockImplementation();
      mocks.coreAdapter.queryOne.mockImplementation(async (sql: string, ...rest: unknown[]) =>
        sql.includes('FROM consent_policies')
          ? { id: 'policy_login', display_name: 'Login consent', description: null, is_active: 1 }
          : readRows?.(sql, ...rest)
      );
      mocks.readAuthorizationChallengeFreshness.mockResolvedValue({
        kind: 'login',
        issuedAt: challengeIssuedAt,
      });
      mocks.sessionStore.getSessionRpc.mockResolvedValue(staleSession);

      const response = await loginRuntimeInteractionSubmitHandler(
        createContext({
          params: { interaction_id: 'interaction_1' },
          headers: { Cookie: 'authrim_session=sess_runtime_1' },
          url: 'https://first.test.authrim.com/api/v1/login/interactions/interaction_1/submit',
          body: {
            step_id: 'auth:step',
            node_id: 'auth',
            selected_handle: 'mail_otp',
            contract_hash: startData.contract_hash,
            signature: startData.signature,
          },
        })
      );

      expect(response.status).toBe(200);
      expect(interactionUserWasSet()).toBe(false);
      expect(mocks.consumeAuthorizationChallengeContinuation).not.toHaveBeenCalled();
    });

    it('asks to try again, recording nothing, when the challenge cannot be read', async () => {
      // Neither "no session" (the user would be sent on unauthenticated) nor "this session" (it
      // could not be judged): the interaction stays open for the browser to submit again.
      const { response, data } = await submitMailOtpSelection(
        null,
        freshSession,
        new Error('challenge store unavailable')
      );

      expect(response.status).toBe(503);
      expect(data).toMatchObject({ error: 'temporarily_unavailable', action: 'retry_step' });
      expect(mocks.consumeAuthorizationChallengeContinuation).not.toHaveBeenCalled();
      expect(mocks.coreAdapter.batch).not.toHaveBeenCalled();
    });

    it('does not use a re-authentication session that records no method', async () => {
      const { response } = await submitMailOtpSelection(
        { kind: 'reauth', issuedAt: challengeIssuedAt },
        { ...freshSession, data: { authTime: 1_700_000_300, proven_at: 1_700_000_300_000 } }
      );

      expect(response.status).toBe(200);
      expect(mocks.consumeAuthorizationChallengeContinuation).not.toHaveBeenCalled();
    });

    it.each(['login', 'reauth'] as const)(
      'still continues with a session proven after the %s challenge',
      async (kind) => {
        const { response, data } = await submitMailOtpSelection(
          { kind, issuedAt: challengeIssuedAt },
          freshSession
        );

        expect(response.status).toBe(200);
        expect(mocks.consumeAuthorizationChallengeContinuation).toHaveBeenCalledTimes(1);
        expect(data.output).toMatchObject({
          redirect_url:
            'https://first.test.authrim.com/authorize?_confirmation_challenge=confirm_1',
        });
      }
    );

    it('continues with any session when the challenge asks for no newer proof', async () => {
      const { response, data } = await submitMailOtpSelection(null, staleSession);

      expect(response.status).toBe(200);
      expect(mocks.consumeAuthorizationChallengeContinuation).toHaveBeenCalledTimes(1);
      expect(data.output).toHaveProperty('redirect_url');
    });
  });

  describe('going back to a screen from a link', () => {
    const screenStep = (name: string) => ({
      id: `${name}:step`,
      source_node_id: name,
      component: 'screen' as const,
      render: true,
      config: { screen_ref: `page_${name}` },
    });
    const backRuntime: FlowRuntimeContract = {
      flow_kind: 'login',
      ui: {
        // In order (no editor graph): a, b, c, then consent, then d.
        steps: [
          screenStep('a'),
          screenStep('b'),
          screenStep('c'),
          {
            id: 'consent:step',
            source_node_id: 'consent',
            component: 'consent_policy' as const,
            render: true,
            config: {},
          },
          screenStep('d'),
        ],
      },
    };
    const screenRow = (ref: string) => ({
      id: ref,
      screen_key: ref,
      display_name: ref,
      description: null,
      screen_kind: 'custom',
      fields_json: JSON.stringify([{ field: 'note', label: 'Note', block_type: 'text' }]),
      localizations_json: null,
      settings_json: null,
    });
    const visit = (id: string, stepId: string, ms: number) => ({
      id,
      step_id: stepId,
      selected_handle: 'submitted',
      created_at: Math.floor(ms / 1000),
      state_json: JSON.stringify({ completed_at_ms: ms }),
    });

    async function goBack(options: {
      currentStep: string;
      visits: ReturnType<typeof visit>[];
      target: string;
      /** The visit the request names, and the one the interaction is at. */
      visitId?: string;
      currentVisitId?: string;
    }) {
      resetAdapter();
      mocks.coreAdapter.queryOne.mockImplementation(async (sql: string, params?: unknown[]) =>
        String(sql).includes('FROM screens') ? screenRow(String(params?.[1])) : undefined
      );
      const { data: startData } = await startInteraction({ flow_kind: 'login' }, backRuntime);
      resetAdapter();
      const node = options.currentStep.split(':')[0];
      mocks.coreAdapter.queryOne.mockImplementation(async (sql: string, params?: unknown[]) => {
        const text = String(sql);
        if (text.includes('FROM flow_interactions')) {
          return {
            id: 'interaction_1',
            flow_id: 'flow_login',
            flow_version_id: 'fv_1',
            user_id: null,
            client_id: null,
            saml_sp_id: null,
            state: 'active',
            current_node_id: node,
            current_step_id: options.currentStep,
            steps_json: JSON.stringify([
              ...options.visits.map((v) => ({
                ...v,
                node_id: v.step_id.replace(':step', ''),
                state: 'completed',
                updated_at: v.created_at,
              })),
              {
                id: options.currentVisitId ?? 'visit_current',
                node_id: node,
                step_id: options.currentStep,
                state: 'waiting_input',
                selected_handle: null,
                state_json: null,
                created_at: 99,
                updated_at: 99,
              },
            ]),
            context_json: JSON.stringify({ protocol: 'oidc', target_type: 'tenant', locale: 'en' }),
            contract_hash: startData.contract_hash,
            signature: startData.signature,
            expires_at: Number((startData.interaction as Record<string, unknown>).expires_at),
          };
        }
        if (text.includes('FROM flow_versions')) {
          return {
            id: 'fv_1',
            flow_id: 'flow_login',
            schema_version: 'authrim.login_ui.contract.v1',
            runtime_snapshot_json: JSON.stringify(backRuntime),
            editor_snapshot_json: null,
            published_at: 1782770000,
          };
        }
        if (text.includes('FROM screens')) return screenRow(String(params?.[1]));
        return undefined;
      });
      mocks.coreAdapter.query.mockResolvedValue([]);
      const response = await loginRuntimeInteractionBackHandler(
        createContext({
          params: { interaction_id: 'interaction_1' },
          body: {
            step_id: options.currentStep,
            node_id: node,
            contract_hash: startData.contract_hash,
            signature: startData.signature,
            target_screen: options.target,
            ...(options.visitId ? { visit_id: options.visitId } : {}),
          },
        })
      );
      return { response, data: await readJson(response) };
    }

    it('refuses a request made on an earlier visit of the screen', async () => {
      const visits = [visit('v_a', 'a:step', 1_000), visit('v_b', 'b:step', 2_000)];
      const stale = await goBack({
        currentStep: 'c:step',
        visits,
        target: 'page_b',
        visitId: 'visit_before',
        currentVisitId: 'visit_now',
      });
      expect(stale.response.status).toBe(409);
      expect(stale.data.error).toBe('step_conflict');
      expect(mocks.coreAdapter.batch).not.toHaveBeenCalled();
      const fresh = await goBack({
        currentStep: 'c:step',
        visits,
        target: 'page_b',
        visitId: 'visit_now',
        currentVisitId: 'visit_now',
      });
      expect(fresh.response.status).toBe(200);
    });

    it('goes back across screens only, undoing the screens passed since', async () => {
      const { response, data } = await goBack({
        currentStep: 'c:step',
        visits: [visit('v_a', 'a:step', 1_000), visit('v_b', 'b:step', 2_000)],
        target: 'page_b',
      });
      expect(response.status).toBe(200);
      expect(data.interaction).toMatchObject({ current_step_id: 'b:step', current_node_id: 'b' });
      // The way back is read under the claim: no submit can move the interaction on meanwhile.
      const claimAt =
        mocks.coreAdapter.execute.mock.invocationCallOrder[
          mocks.coreAdapter.execute.mock.calls.findIndex(([sql]) =>
            String(sql).includes('SET submit_claim_id = ?')
          )
        ];
      const visitsReadAt =
        mocks.coreAdapter.queryOne.mock.invocationCallOrder[
          mocks.coreAdapter.queryOne.mock.calls.findIndex(([sql]) =>
            String(sql).includes('SELECT steps_json FROM flow_interactions')
          )
        ];
      expect(claimAt).toBeLessThan(visitsReadAt);
      expect((data.step as Record<string, unknown>).id).toBe('b:step');
      const statements = mocks.coreAdapter.batch.mock.calls[0]?.[0] as Array<{
        sql: string;
        params: unknown[];
      }>;
      expect(statements[0].sql).toContain('UPDATE flow_interactions');
      expect(statements[0].params.slice(0, 2)).toEqual(['b', 'b:step']);
      // Under the claim, and only from the step it was read at.
      expect(statements[0].sql).toContain('AND current_step_id = ? AND submit_claim_id = ?');
      const savedSteps = JSON.parse(String(statements[0].params[2])) as Array<{
        id: string;
        step_id: string;
        state: string;
      }>;
      expect(savedSteps.find((s) => s.id === 'visit_current')?.state).toBe('skipped');
      expect(savedSteps.find((s) => s.id === 'v_b')?.state).toBe('skipped');
      expect(savedSteps.find((s) => s.id === 'v_a')?.state).toBe('completed');
      expect(savedSteps[savedSteps.length - 1]).toMatchObject({
        step_id: 'b:step',
        state: 'waiting_input',
      });
    });

    it('does not go back past a step that is not a screen', async () => {
      const { response, data } = await goBack({
        currentStep: 'd:step',
        visits: [
          visit('v_a', 'a:step', 1_000),
          visit('v_b', 'b:step', 2_000),
          visit('v_c', 'c:step', 3_000),
          visit('v_consent', 'consent:step', 4_000),
        ],
        target: 'page_c',
      });
      expect(response.status).toBe(409);
      expect(data.error).toBe('back_not_allowed');
      expect(mocks.coreAdapter.batch).not.toHaveBeenCalled();
    });

    it('does not go back past a step passed without a visit of its own', async () => {
      // c's submit went on through consent (taken as already given), which left no visit.
      const { response, data } = await goBack({
        currentStep: 'd:step',
        visits: [visit('v_c', 'c:step', 3_000)],
        target: 'page_c',
      });
      expect(response.status).toBe(409);
      expect(data.error).toBe('back_not_allowed');
      expect(mocks.coreAdapter.batch).not.toHaveBeenCalled();
    });

    it('does not go forward, to a screen not passed yet', async () => {
      const { response, data } = await goBack({
        currentStep: 'b:step',
        visits: [visit('v_a', 'a:step', 1_000)],
        target: 'page_c',
      });
      expect(response.status).toBe(409);
      expect(data.error).toBe('back_not_allowed');
      expect(mocks.coreAdapter.batch).not.toHaveBeenCalled();
    });

    it('does not go back from a step that is not a screen', async () => {
      const { response, data } = await goBack({
        currentStep: 'consent:step',
        visits: [visit('v_a', 'a:step', 1_000), visit('v_b', 'b:step', 2_000)],
        target: 'page_b',
      });
      expect(response.status).toBe(409);
      expect(data.error).toBe('back_not_allowed');
      expect(mocks.coreAdapter.batch).not.toHaveBeenCalled();
    });

    it('refuses a tampered contract before reading the way back', async () => {
      resetAdapter();
      mocks.coreAdapter.queryOne.mockImplementation(async (sql: string, params?: unknown[]) =>
        String(sql).includes('FROM screens') ? screenRow(String(params?.[1])) : undefined
      );
      const { data: startData } = await startInteraction({ flow_kind: 'login' }, backRuntime);
      resetAdapter();
      mockSubmitQueries({
        expiresAt: Number((startData.interaction as Record<string, unknown>).expires_at),
        contractHash: String(startData.contract_hash),
        signature: String(startData.signature),
        currentNodeId: 'b',
        currentStepId: 'b:step',
        runtimeSnapshot: backRuntime,
      });
      const response = await loginRuntimeInteractionBackHandler(
        createContext({
          params: { interaction_id: 'interaction_1' },
          body: {
            step_id: 'b:step',
            contract_hash: startData.contract_hash,
            signature: 'tampered',
            target_screen: 'page_a',
          },
        })
      );
      expect(response.status).toBe(403);
      expect(mocks.coreAdapter.query).not.toHaveBeenCalled();
      expect(mocks.coreAdapter.batch).not.toHaveBeenCalled();
    });
  });

  it('refuses a submit made on an earlier visit of the step, before it records anything', async () => {
    const { data: startData } = await startInteraction();
    resetAdapter();
    mockSubmitQueries({
      expiresAt: Number((startData.interaction as Record<string, unknown>).expires_at),
      contractHash: String(startData.contract_hash),
      signature: String(startData.signature),
    });
    const response = await loginRuntimeInteractionSubmitHandler(
      createContext({
        params: { interaction_id: 'interaction_1' },
        body: {
          step_id: 'entry:step',
          contract_hash: startData.contract_hash,
          signature: startData.signature,
          // The interaction's visit of the step is step_1 (mockSubmitQueries).
          visit_id: 'step_0',
        },
      })
    );
    const data = await readJson(response);
    expect(response.status).toBe(409);
    expect(data.error).toBe('step_conflict');
    expect(mocks.coreAdapter.batch).not.toHaveBeenCalled();
  });

  it('rejects submit when the runtime signature does not match the active interaction', async () => {
    const { data: startData } = await startInteraction();
    resetAdapter();
    mockSubmitQueries({
      expiresAt: Number((startData.interaction as Record<string, unknown>).expires_at),
      contractHash: String(startData.contract_hash),
      signature: String(startData.signature),
    });

    const response = await loginRuntimeInteractionSubmitHandler(
      createContext({
        params: { interaction_id: 'interaction_1' },
        body: {
          step_id: 'entry:step',
          contract_hash: startData.contract_hash,
          signature: 'tampered',
        },
      })
    );
    const data = await readJson(response);

    expect(response.status).toBe(403);
    expect(data.category).toBe('security_error');
    expect(data.action).toBe('restart_interaction');
    expect(mocks.coreAdapter.batch).not.toHaveBeenCalled();
  });

  it('expires stale interactions before accepting submitted step data', async () => {
    const { data: startData } = await startInteraction();
    resetAdapter();
    mockSubmitQueries({
      contractHash: String(startData.contract_hash),
      signature: String(startData.signature),
      expiresAt: Math.floor(Date.now() / 1000) - 1,
    });

    const response = await loginRuntimeInteractionSubmitHandler(
      createContext({
        params: { interaction_id: 'interaction_1' },
        body: {
          step_id: 'entry:step',
          contract_hash: startData.contract_hash,
          signature: startData.signature,
        },
      })
    );
    const data = await readJson(response);

    expect(response.status).toBe(409);
    expect(data.error).toBe('interaction_expired');
    expect(data.category).toBe('restart_required');
    expect(mocks.coreAdapter.execute).toHaveBeenCalledWith(
      expect.stringContaining("SET state = 'expired'"),
      expect.arrayContaining(['tenant_test', 'interaction_1'])
    );
  });

  it('expires a stale interaction with its screen answers removed', async () => {
    const { data: startData } = await startInteraction();
    resetAdapter();
    mockSubmitQueries({
      contractHash: String(startData.contract_hash),
      signature: String(startData.signature),
      expiresAt: Math.floor(Date.now() / 1000) - 1,
      context: { screen_answers: { 'survey:step': { plan: 'pro' } } },
    });

    await loginRuntimeInteractionSubmitHandler(
      createContext({
        params: { interaction_id: 'interaction_1' },
        body: {
          step_id: 'entry:step',
          contract_hash: startData.contract_hash,
          signature: startData.signature,
        },
      })
    );

    const expiry = mocks.coreAdapter.execute.mock.calls.find(([sql]) =>
      String(sql).includes("SET state = 'expired'")
    );
    const context = JSON.parse(String((expiry?.[1] as unknown[])[1])) as Record<string, unknown>;
    expect(context).not.toHaveProperty('screen_answers');
    // Only over the context read: a concurrent submit's answers are left to the maintenance.
    expect(String(expiry?.[0])).toContain('AND context_json IS ?');
    expect(JSON.parse(String((expiry?.[1] as unknown[])[4]))).toHaveProperty('screen_answers');
  });

  it('marks expired Flow interactions and deletes stale step rows during cleanup', async () => {
    mocks.coreAdapter.execute
      .mockResolvedValueOnce({ success: true, rowsAffected: 2 })
      .mockResolvedValueOnce({ success: true, rowsAffected: 3 });

    const result = await cleanupExpiredFlowInteractions(
      mocks.coreAdapter as DatabaseAdapter,
      'tenant_test',
      {
        now: 1782770600,
        retentionSeconds: 3600,
      }
    );

    expect(result).toEqual({ expired: 2, deletedSteps: 3 });
    expect(mocks.coreAdapter.execute).toHaveBeenCalledWith(
      expect.stringContaining("SET state = 'expired'"),
      [1782770600, 'tenant_test', 1782770600]
    );
    expect(mocks.coreAdapter.execute).toHaveBeenCalledWith(
      expect.stringContaining("SET steps_json = '[]'"),
      ['tenant_test', 1782767000]
    );
  });
});

describe('the re-authentication challenge of a SAML request', () => {
  const SP = 'https://sp.example.test/entity';
  const ISSUED_AT = 1_700_000_123_000;

  beforeEach(() => {
    resetAdapter();
  });

  const samlChallenge = (
    change: { metadata?: Record<string, unknown>; [key: string]: unknown } = {}
  ) => ({
    id: 'saml_challenge_1',
    tenantId: 'tenant_test',
    type: 'reauth',
    userId: 'user_1',
    challenge: 'saml_challenge_1',
    createdAt: Date.now(),
    expiresAt: Date.now() + 300_000,
    consumed: false,
    ...change,
    metadata: {
      protocol: 'saml',
      saml_request_id: '_request-1',
      saml_sp_entity_id: SP,
      tenant_id: 'tenant_test',
      sessionUserId: 'user_1',
      reauth_issued_at: ISSUED_AT,
      ...change.metadata,
    },
  });

  /** What the Login UI sends for a SAML request that comes with a challenge. */
  const samlStartBody = (change: Record<string, unknown> = {}) => ({
    flow_kind: 'login',
    target_type: 'saml_sp',
    target_id: SP,
    saml_sp_id: SP,
    saml_sp_entity_id: SP,
    saml_request_id: '_request-1',
    return_to: 'saml_sso',
    authorization_challenge_id: 'saml_challenge_1',
    ...change,
  });

  async function startWith(body: Record<string, unknown>, challenge: unknown) {
    mocks.challengeStore.getChallengeRpc.mockResolvedValueOnce(challenge);
    mockStartQueries();
    const response = await loginRuntimeInteractionStartHandler(createContext({ body }));
    return { response, data: await readJson(response) };
  }

  describe('starting a Flow with it', () => {
    it('is accepted for the request, SP and tenant it was issued for', async () => {
      const { response, data } = await startWith(samlStartBody(), samlChallenge());

      expect(response.status).toBe(200);
      expect(data.interaction).toMatchObject({ current_step_id: 'auth:step' });
    });

    it.each([
      ['another AuthnRequest', samlStartBody({ saml_request_id: '_request-2' }), samlChallenge()],
      [
        'another SP',
        samlStartBody({
          target_id: 'https://other.example.test/entity',
          saml_sp_id: 'https://other.example.test/entity',
          saml_sp_entity_id: 'https://other.example.test/entity',
        }),
        samlChallenge(),
      ],
      [
        'another tenant than its own binding says',
        samlStartBody(),
        samlChallenge({ metadata: { tenant_id: 'tenant_other' } }),
      ],
      [
        'a challenge that is not a re-authentication',
        samlStartBody(),
        samlChallenge({ type: 'login' }),
      ],
      [
        'the challenge of an OIDC authorization request',
        samlStartBody(),
        samlChallenge({ metadata: { protocol: undefined, client_id: 'client_1' } }),
      ],
    ])('is refused for %s', async (_name, body, challenge) => {
      const { response, data } = await startWith(body, challenge);

      expect(response.status).toBe(403);
      expect(data.error).toBe('authorization_challenge_mismatch');
      expect(mocks.coreAdapter.queryOne).not.toHaveBeenCalled();
      expect(mocks.coreAdapter.batch).not.toHaveBeenCalled();
    });

    it.each([
      [
        'a Flow assigned to another SP than the one it is bound to',
        samlStartBody({ target_id: 'https://other.example.test/entity' }),
      ],
      ['a target that also names an OIDC client', samlStartBody({ client_id: 'client_1' })],
    ])('is refused for %s, as a target that names two apps', async (_name, body) => {
      const { response, data } = await startWith(body, samlChallenge());

      expect(response.status).toBe(400);
      expect(data.error).toBe('invalid_target');
      expect(mocks.coreAdapter.batch).not.toHaveBeenCalled();
    });

    it('is not accepted for an OIDC client', async () => {
      const { response, data } = await startWith(
        {
          flow_kind: 'login',
          client_id: 'client_1',
          authorization_challenge_id: 'saml_challenge_1',
        },
        samlChallenge({ metadata: { client_id: 'client_1' } })
      );

      expect(response.status).toBe(403);
      expect(data.error).toBe('authorization_challenge_mismatch');
      expect(mocks.coreAdapter.batch).not.toHaveBeenCalled();
    });

    it('cannot be used as an OIDC Login UI tenant challenge', async () => {
      const { response, data } = await startWith(
        { flow_kind: 'login', authorization_challenge_id: 'saml_challenge_1' },
        samlChallenge()
      );

      expect(response.status).toBe(403);
      expect(data.error).toBe('authorization_challenge_mismatch');
    });

    it('is refused once it is gone', async () => {
      const { response, data } = await startWith(samlStartBody(), null);

      expect(response.status).toBe(400);
      expect(data.error).toBe('authorization_request_expired');
    });
  });

  describe('the session check of a Flow started with it', () => {
    const samlContext = {
      protocol: 'saml',
      target_type: 'saml_sp',
      target_id: SP,
      client_id: null,
      saml_sp_id: SP,
      saml_sp_entity_id: SP,
      saml_request_id: '_request-1',
      authorization_challenge_id: 'saml_challenge_1',
      return_to: 'saml_sso',
    };

    /** Submit the session check with the browser's session; the challenge is read as stored. */
    async function sessionCheck(session: { userId?: string; data: Record<string, unknown> }) {
      const { data: startData } = await startWith(samlStartBody(), samlChallenge());
      resetAdapter();
      const actual = await vi.importActual<typeof import('../direct-auth')>('../direct-auth');
      // The rule that judges the session is the real one, reading the challenge as stored.
      mocks.readAuthorizationChallengeFreshness.mockImplementation(
        actual.readAuthorizationChallengeFreshness
      );
      mocks.challengeStore.getChallengeRpc.mockResolvedValue(samlChallenge());
      mocks.consumeAuthorizationChallengeContinuation.mockResolvedValue({
        type: 'reauth',
        redirectUrl: '/saml/idp/sso?saml_request_id=_request-1',
      });
      mockSubmitQueries({
        expiresAt: Number((startData.interaction as Record<string, unknown>).expires_at),
        contractHash: String(startData.contract_hash),
        signature: String(startData.signature),
        currentNodeId: 'session-check',
        currentStepId: 'session-check:step',
        stepState: 'pending',
        runtimeSnapshot: sessionCheckRuntime,
        editorSnapshot: sessionCheckEditor,
        samlSpId: SP,
        context: samlContext,
      });
      mocks.sessionStore.getSessionRpc.mockResolvedValue({
        userId: session.userId ?? 'user_1',
        expiresAt: Date.now() + 60_000,
        createdAt: 1_700_000_000_000,
        data: { authTime: 1_700_000_123, ...session.data },
      });
      const response = await loginRuntimeInteractionSubmitHandler(
        createContext({
          params: { interaction_id: 'interaction_1' },
          headers: { Cookie: 'authrim_session=sess_runtime_1' },
          body: {
            step_id: 'session-check:step',
            node_id: 'session-check',
            contract_hash: startData.contract_hash,
            signature: startData.signature,
          },
        })
      );
      return { response, data: await readJson(response) };
    }

    it.each([
      ['proven before the person was sent', { amr: ['passkey'], proven_at: ISSUED_AT - 1 }],
      ['of unknown proof time', { amr: ['passkey'] }],
      ['whose method is not known', { proven_at: ISSUED_AT + 10 }],
    ])('does not complete with a session %s: the person signs in', async (_name, data) => {
      const { response, data: body } = await sessionCheck({ data });

      expect(response.status).toBe(200);
      expect(body.completed).toBe(false);
      expect(body.step).toMatchObject({ id: 'auth:step' });
      expect(mocks.consumeAuthorizationChallengeContinuation).not.toHaveBeenCalled();
    });

    it('does not complete with the session of another person, however new', async () => {
      const { response, data } = await sessionCheck({
        userId: 'user_2',
        data: { amr: ['passkey'], proven_at: ISSUED_AT + 10 },
      });

      expect(response.status).toBe(200);
      expect(data.completed).toBe(false);
      expect(data.step).toMatchObject({ id: 'auth:step' });
      expect(mocks.consumeAuthorizationChallengeContinuation).not.toHaveBeenCalled();
    });

    it("completes with the person's session proven after they were sent, and judges that proof against the challenge", async () => {
      const { response, data } = await sessionCheck({
        data: { amr: ['passkey'], proven_at: ISSUED_AT + 10 },
      });

      expect(response.status).toBe(200);
      expect(data.completed).toBe(true);
      expect(mocks.consumeAuthorizationChallengeContinuation).toHaveBeenCalledWith(
        expect.anything(),
        'tenant_test',
        'saml_challenge_1',
        'user_1',
        expect.any(Number),
        expect.any(String),
        'passkey',
        ISSUED_AT + 10
      );
      // The person goes back to the request, as for any SAML sign-in.
      expect(JSON.stringify(data)).toContain('/saml/idp/sso?saml_request_id=_request-1');
    });

    it('completes with a session whose sign-in re-proved it in place', async () => {
      const { data } = await sessionCheck({
        data: {
          amr: ['pwd', 'totp'],
          proven_at: ISSUED_AT - 3_600_000,
          reauth_proven_amr: ['totp'],
          reauth_proven_at: ISSUED_AT + 5,
        },
      });

      expect(data.completed).toBe(true);
    });
  });
});

describe('stopping a sign-in and going back to the app', () => {
  const SP = 'https://sp.example.test/entity';
  const cancelRuntime = (
    config: FlowRuntimeJsonObject,
    flowKind = 'login'
  ): FlowRuntimeContract => ({
    flow_kind: flowKind as 'login',
    ui: {
      steps: [
        {
          id: 'entry:step',
          source_node_id: 'entry',
          component: 'interaction_context',
          render: false,
        },
        {
          id: 'auth:step',
          source_node_id: 'auth',
          component: 'authentication_method_selector',
          render: true,
          config,
        },
      ],
    },
  });

  async function cancel(options: {
    config?: FlowRuntimeJsonObject;
    flowKind?: string;
    state?: string;
    context?: Record<string, unknown>;
    clientId?: string | null;
    samlSpId?: string | null;
    body?: Record<string, unknown>;
    headers?: Record<string, string>;
    /** The authorization request the app made, as the challenge store holds it. */
    challenge?: Record<string, unknown> | null;
    /** The interaction's write fails (the database is down). */
    failWrite?: boolean;
    /** Using up the authorization request fails after the interaction ended. */
    consumeFails?: boolean;
    /** Another sign-in of the same request used it up between this cancel's peek and consume. */
    consumedMeanwhile?: boolean;
    /** Who consumed it meanwhile (an operation id); none: another sign-in. */
    consumedBy?: string;
    /** The record that this cancel closed the request cannot be written. */
    flagWriteFails?: boolean;
  }) {
    resetAdapter();
    const snapshot = cancelRuntime(options.config ?? { on_cancel: 'error' }, options.flowKind);
    const { data: startData } = await startInteraction({ flow_kind: 'login' }, snapshot);
    resetAdapter();
    mocks.coreAdapter.queryOne.mockImplementation(async (sql: string) => {
      const text = String(sql);
      if (text.includes('FROM flow_interactions')) {
        return {
          id: 'interaction_1',
          flow_id: 'flow_login',
          flow_version_id: 'fv_1',
          user_id: null,
          client_id: options.clientId ?? null,
          saml_sp_id: options.samlSpId ?? null,
          state: options.state ?? 'active',
          current_node_id: 'auth',
          current_step_id: 'auth:step',
          context_json: JSON.stringify(
            options.context ?? { protocol: 'oidc', target_type: 'tenant', locale: 'en' }
          ),
          contract_hash: startData.contract_hash,
          signature: startData.signature,
          expires_at: Number((startData.interaction as Record<string, unknown>).expires_at),
        };
      }
      if (text.includes('FROM flow_versions')) {
        return {
          id: 'fv_1',
          flow_id: 'flow_login',
          schema_version: 'authrim.login_ui.contract.v1',
          runtime_snapshot_json: JSON.stringify(snapshot),
          editor_snapshot_json: null,
          published_at: 1782770000,
        };
      }
      return undefined;
    });
    if (options.challenge !== undefined) {
      mocks.challengeStore.getChallengeRpc.mockResolvedValue(options.challenge);
      if (options.challenge)
        mocks.challengeStore.consumeChallengeRpc.mockResolvedValue(options.challenge);
      else mocks.challengeStore.consumeChallengeRpc.mockRejectedValue(new Error('gone'));
    }
    if (options.consumeFails) {
      mocks.challengeStore.consumeChallengeRpc.mockRejectedValue(new Error('store down'));
    }
    if (options.consumedMeanwhile && options.challenge) {
      mocks.challengeStore.getChallengeRpc
        .mockReset()
        .mockResolvedValueOnce(options.challenge)
        .mockResolvedValue({
          ...options.challenge,
          consumed: true,
          ...(options.consumedBy ? { consumedBy: options.consumedBy } : {}),
        });
      mocks.challengeStore.consumeChallengeRpc.mockRejectedValue(
        new Error('Challenge already consumed')
      );
    }
    if (options.flagWriteFails) {
      mocks.coreAdapter.execute.mockImplementation(async (sql: string) => {
        if (String(sql).includes("state = 'failed' AND context_json = ?")) {
          throw new Error('db down');
        }
        return { success: true, rowsAffected: 1 };
      });
    }
    if (options.failWrite) mocks.coreAdapter.batch.mockRejectedValue(new Error('db down'));
    const context = createContext({
      params: { interaction_id: 'interaction_1' },
      headers: options.headers,
      body: {
        step_id: 'auth:step',
        node_id: 'auth',
        contract_hash: startData.contract_hash,
        signature: startData.signature,
        ...options.body,
      },
    }) as unknown as Record<string, unknown> & { req: Record<string, unknown> };
    // What redirectWithError and the issuer need of a real request.
    context.get = (key: string) => (key === 'tenantId' ? 'tenant_test' : undefined);
    context.redirect = (url: string, status = 302) =>
      new Response(null, { status, headers: { Location: url } });
    context.req.raw = new Request('https://first.test.authrim.com/api/v1/login/interactions/x');
    const response = await loginRuntimeInteractionCancelHandler(context as never);
    return { response, data: await readJson(response), startData };
  }

  const appRequest = {
    protocol: 'oidc',
    target_type: 'oidc_client',
    authorization_challenge_id: 'challenge_1',
    locale: 'en',
  };
  const samlRequest = {
    protocol: 'saml',
    target_type: 'saml_sp',
    saml_request_id: 'req_1',
    saml_login_nonce_hash: 'nonce-hash',
    saml_sp_entity_id: SP,
    locale: 'en',
  };
  const loginChallenge = (extra: Record<string, unknown> = {}) => ({
    tenantId: 'tenant_test',
    type: 'login',
    userId: 'anonymous',
    consumed: false,
    metadata: {
      client_id: 'rp-client',
      redirect_uri: 'https://rp.example.test/cb',
      state: 'xyz',
      response_type: 'code',
      ...extra,
    },
  });
  const cancelWrite = () =>
    (mocks.coreAdapter.batch.mock.calls[0]?.[0] as Array<{ sql: string; params: unknown[] }>)?.[0];

  it('sends the app access_denied with its state and issuer, ending the interaction', async () => {
    const { response, data } = await cancel({
      clientId: 'rp-client',
      context: appRequest,
      challenge: loginChallenge({ cancel_uri: 'https://rp.example.test/cancelled' }),
    });
    expect(response.status).toBe(200);
    const url = new URL(String(data.redirect_url));
    // To the app's cancel_uri when it gave one, as for a denied consent.
    expect(`${url.origin}${url.pathname}`).toBe('https://rp.example.test/cancelled');
    expect(url.searchParams.get('error')).toBe('access_denied');
    expect(url.searchParams.get('state')).toBe('xyz');
    expect(url.searchParams.get('iss')).toBeTruthy();
    expect(mocks.challengeStore.consumeChallengeRpc).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'challenge_1', type: 'login' })
    );
    expect(cancelWrite().sql).toContain("SET state = 'failed'");
    // Under the claim, and only from the step it was read at (as a submit).
    expect(cancelWrite().sql).toContain('AND current_step_id = ? AND submit_claim_id = ?');
  });

  it('answers a form post as data for a caller that asked for it', async () => {
    const { response, data } = await cancel({
      clientId: 'rp-client',
      context: appRequest,
      headers: { 'X-Authrim-Relay': 'structured' },
      challenge: loginChallenge({ response_mode: 'form_post' }),
    });
    expect(response.status).toBe(200);
    expect(data.form_post).toMatchObject({ action: 'https://rp.example.test/cb' });
    const fields = Object.fromEntries((data.form_post as { fields: [string, string][] }).fields);
    expect(fields).toMatchObject({ error: 'access_denied', state: 'xyz' });
    expect(fields.iss).toBeTruthy();
  });

  it('does not end the interaction when the authorization request is gone', async () => {
    const { response, data } = await cancel({
      clientId: 'rp-client',
      context: appRequest,
      challenge: null,
    });
    expect(response.status).toBe(409);
    expect(data.error).toBe('cancel_not_available');
    expect(mocks.coreAdapter.batch).not.toHaveBeenCalled();
  });

  it('does not accept a request of another app', async () => {
    const { response, data } = await cancel({
      clientId: 'rp-client',
      context: appRequest,
      challenge: loginChallenge({ client_id: 'another-client' }),
    });
    expect(response.status).toBe(409);
    expect(data.error).toBe('cancel_not_available');
    expect(mocks.challengeStore.consumeChallengeRpc).not.toHaveBeenCalled();
  });

  it('hands a SAML request to the IdP with a one-time token kept hashed in the interaction', async () => {
    const { response, data } = await cancel({ samlSpId: SP, context: samlRequest });
    expect(response.status).toBe(200);
    const url = new URL(String(data.redirect_url), 'https://idp.test');
    expect(url.pathname).toBe('/saml/idp/login-cancel');
    expect(url.searchParams.get('interaction_id')).toBe('interaction_1');
    const token = url.searchParams.get('token') ?? '';
    expect(token.length).toBeGreaterThanOrEqual(32);
    const write = cancelWrite();
    expect(write.sql).toContain("SET state = 'failed'");
    const stored = JSON.parse(String(write.params[2])) as {
      saml_request_id?: string;
      login_cancel: { token_hash: string };
    };
    expect(stored.saml_request_id).toBe('req_1');
    expect(JSON.stringify(stored)).not.toContain(token);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
    expect(stored.login_cancel.token_hash).toBe(
      Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
    );
    // The authorization challenge is not touched: the IdP uses up the stored AuthnRequest.
    expect(mocks.challengeStore.consumeChallengeRpc).not.toHaveBeenCalled();
  });

  it.each([
    ['the Flow keeps the person on the screen', { config: {} }],
    ['the option is stay', { config: { on_cancel: 'stay' } }],
    ['the Flow is not a sign-in', { flowKind: 'registration' }],
    [
      'no app request started the sign-in',
      { context: { protocol: 'oidc', target_type: 'tenant' } },
    ],
    ['the interaction is no longer live', { state: 'failed' }],
    ['the interaction was completed', { state: 'completed' }],
  ])('refuses with cancel_not_available when %s', async (_label, options) => {
    const { response, data } = await cancel({
      clientId: 'rp-client',
      context: appRequest,
      challenge: loginChallenge(),
      ...options,
    });
    expect(response.status).toBe(409);
    expect(data.error).toBe('cancel_not_available');
    expect(mocks.coreAdapter.batch).not.toHaveBeenCalled();
    expect(mocks.challengeStore.consumeChallengeRpc).not.toHaveBeenCalled();
  });

  it('refuses a cancel of a contract it did not sign', async () => {
    const { response } = await cancel({
      clientId: 'rp-client',
      context: appRequest,
      challenge: loginChallenge(),
      body: { signature: 'tampered' },
    });
    expect(response.status).toBe(403);
    expect(mocks.coreAdapter.batch).not.toHaveBeenCalled();
  });

  it('offers no SAML cancel to an interaction started without a login nonce', async () => {
    const { response, data } = await cancel({
      samlSpId: SP,
      context: { ...samlRequest, saml_login_nonce_hash: undefined },
    });
    expect(response.status).toBe(409);
    expect(data.error).toBe('cancel_not_available');
    expect(mocks.coreAdapter.batch).not.toHaveBeenCalled();
  });

  it('leaves everything usable when the write fails, and the challenge is not used up', async () => {
    resetAdapter();
    const failing = cancel({
      clientId: 'rp-client',
      context: appRequest,
      challenge: loginChallenge(),
      failWrite: true,
    });
    await expect(failing).rejects.toThrow('db down');
    expect(mocks.challengeStore.consumeChallengeRpc).not.toHaveBeenCalled();
    // The claim is let go of, so the same cancel can be sent again.
    expect(
      mocks.coreAdapter.execute.mock.calls.some(([sql]) =>
        String(sql).includes('SET submit_claim_id = NULL')
      )
    ).toBe(true);
  });

  it('stores the answer with the ended interaction, and answers retryably while the challenge cannot be used up', async () => {
    const { response, data } = await cancel({
      clientId: 'rp-client',
      context: appRequest,
      challenge: loginChallenge(),
      consumeFails: true,
    });
    // The interaction is ended with its answer, but the app is not answered until the
    // authorization request is closed.
    expect(response.status).toBe(503);
    expect(data.error).toBe('temporarily_unavailable');
    const stored = JSON.parse(String(cancelWrite().params[2])) as {
      login_cancel_answer: { redirect_url: string };
    };
    expect(stored.login_cancel_answer.redirect_url).toContain('error=access_denied');
  });

  it('answers a repeat of the cancel with the stored answer, authorised as before', async () => {
    const answer = { redirect_url: 'https://rp.example.test/cb?error=access_denied&state=xyz' };
    const repeat = await cancel({
      clientId: 'rp-client',
      state: 'failed',
      context: { ...appRequest, login_cancel_answer: answer },
    });
    expect(repeat.response.status).toBe(200);
    expect(repeat.data).toEqual(answer);
    expect(mocks.coreAdapter.batch).not.toHaveBeenCalled();
    // The authorization request is closed again (a no-op when it already is).
    expect(mocks.challengeStore.consumeChallengeRpc).toHaveBeenCalled();

    // Not without the signature.
    const forged = await cancel({
      clientId: 'rp-client',
      state: 'failed',
      context: { ...appRequest, login_cancel_answer: answer },
      body: { signature: 'tampered' },
    });
    expect(forged.response.status).toBe(403);
    // An interaction that failed another way has no answer to repeat.
    const other = await cancel({ clientId: 'rp-client', state: 'failed', context: appRequest });
    expect(other.response.status).toBe(409);
    expect(other.data.error).toBe('cancel_not_available');
  });

  it('does not claim access_denied for a request another sign-in used meanwhile', async () => {
    const { response, data } = await cancel({
      clientId: 'rp-client',
      context: appRequest,
      challenge: loginChallenge(),
      consumedMeanwhile: true,
    });
    // The interaction is ended (with its answer stored), but the app is not told access_denied.
    expect(response.status).toBe(409);
    expect(data.error).toBe('cancel_not_available');
    expect(String(cancelWrite().sql)).toContain("SET state = 'failed'");
  });

  it('retries closing the authorization request on a repeat, and answers only once this cancel closed it', async () => {
    const answer = { redirect_url: 'https://rp.example.test/cb?error=access_denied&state=xyz' };
    const ended = {
      clientId: 'rp-client',
      state: 'failed',
      context: { ...appRequest, login_cancel_answer: answer },
    };
    // Still open and the store refuses to consume it: retryable, no answer yet.
    const stuck = await cancel({ ...ended, challenge: loginChallenge(), consumeFails: true });
    expect(stuck.response.status).toBe(503);
    expect(mocks.challengeStore.consumeChallengeRpc).toHaveBeenCalled();
    // Used by another sign-in, or gone (not told from used): the sign-in went on elsewhere.
    const used = await cancel({
      ...ended,
      challenge: { ...loginChallenge(), consumed: true },
      consumeFails: true,
    });
    expect(used.response.status).toBe(409);
    expect(used.data.error).toBe('cancel_not_available');
    const gone = await cancel({ ...ended, challenge: null });
    expect(gone.response.status).toBe(409);
    // This cancel's consume now succeeds: the stored answer, and the close is recorded.
    const closed = await cancel({ ...ended, challenge: loginChallenge() });
    expect(closed.response.status).toBe(200);
    expect(closed.data).toEqual(answer);
    const recorded = mocks.coreAdapter.execute.mock.calls.find(([sql]) =>
      String(sql).includes("state = 'failed' AND context_json = ?")
    );
    expect(JSON.parse(String((recorded?.[1] as unknown[])[0]))).toMatchObject({
      login_cancel_challenge_closed: true,
    });
  });

  it('names its own operation when it uses the authorization request up', async () => {
    await cancel({ clientId: 'rp-client', context: appRequest, challenge: loginChallenge() });
    expect(mocks.challengeStore.consumeChallengeRpc).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'challenge_1', operationId: 'cancel:interaction_1' })
    );
  });

  it('answers a repeat with the stored answer when its own consume landed but the record of it did not', async () => {
    const answer = { redirect_url: 'https://rp.example.test/cb?error=access_denied&state=xyz' };
    // The first cancel consumed the request, but could not record that.
    const first = await cancel({
      clientId: 'rp-client',
      context: appRequest,
      challenge: loginChallenge(),
      flagWriteFails: true,
    });
    expect(first.response.status).toBe(200);
    // The repeat finds the request consumed by this cancel's own operation: closed, not elsewhere.
    const repeat = await cancel({
      clientId: 'rp-client',
      state: 'failed',
      context: { ...appRequest, login_cancel_answer: answer },
      challenge: { ...loginChallenge(), consumed: true, consumedBy: 'cancel:interaction_1' },
      consumeFails: true,
    });
    expect(repeat.response.status).toBe(200);
    expect(repeat.data).toEqual(answer);
  });

  it('answers when the consume answer was lost but the request records this cancel as its consumer', async () => {
    const { response, data } = await cancel({
      clientId: 'rp-client',
      context: appRequest,
      challenge: loginChallenge(),
      consumedMeanwhile: true,
      consumedBy: 'cancel:interaction_1',
    });
    expect(response.status).toBe(200);
    expect(String(data.redirect_url)).toContain('error=access_denied');
  });

  it('refuses when the request was consumed by another operation', async () => {
    const { response, data } = await cancel({
      clientId: 'rp-client',
      context: appRequest,
      challenge: loginChallenge(),
      consumedMeanwhile: true,
      consumedBy: 'cancel:another-interaction',
    });
    expect(response.status).toBe(409);
    expect(data.error).toBe('cancel_not_available');
  });

  it('answers a repeat directly once the cancel has recorded that it closed the request', async () => {
    const answer = { redirect_url: 'https://rp.example.test/cb?error=access_denied&state=xyz' };
    const repeat = await cancel({
      clientId: 'rp-client',
      state: 'failed',
      context: {
        ...appRequest,
        login_cancel_answer: answer,
        login_cancel_challenge_closed: true,
      },
    });
    expect(repeat.response.status).toBe(200);
    expect(repeat.data).toEqual(answer);
    expect(mocks.challengeStore.consumeChallengeRpc).not.toHaveBeenCalled();
  });

  it('accepts a cancel that leaves the step out', async () => {
    const { response } = await cancel({
      clientId: 'rp-client',
      context: appRequest,
      challenge: loginChallenge(),
      body: { step_id: undefined, node_id: undefined },
    });
    expect(response.status).toBe(200);
  });

  it('is answered step_conflict when a submit holds the interaction, changing nothing', async () => {
    resetAdapter();
    const snapshot = cancelRuntime({ on_cancel: 'error' });
    const { data: startData } = await startInteraction({ flow_kind: 'login' }, snapshot);
    resetAdapter();
    mocks.challengeStore.getChallengeRpc.mockResolvedValue(loginChallenge());
    const row = {
      id: 'interaction_1',
      flow_id: 'flow_login',
      flow_version_id: 'fv_1',
      user_id: null,
      client_id: 'rp-client',
      saml_sp_id: null,
      state: 'active',
      current_node_id: 'auth',
      current_step_id: 'auth:step',
      context_json: JSON.stringify(appRequest),
      contract_hash: startData.contract_hash,
      signature: startData.signature,
      expires_at: Number((startData.interaction as Record<string, unknown>).expires_at),
    };
    mocks.coreAdapter.queryOne.mockImplementation(async (sql: string) =>
      String(sql).includes('FROM flow_interactions')
        ? row
        : String(sql).includes('FROM flow_versions')
          ? {
              id: 'fv_1',
              flow_id: 'flow_login',
              schema_version: 'authrim.login_ui.contract.v1',
              runtime_snapshot_json: JSON.stringify(snapshot),
              editor_snapshot_json: null,
              published_at: 1782770000,
            }
          : undefined
    );
    // The claim is refused (a submit holds it) while the interaction is still open.
    mocks.coreAdapter.execute.mockResolvedValue({ success: true, rowsAffected: 0 });
    const response = await loginRuntimeInteractionCancelHandler(
      createContext({
        params: { interaction_id: 'interaction_1' },
        body: {
          step_id: 'auth:step',
          contract_hash: startData.contract_hash,
          signature: startData.signature,
        },
      })
    );
    expect(response.status).toBe(409);
    expect((await readJson(response)).error).toBe('step_conflict');
    expect(mocks.coreAdapter.batch).not.toHaveBeenCalled();
    expect(mocks.challengeStore.consumeChallengeRpc).not.toHaveBeenCalled();
  });
});

describe('resolveSignUpScreen', () => {
  const step = (id: string, component: string, screenRef?: string) => ({
    id,
    source_node_id: id.replace(':step', ''),
    component,
    render: true,
    config: screenRef ? { screen_ref: screenRef } : {},
  });
  const runtime = {
    flow_kind: 'signup',
    ui: {
      steps: [
        step('signup:step', 'registration_method_selector', 'registration_custom'),
        step('built-in:step', 'registration_method_selector'),
        step('code:step', 'email_verification', 'code_input'),
        step('survey:step', 'screen', 'survey'),
      ],
    },
  };
  const screens: Record<string, unknown[]> = {
    registration_custom: [
      { field: 'email', label: 'Email', required: true },
      { field: 'company', label: 'Company' },
      { field: 'signup', block_type: 'auth_widget', auth_method: 'passkey' },
    ],
    code_input: [{ field: 'code', block_type: 'code_input_widget' }],
    survey: [{ field: 'plan', label: 'Plan' }],
  };
  let versionSeq = 0;

  function reads(input: {
    currentStepId: string;
    visited?: Array<string | { stepId: string; createdAt: number; completedAtMs?: number }>;
    /** What a read of one second's visits answers (the edge of the look-back). */
    sameSecond?: Array<{ stepId: string; createdAt: number; completedAtMs?: number }>;
    state?: string;
    expiresAt?: number;
  }) {
    versionSeq += 1;
    const versionId = `fv_signup_${versionSeq}`;
    mocks.coreAdapter.queryOne.mockImplementation(async (sql: string, params: unknown[]) => {
      const text = String(sql);
      if (text.includes('FROM flow_interactions')) {
        const normalizedVisited = (input.visited ?? []).map((visit, idx) =>
          typeof visit === 'string'
            ? {
                id: `v_${idx}`,
                node_id: visit.replace(':step', ''),
                step_id: visit,
                state: 'completed',
                selected_handle: null,
                state_json: null,
                created_at: 1,
                updated_at: 1,
              }
            : {
                id: `v_${idx}`,
                node_id: visit.stepId.replace(':step', ''),
                step_id: visit.stepId,
                state: 'completed',
                selected_handle: null,
                state_json:
                  visit.completedAtMs === undefined
                    ? null
                    : JSON.stringify({ completed_at_ms: visit.completedAtMs }),
                created_at: visit.createdAt,
                updated_at: visit.createdAt,
              }
        );
        const normalizedSameSecond = (input.sameSecond ?? []).map((visit, idx) => ({
          id: `ss_${idx}`,
          node_id: visit.stepId.replace(':step', ''),
          step_id: visit.stepId,
          state: 'completed',
          selected_handle: null,
          state_json:
            visit.completedAtMs === undefined
              ? null
              : JSON.stringify({ completed_at_ms: visit.completedAtMs }),
          created_at: visit.createdAt,
          updated_at: visit.createdAt,
        }));
        const allSteps =
          normalizedSameSecond.length > 0
            ? [
                ...normalizedVisited.filter(
                  (v) => v.created_at !== normalizedSameSecond[0].created_at
                ),
                ...normalizedSameSecond,
              ]
            : normalizedVisited;
        return {
          id: 'fi_1',
          flow_id: 'flow_1',
          flow_version_id: versionId,
          user_id: null,
          client_id: 'client_1',
          saml_sp_id: null,
          state: input.state ?? 'active',
          current_node_id: input.currentStepId.replace(':step', ''),
          current_step_id: input.currentStepId,
          steps_json: JSON.stringify(allSteps),
          context_json: '{}',
          contract_hash: 'hash',
          signature: 'sig',
          expires_at: input.expiresAt ?? Math.floor(Date.now() / 1000) + 600,
        };
      }
      if (text.includes('FROM flow_versions')) {
        return {
          id: versionId,
          flow_id: 'flow_1',
          schema_version: 1,
          runtime_snapshot_json: JSON.stringify(runtime),
          editor_snapshot_json: null,
          published_at: 1,
        };
      }
      if (text.includes('FROM screens')) {
        const ref = String(params[1]);
        const fields = screens[ref];
        return fields
          ? {
              id: `screen_${ref}`,
              screen_key: ref,
              display_name: ref,
              description: null,
              screen_kind: 'custom',
              fields_json: JSON.stringify(fields),
              localizations_json: null,
              settings_json: null,
            }
          : undefined;
      }
      return undefined;
    });
    const row = (visit: { stepId: string; createdAt: number; completedAtMs?: number }) => ({
      step_id: visit.stepId,
      created_at: visit.createdAt,
      state_json:
        visit.completedAtMs === undefined
          ? null
          : JSON.stringify({ completed_at_ms: visit.completedAtMs }),
    });
    mocks.coreAdapter.query.mockImplementation(async (sql: string) =>
      String(sql).includes('AND created_at = ?')
        ? (input.sameSecond ?? []).map(row)
        : String(sql).includes('FROM flow_interaction_steps')
          ? (input.visited ?? []).map((visit) =>
              typeof visit === 'string'
                ? { step_id: visit, created_at: 1, state_json: null }
                : {
                    step_id: visit.stepId,
                    created_at: visit.createdAt,
                    state_json:
                      visit.completedAtMs === undefined
                        ? null
                        : JSON.stringify({ completed_at_ms: visit.completedAtMs }),
                  }
            )
          : []
    );
  }

  const c = () => createContext({});

  it('takes the screen of the current step when a sign-up starts on it', async () => {
    reads({ currentStepId: 'signup:step' });
    const resolved = await resolveSignUpScreen(c(), 'tenant_1', 'fi_1');
    expect(resolved.kind).toBe('screen');
    expect(resolved).toMatchObject({
      stepId: 'signup:step',
      screen: { id: 'screen_registration_custom' },
    });
  });

  it('looks back from a code step to the step the sign-up started on', async () => {
    reads({ currentStepId: 'code:step', visited: ['code:step', 'survey:step', 'signup:step'] });
    await expect(resolveSignUpScreen(c(), 'tenant_1', 'fi_1')).resolves.toMatchObject({
      kind: 'screen',
      stepId: 'signup:step',
    });
  });

  it('orders the visits of one second by when each was completed', async () => {
    // The database lists them by second, then by id: here the earlier visit first.
    reads({
      currentStepId: 'code:step',
      visited: [
        { stepId: 'code:step', createdAt: 100 },
        { stepId: 'built-in:step', createdAt: 100, completedAtMs: 100_100 },
        { stepId: 'signup:step', createdAt: 100, completedAtMs: 100_400 },
      ],
    });
    await expect(resolveSignUpScreen(c(), 'tenant_1', 'fi_1')).resolves.toMatchObject({
      kind: 'screen',
      stepId: 'signup:step',
    });
  });

  it('reads every visit of the second at the edge of the look-back', async () => {
    // Twenty visits of one second fill the look-back without the latest (listed by id, it fell
    // past the limit); the read of that whole second has it.
    const filler = Array.from({ length: 19 }, (_, index) => ({
      stepId: 'survey:step',
      createdAt: 100,
      completedAtMs: 100_000 + index,
    }));
    const builtIn = { stepId: 'built-in:step', createdAt: 100, completedAtMs: 100_050 };
    const latest = { stepId: 'signup:step', createdAt: 100, completedAtMs: 100_900 };
    reads({
      currentStepId: 'code:step',
      visited: [...filler, builtIn],
      sameSecond: [...filler, builtIn, latest],
    });
    await expect(resolveSignUpScreen(c(), 'tenant_1', 'fi_1')).resolves.toMatchObject({
      kind: 'screen',
      stepId: 'signup:step',
    });
  });

  it('tells no step from more visits in one second than it reads', async () => {
    const visit = (index: number) => ({
      stepId: 'signup:step',
      createdAt: 100,
      completedAtMs: 100_000 + index,
    });
    const twenty = Array.from({ length: 20 }, (_, index) => visit(index));
    reads({
      currentStepId: 'code:step',
      visited: twenty,
      sameSecond: Array.from({ length: 200 }, (_, index) => visit(index)),
    });
    await expect(resolveSignUpScreen(c(), 'tenant_1', 'fi_1')).resolves.toMatchObject({
      kind: 'screen',
    });
    reads({
      currentStepId: 'code:step',
      visited: twenty,
      sameSecond: Array.from({ length: 201 }, (_, index) => visit(index)),
    });
    await expect(resolveSignUpScreen(c(), 'tenant_1', 'fi_1')).resolves.toEqual({
      kind: 'invalid',
      reason: 'not_a_sign_up_step',
    });
  });

  it('leaves a selector showing the built-in form to the Identity Schema', async () => {
    reads({ currentStepId: 'built-in:step' });
    await expect(resolveSignUpScreen(c(), 'tenant_1', 'fi_1')).resolves.toEqual({
      kind: 'built_in',
    });
  });

  it('is no place to sign up from without a sign-in step, or once the interaction ended', async () => {
    reads({ currentStepId: 'survey:step', visited: ['survey:step'] });
    await expect(resolveSignUpScreen(c(), 'tenant_1', 'fi_1')).resolves.toEqual({
      kind: 'invalid',
      reason: 'not_a_sign_up_step',
    });
    reads({ currentStepId: 'signup:step', state: 'completed' });
    await expect(resolveSignUpScreen(c(), 'tenant_1', 'fi_1')).resolves.toEqual({
      kind: 'invalid',
      reason: 'interaction_not_found',
    });
    reads({ currentStepId: 'signup:step', expiresAt: 1 });
    await expect(resolveSignUpScreen(c(), 'tenant_1', 'fi_1')).resolves.toMatchObject({
      reason: 'interaction_not_found',
    });
  });
});

describe('consent held from before sign-in, recorded later', () => {
  beforeEach(() => {
    mocks.statementFake.reset();
    mocks.statementFake.seed({ id: 'statement_news', slug: 'news' });
  });

  const policy = {
    id: 'auth:step',
    display_name: '',
    description: null,
    language: 'en',
    default_language: 'en',
    items: [
      {
        statement_id: 'statement_news',
        slug: 'news',
        category: 'marketing',
        title: 'News',
        description: '',
        document_url: null,
        inline_content: null,
        version: '20260701',
        version_id: 'statement_news_v1',
        is_required: false,
        content_mode: 'checkbox' as const,
        options: [],
        attribute_value_display: null,
        checkbox_mode: 'optional' as const,
        checkbox_default_checked: false,
        text_display: null,
        require_scroll: null,
        binding_type: null,
        binding_value: null,
        evidence_profile: null,
        language_fallback: null,
        display_order: 0,
      },
    ],
  };
  const interaction = { id: 'interaction_1', client_id: 'client_1', saml_sp_id: null };

  it('does not override an answer given after it, in a later step', async () => {
    const givenAtMs = Date.now() - 60_000;
    // Declined in a later step, after the held agreement was given.
    mocks.statementFake.answer('user_1', 'statement_news', {
      status: 'denied',
      updated_at: Date.now(),
    });
    await recordFlowStatementConsents({
      c: createContext({}) as never,
      db: mocks.coreAdapter,
      tenantId: 'default',
      interaction: interaction as never,
      policy,
      userId: 'user_1',
      decisions: { statement_news: { decision: 'accepted', selectedValue: null } },
      givenAtMs,
    });
    expect(mocks.statementFake.writes).toEqual([]);
    expect(mocks.statementFake.record('user_1', 'statement_news')?.status).toBe('denied');
  });

  it('records it when nothing was answered since', async () => {
    mocks.statementFake.answer('user_1', 'statement_news', {
      status: 'denied',
      updated_at: Date.now() - 120_000,
    });
    await recordFlowStatementConsents({
      c: createContext({}) as never,
      db: mocks.coreAdapter,
      tenantId: 'default',
      interaction: interaction as never,
      policy,
      userId: 'user_1',
      decisions: { statement_news: { decision: 'accepted', selectedValue: null } },
      givenAtMs: Date.now() - 60_000,
    });
    expect(mocks.statementFake.record('user_1', 'statement_news')?.status).toBe('granted');
  });

  it('does not withdraw an agreement for a box left unticked before sign-in', async () => {
    mocks.statementFake.answer('user_1', 'statement_news', {
      status: 'granted',
      updated_at: Date.now() - 120_000,
    });
    await recordFlowStatementConsents({
      c: createContext({}) as never,
      db: mocks.coreAdapter,
      tenantId: 'default',
      interaction: interaction as never,
      policy,
      userId: 'user_1',
      decisions: { statement_news: { decision: 'rejected', selectedValue: null } },
      givenAtMs: Date.now() - 60_000,
      heldBeforeSignIn: true,
    });
    expect(mocks.statementFake.writes).toEqual([]);
    expect(mocks.statementFake.record('user_1', 'statement_news')?.status).toBe('granted');
  });

  it('records a refusal by someone signed in as a withdrawal', async () => {
    mocks.statementFake.answer('user_1', 'statement_news', {
      status: 'granted',
      updated_at: Date.now() - 120_000,
    });
    await recordFlowStatementConsents({
      c: createContext({}) as never,
      db: mocks.coreAdapter,
      tenantId: 'default',
      interaction: interaction as never,
      policy,
      userId: 'user_1',
      decisions: { statement_news: { decision: 'rejected', selectedValue: null } },
      givenAtMs: Date.now() - 60_000,
    });
    expect(mocks.statementFake.record('user_1', 'statement_news')?.status).not.toBe('granted');
  });
});

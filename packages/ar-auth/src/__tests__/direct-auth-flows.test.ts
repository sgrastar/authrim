// These credential primitive tests run after service-flow admission. The real gate is exercised
// end to end by sign-in-sequence.test.ts, including denied and unbound requests.
vi.mock('../direct-auth-service-flow', () => ({ requireDirectServiceFlow: async () => null }));
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Buffer } from 'node:buffer';
import { invitationHolderForEmail } from '@authrim/ar-lib-core/services/invitation-auth-core';

type CoreUserFixture = {
  id: string;
  is_active?: boolean | number;
  user_type?: string;
  email_verified?: boolean;
  phone_number_verified?: boolean;
  created_at?: number;
  updated_at?: number;
  last_login_at?: number | null;
};
type PiiUserFixture = { id: string; email?: string | null; name?: string | null };

const mocks = vi.hoisted(() => {
  const authCodeStore = {
    storeCodeRpc: vi.fn(),
  };
  const challengeStore = {
    storeChallengeRpc: vi.fn(),
    consumeChallengeRpc: vi.fn(),
    getChallengeRpc: vi.fn(),
    deleteChallengeRpc: vi.fn(),
  };
  const rateLimiter = {
    incrementRpc: vi.fn(),
  };
  const sessionStore = {
    getSessionRpc: vi.fn(),
  };
  const coreAdapter = {
    query: vi.fn(async () => []),
    execute: vi.fn(),
    queryOne: vi.fn(),
  };
  const userCore = {
    findById: vi.fn<(id: string) => Promise<CoreUserFixture | null>>(),
    createUser: vi.fn(),
    updatePIIStatus: vi.fn(),
    updateLastLogin: vi.fn(),
  };
  const passkey = {
    findByUserId: vi.fn(),
    findByCredentialId: vi.fn(),
    updateCounterAfterAuth: vi.fn(),
    mirrorCounterAfterAuth: vi.fn(),
    create: vi.fn(),
  };
  const emailNotifier = {
    send: vi.fn<
      (_payload: unknown) => Promise<{ success: boolean; messageId?: string; error?: string }>
    >(),
  };
  const userPII = {
    findById: vi.fn<(id: string) => Promise<PiiUserFixture | null>>(),
    findByTenantAndEmail:
      vi.fn<(tenant: string, email: string) => Promise<PiiUserFixture | null>>(),
    createPII: vi.fn(),
  };

  return {
    authCodeStore,
    challengeStore,
    rateLimiter,
    sessionStore,
    coreAdapter,
    userCore,
    passkey,
    emailNotifier,
    getNotifier: vi.fn<(_channel: string) => typeof emailNotifier | null>(),
    userPII,
    getClient: vi.fn(),
    getWebOriginRegistry: vi.fn(),
    getTenantSettingsDocument: vi.fn(),
    getDefaultTenantId: vi.fn(),
    resolveTenantFromEmailDomain: vi.fn(),
    generateUserIdFromSettings: vi.fn(),
    publishEvent: vi.fn(),
    generateAuthenticationOptions: vi.fn(),
    verifyAuthenticationResponse: vi.fn(),
    generateRegistrationOptions: vi.fn(),
    verifyRegistrationResponse: vi.fn(),
    generateEmailCode: vi.fn(),
    hashEmailCode: vi.fn(),
    verifyEmailCodeHash: vi.fn(),
    hashEmail: vi.fn(),
    validateRegistrationFieldSubmissionFromEnv: vi.fn(),
    checkSignUpScreen: vi.fn(),
    persistRegistrationFieldValuesFromEnv: vi.fn(),
    verifyHumanVerificationForAction: vi.fn(),
    readLiteMode: vi.fn(),
    verifyEmailVerificationProtocol: vi.fn(),
    markOtpLoginEmailVerified: vi.fn(),
    clearAccountRegistrationPending: vi.fn(async () => undefined),
    ensureDatabaseAdapter: vi.fn((source) => source),
    resolveOtpAccountCoreDataContextByIdentifierFromHono: vi.fn(),
    resolveAccountDataContextByIdentifierFromHono: vi.fn(),
    resolveAccountDataContextFromHono: vi.fn(),
    resolvePasskeyProvisioningResumeUserId: vi.fn(),
    provisionTenantD1EmailAccount: vi.fn(),
    publishTenantD1PasskeyRoute: vi.fn(),
    findActiveInvitationByToken: vi.fn(),
    reserveInvitationUse: vi.fn(),
    findInvitationReservation: vi.fn(),
    findInvitationById: vi.fn(),
    bindInvitationReservation: vi.fn(),
    claimInvitationReservation: vi.fn(),
    releaseInvitationReservation: vi.fn(),
    applyInvitationAssignments: vi.fn(),
    getCookie: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    advancePasskeyCounterRpc: vi.fn(),
    reserveGrantBound: vi.fn(),
    createPIIContextFromHono: vi.fn(() => ({
      piiRepositories: {
        userPII,
      },
    })),
    createAccountAuthContextFromHono: vi.fn(),
  };
});

vi.mock('hono/cookie', () => ({
  getCookie: mocks.getCookie,
  setCookie: vi.fn(),
  deleteCookie: vi.fn(),
}));

vi.mock('@simplewebauthn/server', () => ({
  generateAuthenticationOptions: mocks.generateAuthenticationOptions,
  verifyAuthenticationResponse: mocks.verifyAuthenticationResponse,
  generateRegistrationOptions: mocks.generateRegistrationOptions,
  verifyRegistrationResponse: mocks.verifyRegistrationResponse,
}));

vi.mock('../utils/email-code-utils', () => ({
  generateEmailCode: mocks.generateEmailCode,
  hashEmailCode: mocks.hashEmailCode,
  verifyEmailCodeHash: mocks.verifyEmailCodeHash,
  hashEmail: mocks.hashEmail,
}));

vi.mock('../registration-field-utils', () => ({
  buildCanonicalProfileRuntimeUserFields: () => ({ piiFields: {}, sensitiveValues: {} }),
  validateRegistrationFieldSubmissionFromEnv: mocks.validateRegistrationFieldSubmissionFromEnv,
  persistRegistrationFieldValuesFromEnv: mocks.persistRegistrationFieldValuesFromEnv,
}));

vi.mock('../signup-screen-check', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../signup-screen-check')>()),
  checkSignUpScreen: mocks.checkSignUpScreen,
}));

vi.mock('../human-verification', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../human-verification')>()),
  verifyHumanVerificationForAction: mocks.verifyHumanVerificationForAction,
}));

vi.mock('../lite-mode', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lite-mode')>()),
  readLiteMode: mocks.readLiteMode,
}));

vi.mock('../email-verification-protocol', () => ({
  verifyEmailVerificationProtocol: mocks.verifyEmailVerificationProtocol,
}));

vi.mock('../account-provisioning', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../account-provisioning')>();
  return {
    ...actual,
    resolvePasskeyProvisioningResumeUserId: mocks.resolvePasskeyProvisioningResumeUserId,
    provisionTenantD1EmailAccount: mocks.provisionTenantD1EmailAccount,
    publishTenantD1PasskeyRoute: mocks.publishTenantD1PasskeyRoute,
  };
});

vi.mock('@authrim/ar-lib-core/services/invitation-auth-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@authrim/ar-lib-core/services/invitation-auth-core')>();
  return {
    ...actual,
    findActiveInvitationByToken: mocks.findActiveInvitationByToken,
    reserveInvitationUse: mocks.reserveInvitationUse,
    findInvitationReservation: mocks.findInvitationReservation,
    findInvitationById: mocks.findInvitationById,
    bindInvitationReservation: mocks.bindInvitationReservation,
    claimInvitationReservation: mocks.claimInvitationReservation,
    releaseInvitationReservation: mocks.releaseInvitationReservation,
    applyInvitationAssignments: mocks.applyInvitationAssignments,
  };
});

// Overrides the deleted-account re-registration check for one test (null: the real check).
const attemptRecording = vi.hoisted(() => ({
  resolve: vi.fn(async (..._args: unknown[]) => null as string | null),
  record: vi.fn(async (..._args: unknown[]) => null as string | null),
}));

const registrationCheck = vi.hoisted(() => ({
  override: null as null | 'blocked' | 'unavailable',
}));

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    checkEmailRegistration: async (...args: unknown[]) =>
      registrationCheck.override ??
      actual.checkEmailRegistration(
        ...(args as Parameters<typeof import('@authrim/ar-lib-core').checkEmailRegistration>)
      ),
    withGroupInputWrite: <T>(
      db: import('@authrim/ar-lib-core').DatabaseAdapter,
      tenant: string,
      user: string,
      operation: string,
      write: () => Promise<T>
    ) =>
      actual.withGroupInputWrite(
        {
          ...db,
          getType: () => 'd1',
          execute:
            typeof db.execute === 'function'
              ? db.execute.bind(db)
              : async () => ({ success: true, rowsAffected: 1 }),
          // D1 runs a batch's statements in order. The boundary's live-account lock and gated
          // insert each change the account's row as on D1, where the account row exists (the
          // send created it, or it is an existing account).
          batch: async (statements: Array<{ sql: string; params?: unknown[] }>) => {
            const results = [];
            for (const statement of statements)
              results.push(
                typeof db.execute === 'function'
                  ? await db.execute(statement.sql, statement.params)
                  : { success: true, rowsAffected: 1 }
              );
            return results;
          },
        },
        tenant,
        user,
        operation,
        write
      ),

    assertGuestCredentialAuthenticationAllowed: vi.fn(async () => undefined),
    resolveSignInAttemptInteraction: attemptRecording.resolve,
    recordSignInAttemptFailure: attemptRecording.record,
    CanonicalRuntimeUserStore: class {
      async findById(userId: string) {
        const core = await mocks.userCore.findById(userId);
        if (!core?.is_active) return null;
        const pii = await mocks.userPII.findById(userId);
        return {
          id: core.id,
          account_type: core.user_type === 'admin' ? 'admin' : 'user',
          active: core.is_active ? 1 : 0,
          email: pii?.email ?? null,
          name: pii?.name ?? null,
          email_verified: core.email_verified ? 1 : 0,
          phone_number_verified: core.phone_number_verified ? 1 : 0,
          created_at: new Date(core.created_at ?? Date.now()).toISOString(),
          updated_at: new Date(core.updated_at ?? Date.now()).toISOString(),
          last_login_at: core.last_login_at ?? null,
        };
      }
      async findByEmail(email: string) {
        const pii = await mocks.userPII.findByTenantAndEmail('tenant_test', email);
        if (!pii) return null;
        return this.findById(pii.id);
      }
      async findForOtpLogin(userId: string, trustedEmail: string) {
        const core = await mocks.userCore.findById(userId);
        if (!core?.is_active) return null;
        return {
          id: core.id,
          account_type: core.user_type === 'admin' ? 'admin' : 'end_user',
          active: 1,
          email: trustedEmail.toLowerCase(),
          name: null,
          email_verified: core.email_verified ? 1 : 0,
          created_at: new Date(core.created_at ?? Date.now()).toISOString(),
        };
      }
      async findAccountAuthenticationState(userId: string) {
        const core = await mocks.userCore.findById(userId);
        if (!core) return null;
        return {
          userId,
          accountType: core.user_type === 'admin' ? 'admin' : 'user',
          lifecycle: core.is_active ? 'active' : 'inactive',
          sourceVersionMs: 1_000,
        };
      }
      async syncUser(input: {
        userId: string;
        email?: string | null;
        name?: string | null;
        emailVerified?: boolean;
      }) {
        await mocks.userCore.createUser({
          id: input.userId,
          tenant_id: 'tenant_test',
          email_verified: input.emailVerified === true,
          user_type: 'end_user',
        });
        await mocks.userPII.createPII({
          id: input.userId,
          tenant_id: 'tenant_test',
          email: input.email,
          name: input.name,
          preferred_username: input.email?.split('@')[0],
        });
        await mocks.userCore.updatePIIStatus(input.userId, 'active');
        return { created: true, graph: null, profileAttributeCount: 0, contactPointCount: 0 };
      }
      async markEmailVerified(userId: string) {
        await mocks.coreAdapter.execute(
          'UPDATE users_core SET email_verified = 1, updated_at = ? WHERE id = ? AND tenant_id = ?',
          [Date.now(), userId, 'tenant_test']
        );
        return true;
      }
      async markEmailVerifiedAndTouchLastLogin(userId: string) {
        await mocks.coreAdapter.execute(
          'UPDATE users_core SET email_verified = 1, last_login_at = ?, updated_at = ? WHERE id = ? AND tenant_id = ?',
          [Date.now(), Date.now(), userId, 'tenant_test']
        );
        return true;
      }
      async touchLastLogin(userId: string) {
        await mocks.userCore.updateLastLogin(userId);
        return true;
      }
      async deleteUser() {
        return true;
      }
    },
    getTenantIdFromContext: vi.fn(() => 'tenant_test'),
    getDefaultTenantId: mocks.getDefaultTenantId,
    getTenantSettingsDocument: mocks.getTenantSettingsDocument,
    getClient: mocks.getClient,
    getWebOriginRegistry: mocks.getWebOriginRegistry,
    resolveTenantFromEmailDomain: mocks.resolveTenantFromEmailDomain,
    resolveAccountDataContextByIdentifierFromHono:
      mocks.resolveAccountDataContextByIdentifierFromHono,
    resolveOtpAccountCoreDataContextByIdentifierFromHono:
      mocks.resolveOtpAccountCoreDataContextByIdentifierFromHono,
    markOtpLoginEmailVerified: mocks.markOtpLoginEmailVerified,
    clearAccountRegistrationPending: mocks.clearAccountRegistrationPending,
    ensureDatabaseAdapter: mocks.ensureDatabaseAdapter,
    resolveAccountDataContextFromHono: mocks.resolveAccountDataContextFromHono,
    ensureAccountAuthenticationState: vi.fn(async (_env, _tenant, _user, loader) => loader()),
    advancePasskeyAuthenticationState: vi.fn(
      async (
        _env: Parameters<typeof actual.advancePasskeyAuthenticationState>[0],
        input: Parameters<typeof actual.advancePasskeyAuthenticationState>[1],
        loader: Parameters<typeof actual.advancePasskeyAuthenticationState>[2]
      ) => {
        const account = await loader();
        if (!account || account.lifecycle !== 'active') {
          throw new Error('account_authentication_not_allowed');
        }
        return mocks.advancePasskeyCounterRpc(
          input.tenantId,
          input.userId,
          `account:${input.userId}`,
          input.credentialId,
          input.storedCounter,
          input.observedCounter,
          input.observedAtMs
        );
      }
    ),
    getSessionRevocationStore: vi.fn(() => ({
      advancePasskeyCounterRpc: mocks.advancePasskeyCounterRpc,
    })),
    reserveGrantBound: mocks.reserveGrantBound,
    createAuthContextFromHono: vi.fn(() => ({
      coreAdapter: mocks.coreAdapter,
      repositories: {
        userCore: mocks.userCore,
        passkey: mocks.passkey,
      },
    })),
    createAccountAuthContextFromHono: mocks.createAccountAuthContextFromHono.mockImplementation(
      () => ({
        coreAdapter: mocks.coreAdapter,
        repositories: {
          userCore: mocks.userCore,
          passkey: mocks.passkey,
        },
      })
    ),
    createPIIContextFromHono: mocks.createPIIContextFromHono,
    hasPIIDatabase: vi.fn(() => true),
    isShardedSessionId: vi.fn((sessionId: string) => /^\d+_session_/.test(sessionId)),
    getSessionStoreBySessionId: vi.fn(() => ({ stub: mocks.sessionStore })),
    generateUserIdFromSettings: mocks.generateUserIdFromSettings,
    getChallengeStoreByChallengeId: vi.fn(async () => mocks.challengeStore),
    getChallengeStoreByUserId: vi.fn(async () => mocks.challengeStore),
    getRequiredPluginContext: vi.fn(() => ({
      registry: {
        getNotifier: mocks.getNotifier,
      },
    })),
    produceNotificationDelivery: vi.fn(
      async (
        _env: Parameters<typeof actual.produceNotificationDelivery>[0],
        input: Parameters<typeof actual.produceNotificationDelivery>[1]
      ) => {
        const notifier = mocks.getNotifier('email');
        if (!notifier) throw new Error('notification_delivery_provider_order_unavailable');
        const result = await notifier.send(input.payload);
        return {
          reference: { intentId: input.intentId },
          bindingRef: 'TDB_SHARED_CORE',
          delivery: result.success ? 'delivered' : 'permanent_failure',
        };
      }
    ),
    publishEvent: mocks.publishEvent,
    getLogger: vi.fn(() => ({
      module: () => ({
        warn: mocks.warn,
        error: mocks.error,
        info: vi.fn(),
        debug: vi.fn(),
      }),
    })),
  };
});

async function s256Challenge(verifier: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return btoa(String.fromCharCode(...new Uint8Array(hash)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');
}

function createEnv() {
  return {
    ISSUER_URL: 'https://issuer.example.com',
    OTP_HMAC_SECRET: 'otp-test-secret',
    ALLOWED_ORIGINS: 'https://app.example.com',
    AUTHRIM_CONFIG: {
      get: vi.fn().mockResolvedValue(null),
    },
    SETTINGS: undefined as KVNamespace | undefined,
    RATE_LIMITER: {
      idFromName: vi.fn(() => 'rate-limit-id'),
      get: vi.fn(() => mocks.rateLimiter),
    },
    AUTH_CODE_STORE: {
      idFromName: vi.fn(() => 'auth-code-id'),
      get: vi.fn(() => mocks.authCodeStore),
    },
  };
}

function createMockKV(data: Record<string, string> = {}) {
  return {
    get: vi.fn(async (key: string) => data[key] ?? null),
    put: vi.fn(),
    delete: vi.fn(),
  };
}

function createContext(
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
  url = 'https://app.example.com/api/v1/auth/direct'
) {
  const lowerHeaders = Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value])
  );

  return {
    req: {
      url,
      json: vi.fn(async () => body),
      header: vi.fn((name: string) => lowerHeaders[name.toLowerCase()]),
    },
    env: createEnv(),
    get: vi.fn((key: string) => (key === 'tenantId' ? 'tenant_test' : undefined)),
    executionCtx: {
      waitUntil: vi.fn(),
      passThroughOnException: vi.fn(),
      props: {},
    },
    json: (payload: unknown, status = 200, responseHeaders: Record<string, string> = {}) =>
      new Response(JSON.stringify(payload), {
        status,
        headers: { 'Content-Type': 'application/json', ...responseHeaders },
      }),
  };
}

function createEmailOtpEnabledSettings(
  extraRecords: Record<string, string> = {},
  overrides: Record<string, boolean | string> = {}
) {
  return createMockKV({
    'settings:tenant:tenant_test:authentication-methods': JSON.stringify({
      'authentication-methods.email_otp.login_enabled': true,
      'authentication-methods.email_otp.signup_enabled': true,
      'authentication-methods.email_otp.reauth_enabled': true,
      'authentication-methods.email_otp.account_link_enabled': true,
      ...overrides,
    }),
    ...extraRecords,
  });
}

function enableEmailOtp(
  context: ReturnType<typeof createContext>,
  extraRecords: Record<string, string> = {},
  overrides: Record<string, boolean | string> = {}
) {
  context.env.SETTINGS = createEmailOtpEnabledSettings(extraRecords, overrides) as never;
  return context;
}

/**
 * The resume record of a provisioned send, stored for whatever send asks (read first, used up
 * once the send passed its checks).
 */
function storeSendResumeRecords(usage = 'signup') {
  const other = mocks.challengeStore.getChallengeRpc.getMockImplementation();
  mocks.challengeStore.getChallengeRpc.mockImplementation(async (id: string) =>
    typeof id === 'string' && id.startsWith('direct_email_send_resume:')
      ? {
          id,
          tenantId: 'tenant_test',
          type: 'direct_email_send_resume',
          challenge: id.slice('direct_email_send_resume:'.length),
          consumed: false,
          metadata: { usage },
        }
      : other
        ? ((await other(id)) as unknown)
        : null
  );
  mocks.challengeStore.consumeChallengeRpc.mockImplementation(async (request: { type?: string }) =>
    request?.type === 'direct_email_send_resume' ? { metadata: { usage } } : undefined
  );
}

/** Challenge consumptions apart from looking up a resumed email-code send. */
function consumesOtherThanSendResume() {
  return mocks.challengeStore.consumeChallengeRpc.mock.calls.filter(
    ([request]) => (request as { type?: string })?.type !== 'direct_email_send_resume'
  );
}

function webHeaders() {
  return {
    origin: 'https://app.example.com',
    host: 'app.example.com',
  };
}

function tenantProxyHeaders() {
  return {
    origin: 'https://first.test.authrim.com',
    host: 'test.authrim.com',
    'x-authrim-browser-origin': 'https://login.test.authrim.com',
    'x-authrim-forwarded-host': 'first.test.authrim.com',
    'x-authrim-ui-proxy': 'login-ui',
  };
}

describe('Direct Auth primary passkey and email-code flows', () => {
  beforeAll(async () => {
    await import('../direct-auth');
  }, 20_000);

  beforeEach(() => {
    mocks.checkSignUpScreen.mockReset();
    mocks.checkSignUpScreen.mockResolvedValue({ ok: true });
    vi.clearAllMocks();
    mocks.getTenantSettingsDocument.mockResolvedValue(null);
    mocks.getDefaultTenantId.mockReturnValue('default');
    mocks.resolveTenantFromEmailDomain.mockResolvedValue(null);
    mocks.getClient.mockResolvedValue({
      client_id: 'web-client',
      application_type: 'web',
      allowed_redirect_origins: ['https://app.example.com'],
    });
    mocks.getWebOriginRegistry.mockResolvedValue({
      origins: [{ origin: 'https://app.example.com', handoff_allowed: true }],
    });
    mocks.generateUserIdFromSettings.mockResolvedValue('user_new');
    mocks.publishEvent.mockResolvedValue(undefined);
    mocks.authCodeStore.storeCodeRpc.mockResolvedValue(undefined);
    mocks.challengeStore.storeChallengeRpc.mockResolvedValue(undefined);
    mocks.challengeStore.deleteChallengeRpc.mockResolvedValue(undefined);
    mocks.challengeStore.getChallengeRpc.mockReset();
    mocks.challengeStore.consumeChallengeRpc.mockReset();
    // As the store does, an unknown record cannot be consumed (a send not resumed after provisioning).
    mocks.challengeStore.consumeChallengeRpc.mockImplementation(
      async (request: { type?: string }) => {
        if (request?.type === 'direct_email_send_resume') throw new Error('Challenge not found');
        return undefined;
      }
    );
    mocks.rateLimiter.incrementRpc.mockResolvedValue({ allowed: true });
    mocks.sessionStore.getSessionRpc.mockResolvedValue({
      id: '0_session_existing',
      userId: 'user_existing',
      createdAt: Date.now() - 120_000,
      expiresAt: Date.now() + 60_000,
      data: { amr: ['passkey'] },
    });
    mocks.coreAdapter.execute.mockResolvedValue({ success: true, rowsAffected: 1 });
    mocks.coreAdapter.queryOne.mockResolvedValue({
      state: 'active',
      current_step_id: 'auth:step',
      contract_hash: 'contract_hash',
      expires_at: Math.floor(Date.now() / 1000) + 300,
    });
    mocks.userCore.findById.mockResolvedValue({
      id: 'user_existing',
      is_active: true,
      created_at: Date.now() - 120_000,
    });
    mocks.userCore.createUser.mockResolvedValue(undefined);
    mocks.userCore.updatePIIStatus.mockResolvedValue(undefined);
    mocks.userCore.updateLastLogin.mockResolvedValue(undefined);
    mocks.passkey.findByUserId.mockResolvedValue([]);
    mocks.passkey.findByCredentialId.mockResolvedValue({
      id: 'passkey_1',
      user_id: 'user_existing',
      credential_id: 'credential-id',
      public_key: Buffer.from([1, 2, 3, 4]).toString('base64'),
      counter: 4,
    });
    mocks.passkey.updateCounterAfterAuth.mockResolvedValue(undefined);
    mocks.passkey.mirrorCounterAfterAuth.mockResolvedValue(true);
    mocks.advancePasskeyCounterRpc.mockResolvedValue({ counter: 5, advanced: true });
    mocks.reserveGrantBound.mockReset();
    mocks.reserveGrantBound.mockImplementation(async (_env, input: { provenAtMs: number }) => ({
      outcome: 'bound',
      boundAtMs: input.provenAtMs,
      source: 'reserved',
    }));
    mocks.passkey.create.mockResolvedValue(undefined);
    mocks.emailNotifier.send.mockResolvedValue({ success: true, messageId: 'message_1' });
    mocks.getNotifier.mockReturnValue(mocks.emailNotifier);
    mocks.userPII.findByTenantAndEmail.mockResolvedValue(null);
    mocks.userPII.findById.mockResolvedValue({
      id: 'user_existing',
      email: 'user@example.com',
      name: 'Example User',
    });
    mocks.userPII.createPII.mockResolvedValue(undefined);
    mocks.generateAuthenticationOptions.mockResolvedValue({
      challenge: 'passkey-login-challenge',
      timeout: 60_000,
      rpId: 'app.example.com',
      allowCredentials: [],
      userVerification: 'required',
      extensions: undefined,
    });
    mocks.verifyAuthenticationResponse.mockResolvedValue({
      verified: true,
      authenticationInfo: { newCounter: 5 },
    });
    mocks.generateRegistrationOptions.mockResolvedValue({
      rp: { id: 'app.example.com', name: 'Authrim' },
      user: { id: 'user_new', name: 'new@example.com', displayName: 'New User' },
      challenge: 'passkey-signup-challenge',
      pubKeyCredParams: [{ alg: -7, type: 'public-key' }],
      timeout: 60_000,
      excludeCredentials: [],
      authenticatorSelection: {
        residentKey: 'required',
        userVerification: 'required',
      },
      attestation: 'none',
      extensions: undefined,
    });
    mocks.verifyRegistrationResponse.mockResolvedValue({
      verified: true,
      registrationInfo: {
        credentialID: new Uint8Array([9, 8, 7]),
        credentialPublicKey: new Uint8Array([6, 5, 4, 3]),
        counter: 0,
        aaguid: '08987058-cadc-4b81-b6e1-30de50dcbe96',
      },
    });
    mocks.generateEmailCode.mockReturnValue('123456');
    mocks.hashEmailCode.mockResolvedValue('hashed-email-code');
    mocks.verifyEmailCodeHash.mockResolvedValue(true);
    mocks.hashEmail.mockResolvedValue('hashed-email');
    mocks.validateRegistrationFieldSubmissionFromEnv.mockResolvedValue({
      ok: true,
      values: {},
    });
    mocks.persistRegistrationFieldValuesFromEnv.mockResolvedValue(undefined);
    mocks.verifyEmailVerificationProtocol.mockResolvedValue({
      verified: false,
      reason: 'verification_failed',
    });
    mocks.resolveAccountDataContextByIdentifierFromHono.mockResolvedValue({});
    mocks.resolveAccountDataContextFromHono.mockResolvedValue({});
    mocks.resolveOtpAccountCoreDataContextByIdentifierFromHono.mockResolvedValue({
      tenantId: 'tenant_test',
      accountId: 'account:user_existing',
      legacyUserId: 'user_existing',
      storageProfileId: 'builtin:storage:tenant-d1',
      coreDb: { adapter: 'tenant-core' },
      coreBindingRef: 'TDB_USERS',
      coreResidencyPartition: 'default',
      accountRouteGeneration: 1,
      membership: {},
      user: {
        id: 'user_existing',
        email: 'user@example.com',
        name: 'Example User',
        active: 1,
        email_verified: 0,
        account_type: 'end_user',
        created_at: new Date(Date.now() - 120_000).toISOString(),
      },
    });
    mocks.markOtpLoginEmailVerified.mockResolvedValue(true);
    mocks.provisionTenantD1EmailAccount.mockResolvedValue({
      status: 'ready',
      accountId: 'account:user_new',
      userId: 'user_new',
    });
    mocks.findActiveInvitationByToken.mockReset();
    mocks.findActiveInvitationByToken.mockResolvedValue(null);
    mocks.readLiteMode.mockReset();
    mocks.readLiteMode.mockResolvedValue('off');
    mocks.verifyHumanVerificationForAction.mockImplementation(
      async (
        c: { env: { SETTINGS?: { get: (key: string) => Promise<string | null> } } },
        action: string,
        responseToken: unknown,
        alsoRequiredFor: string[] = []
      ) => {
        const raw = await c.env.SETTINGS?.get('settings:tenant:tenant_test:authentication-methods');
        const settings = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        const enabled =
          settings['authentication-methods.human_verification.provider'] &&
          [action, ...alsoRequiredFor].some(
            (required) =>
              settings[`authentication-methods.human_verification.${required}_enabled`] === true
          );
        if (!enabled || responseToken) return null;
        return new Response(JSON.stringify({ error: 'human_verification_required' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    );
  });

  it('rejects passkey login start when Turnstile is required and token is missing', async () => {
    const { directPasskeyLoginStartHandler } = await import('../direct-auth');
    const context = createContext(
      {
        client_id: 'web-client',
        code_challenge: 'challenge',
        code_challenge_method: 'S256',
        channel: 'browser',
      },
      webHeaders(),
      'https://app.example.com/api/v1/auth/direct/passkey/login/start'
    );
    context.env.SETTINGS = createMockKV({
      'settings:tenant:tenant_test:authentication-methods': JSON.stringify({
        'authentication-methods.human_verification.provider':
          'human-verification-cloudflare-turnstile',
        'authentication-methods.human_verification.login_enabled': true,
      }),
      'plugins:enabled:human-verification-cloudflare-turnstile:tenant:tenant_test': 'true',
      'plugins:config:human-verification-cloudflare-turnstile:tenant:tenant_test': JSON.stringify({
        siteKey: '0x4AAAAAA_site_key',
        secretKey: '0x4AAAAAA_secret_key',
        failurePolicy: 'fail_closed',
      }),
    }) as never;

    const response = await directPasskeyLoginStartHandler(context as never);
    const body = (await response.json()) as { error?: string };

    expect(response.status).toBe(400);
    expect(body.error).toBeDefined();
    expect(mocks.generateAuthenticationOptions).not.toHaveBeenCalled();
  });

  it('does not let the client downgrade login Turnstile to the reauth policy', async () => {
    const { directPasskeyLoginStartHandler } = await import('../direct-auth');
    const context = createContext(
      {
        client_id: 'web-client',
        code_challenge: 'challenge',
        code_challenge_method: 'S256',
        channel: 'browser',
        human_verification_action: 'reauth',
      },
      webHeaders(),
      'https://app.example.com/api/v1/auth/direct/passkey/login/start'
    );
    context.env.SETTINGS = createMockKV({
      'settings:tenant:tenant_test:authentication-methods': JSON.stringify({
        'authentication-methods.human_verification.provider':
          'human-verification-cloudflare-turnstile',
        'authentication-methods.human_verification.login_enabled': true,
        'authentication-methods.human_verification.reauth_enabled': false,
      }),
      'plugins:enabled:human-verification-cloudflare-turnstile:tenant:tenant_test': 'true',
      'plugins:config:human-verification-cloudflare-turnstile:tenant:tenant_test': JSON.stringify({
        siteKey: '0x4AAAAAA_site_key',
        secretKey: '0x4AAAAAA_secret_key',
        failurePolicy: 'fail_closed',
      }),
    }) as never;

    const response = await directPasskeyLoginStartHandler(context as never);

    expect(response.status).toBe(400);
    expect(mocks.generateAuthenticationOptions).not.toHaveBeenCalled();
  });

  it('uses the authorization challenge type for reauth Turnstile start checks', async () => {
    mocks.challengeStore.getChallengeRpc.mockResolvedValue({
      id: 'reauth_challenge',
      tenantId: 'tenant_test',
      type: 'reauth',
      userId: 'user_existing',
      challenge: 'reauth_challenge',
    });
    const { directPasskeyLoginStartHandler } = await import('../direct-auth');
    const context = createContext(
      {
        client_id: 'web-client',
        code_challenge: 'challenge',
        code_challenge_method: 'S256',
        channel: 'browser',
        authorization_challenge_id: 'reauth_challenge',
      },
      webHeaders(),
      'https://app.example.com/api/v1/auth/direct/passkey/login/start'
    );
    context.env.SETTINGS = createMockKV({
      'settings:tenant:tenant_test:authentication-methods': JSON.stringify({
        'authentication-methods.human_verification.provider':
          'human-verification-cloudflare-turnstile',
        'authentication-methods.human_verification.login_enabled': false,
        'authentication-methods.human_verification.reauth_enabled': true,
      }),
      'plugins:enabled:human-verification-cloudflare-turnstile:tenant:tenant_test': 'true',
      'plugins:config:human-verification-cloudflare-turnstile:tenant:tenant_test': JSON.stringify({
        siteKey: '0x4AAAAAA_site_key',
        secretKey: '0x4AAAAAA_secret_key',
        failurePolicy: 'fail_closed',
      }),
    }) as never;

    const response = await directPasskeyLoginStartHandler(context as never);

    expect(response.status).toBe(400);
    expect(mocks.generateAuthenticationOptions).not.toHaveBeenCalled();
  });

  it('binds a passkey re-authentication to the user it was asked of', async () => {
    mocks.challengeStore.getChallengeRpc.mockResolvedValue({
      id: 'reauth_challenge',
      tenantId: 'tenant_test',
      type: 'reauth',
      userId: 'anonymous',
      metadata: { sessionUserId: 'user_existing' },
      challenge: 'reauth_challenge',
    });
    const { directPasskeyLoginStartHandler } = await import('../direct-auth');

    const response = await directPasskeyLoginStartHandler(
      createContext(
        {
          client_id: 'web-client',
          code_challenge: 'challenge',
          code_challenge_method: 'S256',
          channel: 'browser',
          authorization_challenge_id: 'reauth_challenge',
        },
        webHeaders(),
        'https://app.example.com/api/v1/auth/direct/passkey/login/start'
      ) as never
    );

    expect(response.status).toBe(200);
    expect(mocks.challengeStore.storeChallengeRpc).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'direct_passkey_login',
        metadata: expect.objectContaining({
          usage: 'reauth',
          reauth_user_id: 'user_existing',
        }) as unknown,
      })
    );
  });

  it('refuses a re-authentication challenge that names no user', async () => {
    mocks.challengeStore.getChallengeRpc.mockResolvedValue({
      id: 'reauth_challenge',
      tenantId: 'tenant_test',
      type: 'reauth',
      userId: 'anonymous',
      challenge: 'reauth_challenge',
    });
    const { directPasskeyLoginStartHandler } = await import('../direct-auth');

    const response = await directPasskeyLoginStartHandler(
      createContext(
        {
          client_id: 'web-client',
          code_challenge: 'challenge',
          code_challenge_method: 'S256',
          channel: 'browser',
          authorization_challenge_id: 'reauth_challenge',
        },
        webHeaders(),
        'https://app.example.com/api/v1/auth/direct/passkey/login/start'
      ) as never
    );

    expect(response.status).toBe(400);
    expect(mocks.challengeStore.storeChallengeRpc).not.toHaveBeenCalled();
  });

  it('rejects passkey login start when the login usage is disabled', async () => {
    const { directPasskeyLoginStartHandler } = await import('../direct-auth');
    const context = createContext(
      {
        client_id: 'web-client',
        code_challenge: 'challenge',
        code_challenge_method: 'S256',
        channel: 'browser',
      },
      webHeaders()
    );
    context.env.SETTINGS = createMockKV({
      'settings:tenant:tenant_test:authentication-methods': JSON.stringify({
        'authentication-methods.passkey.login_enabled': false,
        'authentication-methods.passkey.signup_enabled': true,
        'authentication-methods.passkey.reauth_enabled': true,
      }),
    }) as never;

    const response = await directPasskeyLoginStartHandler(context as never);

    expect(response.status).toBe(403);
    expect(mocks.generateAuthenticationOptions).not.toHaveBeenCalled();
    expect(mocks.challengeStore.storeChallengeRpc).not.toHaveBeenCalled();
  });

  describe.each([
    ['allowed for re-authentication only', false, true, 200],
    ['allowed for sign-in only', true, false, 403],
  ])(
    'passkey login start for the challenge of a SAML request, %s',
    (_name, login, reauth, status) => {
      it(`answers ${status}`, async () => {
        mocks.challengeStore.getChallengeRpc.mockResolvedValue({
          tenantId: 'tenant_test',
          type: 'reauth',
          userId: 'user_existing',
          metadata: {
            protocol: 'saml',
            saml_request_id: '_request-1',
            saml_sp_entity_id: 'https://sp.example.test/entity',
            tenant_id: 'tenant_test',
            sessionUserId: 'user_existing',
            reauth_issued_at: 1_000,
          },
        });
        const { directPasskeyLoginStartHandler } = await import('../direct-auth');
        const context = createContext(
          {
            client_id: 'web-client',
            code_challenge: 'pkce-challenge',
            code_challenge_method: 'S256',
            channel: 'browser',
            authorization_challenge_id: 'saml_challenge_1',
          },
          webHeaders()
        );
        context.env.SETTINGS = createMockKV({
          'settings:tenant:tenant_test:authentication-methods': JSON.stringify({
            'authentication-methods.passkey.login_enabled': login,
            'authentication-methods.passkey.reauth_enabled': reauth,
          }),
        }) as never;

        const response = await directPasskeyLoginStartHandler(context as never);

        expect(response.status).toBe(status);
        if (status === 200) {
          expect(mocks.challengeStore.storeChallengeRpc).toHaveBeenCalledWith(
            expect.objectContaining({
              type: 'direct_passkey_login',
              metadata: expect.objectContaining({
                usage: 'reauth',
                reauth_user_id: 'user_existing',
                authorization_challenge_id: 'saml_challenge_1',
              }) as unknown,
            })
          );
        } else {
          expect(mocks.challengeStore.storeChallengeRpc).not.toHaveBeenCalled();
        }
      });
    }
  );

  it('ignores email during passkey login start and uses discoverable credentials', async () => {
    mocks.userPII.findByTenantAndEmail.mockResolvedValue({
      id: 'user_existing',
      email: 'user@example.com',
      name: 'Example User',
    });
    mocks.passkey.findByUserId.mockResolvedValue([
      {
        credential_id: 'credential-id',
        transports: ['internal'],
      },
    ]);
    const { directPasskeyLoginStartHandler } = await import('../direct-auth');

    const response = await directPasskeyLoginStartHandler(
      createContext(
        {
          client_id: 'web-client',
          code_challenge: 'pkce-challenge',
          code_challenge_method: 'S256',
          channel: 'browser',
          scope: 'openid profile',
          email: 'user@example.com',
        },
        webHeaders()
      ) as never
    );
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      challenge_id: expect.any(String) as unknown,
      options: expect.objectContaining({
        challenge: 'passkey-login-challenge',
        rpId: 'app.example.com',
      }) as unknown,
    });
    expect(mocks.generateAuthenticationOptions).toHaveBeenCalledWith(
      expect.objectContaining({
        rpID: 'app.example.com',
        userVerification: 'required',
        allowCredentials: [],
      })
    );
    expect(mocks.userPII.findByTenantAndEmail).not.toHaveBeenCalled();
    expect(mocks.passkey.findByUserId).not.toHaveBeenCalled();
    expect(mocks.challengeStore.storeChallengeRpc).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'direct_passkey_login',
        userId: 'unknown',
        metadata: expect.objectContaining({
          client_id: 'web-client',
          channel: 'browser',
          code_challenge: 'pkce-challenge',
          origin: 'https://app.example.com',
          rpID: 'app.example.com',
          usage: 'login',
        }) as unknown,
      })
    );
  }, 10_000);

  it.each([
    ['login', 'authentication-methods.passkey.login_enabled'],
    ['reauth', 'authentication-methods.passkey.reauth_enabled'],
  ])(
    'refuses to finish a passkey %s turned off since its challenge was issued',
    async (usage, setting) => {
      const codeVerifier = 'passkey-login-code-verifier';
      mocks.challengeStore.consumeChallengeRpc.mockResolvedValue({
        challenge: 'passkey-login-challenge',
        metadata: {
          code_challenge: await s256Challenge(codeVerifier),
          client_id: 'web-client',
          channel: 'browser',
          origin: 'https://app.example.com',
          rpID: 'app.example.com',
          usage,
        },
      });
      const { directPasskeyLoginFinishHandler } = await import('../direct-auth');
      const context = createContext({
        challenge_id: 'challenge_1',
        credential: {
          id: 'credential-id',
          rawId: 'credential-id',
          response: {},
          type: 'public-key',
        },
        code_verifier: codeVerifier,
        channel: 'browser',
      });
      context.env.SETTINGS = createMockKV({
        'settings:tenant:tenant_test:authentication-methods': JSON.stringify({ [setting]: false }),
      }) as never;

      const response = await directPasskeyLoginFinishHandler(context as never);

      expect(response.status).toBe(403);
      expect(mocks.authCodeStore.storeCodeRpc).not.toHaveBeenCalled();
    }
  );

  it.each([
    [
      'sign-up turned off since its challenge was issued',
      { 'authentication-methods.passkey.signup_enabled': false },
      403,
    ],
    ['settings that cannot be understood', '{not json', 503],
    ['settings stored as an empty string', '', 503],
    [
      'sign-up on while login is off',
      {
        'authentication-methods.passkey.login_enabled': false,
        'authentication-methods.passkey.signup_enabled': true,
      },
      200,
    ],
  ])('finishes a passkey sign-up with %s', async (_label, settings, status) => {
    const codeVerifier = 'passkey-signup-code-verifier';
    mocks.challengeStore.getChallengeRpc.mockResolvedValue({ userId: 'user_new' });
    mocks.challengeStore.consumeChallengeRpc.mockResolvedValue({
      challenge: 'passkey-signup-challenge',
      email: 'new@example.com',
      metadata: {
        code_challenge: await s256Challenge(codeVerifier),
        client_id: 'web-client',
        channel: 'browser',
        scope: 'openid email',
        origin: 'https://app.example.com',
        rpID: 'app.example.com',
      },
    });
    mocks.userCore.findById.mockResolvedValue({
      id: 'user_new',
      is_active: true,
      created_at: Date.now(),
    });
    mocks.publishTenantD1PasskeyRoute.mockResolvedValue(201);
    const { directPasskeySignupFinishHandler } = await import('../direct-auth');
    const context = createContext({
      challenge_id: 'signup_challenge',
      credential: {
        id: 'new-credential',
        rawId: 'new-credential',
        response: { transports: ['internal'] },
        type: 'public-key',
      },
      code_verifier: codeVerifier,
      channel: 'browser',
    });
    context.env.SETTINGS = createMockKV({
      'settings:tenant:tenant_test:authentication-methods':
        typeof settings === 'string' ? settings : JSON.stringify(settings),
    }) as never;

    const response = await directPasskeySignupFinishHandler(context as never);

    expect(response.status).toBe(status);
    if (status !== 200) {
      // Refused before the challenge is touched: the sign-up the start began can still finish.
      expect(mocks.challengeStore.consumeChallengeRpc).not.toHaveBeenCalled();
      expect(mocks.verifyRegistrationResponse).not.toHaveBeenCalled();
      expect(mocks.passkey.create).not.toHaveBeenCalled();
      expect(mocks.authCodeStore.storeCodeRpc).not.toHaveBeenCalled();
    } else {
      expect(mocks.challengeStore.consumeChallengeRpc).toHaveBeenCalledTimes(1);
      expect(mocks.passkey.create).toHaveBeenCalled();
    }
  });

  it('lets a passkey sign-up finish on retry after the settings could not be read for a moment', async () => {
    const codeVerifier = 'passkey-signup-code-verifier';
    mocks.challengeStore.getChallengeRpc.mockResolvedValue({ userId: 'user_new' });
    mocks.challengeStore.consumeChallengeRpc.mockResolvedValueOnce({
      challenge: 'passkey-signup-challenge',
      email: 'new@example.com',
      metadata: {
        code_challenge: await s256Challenge(codeVerifier),
        client_id: 'web-client',
        channel: 'browser',
        scope: 'openid email',
        origin: 'https://app.example.com',
        rpID: 'app.example.com',
      },
    });
    mocks.userCore.findById.mockResolvedValue({
      id: 'user_new',
      is_active: true,
      created_at: Date.now(),
    });
    mocks.publishTenantD1PasskeyRoute.mockResolvedValue(201);
    const { directPasskeySignupFinishHandler } = await import('../direct-auth');
    const body = {
      challenge_id: 'signup_challenge',
      credential: {
        id: 'new-credential',
        rawId: 'new-credential',
        response: { transports: ['internal'] },
        type: 'public-key',
      },
      code_verifier: codeVerifier,
      channel: 'browser',
    };

    const failing = createContext(body);
    failing.env.SETTINGS = {
      get: vi.fn(async (key: string) => {
        if (key.endsWith(':authentication-methods')) throw new Error('KV unavailable');
        return null;
      }),
    } as never;
    const first = await directPasskeySignupFinishHandler(failing as never);
    expect(first.status).toBe(503);
    expect(mocks.challengeStore.consumeChallengeRpc).not.toHaveBeenCalled();

    const recovered = createContext(body);
    recovered.env.SETTINGS = createMockKV({}) as never;
    const second = await directPasskeySignupFinishHandler(recovered as never);

    expect(second.status).toBe(200);
    expect(mocks.challengeStore.consumeChallengeRpc).toHaveBeenCalledTimes(1);
    expect(mocks.passkey.create).toHaveBeenCalledTimes(1);
  });

  it('refuses a passkey login finish when the settings cannot be understood (passkeys are on by default)', async () => {
    const codeVerifier = 'passkey-login-code-verifier';
    mocks.challengeStore.consumeChallengeRpc.mockResolvedValue({
      challenge: 'passkey-login-challenge',
      metadata: {
        code_challenge: await s256Challenge(codeVerifier),
        client_id: 'web-client',
        channel: 'browser',
        origin: 'https://app.example.com',
        rpID: 'app.example.com',
        usage: 'login',
      },
    });
    const { directPasskeyLoginFinishHandler } = await import('../direct-auth');
    const context = createContext({
      challenge_id: 'challenge_1',
      credential: { id: 'credential-id', rawId: 'credential-id', response: {}, type: 'public-key' },
      code_verifier: codeVerifier,
      channel: 'browser',
    });
    context.env.SETTINGS = createMockKV({
      'settings:tenant:tenant_test:authentication-methods': '[]',
    }) as never;

    const response = await directPasskeyLoginFinishHandler(context as never);

    expect(response.status).toBe(503);
    expect(mocks.authCodeStore.storeCodeRpc).not.toHaveBeenCalled();
  });

  it("refuses a passkey re-authentication finished with another user's passkey", async () => {
    const codeVerifier = 'passkey-login-code-verifier';
    mocks.challengeStore.consumeChallengeRpc.mockResolvedValue({
      challenge: 'passkey-login-challenge',
      metadata: {
        code_challenge: await s256Challenge(codeVerifier),
        client_id: 'web-client',
        channel: 'browser',
        origin: 'https://app.example.com',
        rpID: 'app.example.com',
        usage: 'reauth',
        reauth_user_id: 'user_someone_else',
      },
    });
    const { directPasskeyLoginFinishHandler } = await import('../direct-auth');

    const response = await directPasskeyLoginFinishHandler(
      createContext({
        challenge_id: 'challenge_1',
        credential: {
          id: 'credential-id',
          rawId: 'credential-id',
          response: {},
          type: 'public-key',
        },
        code_verifier: codeVerifier,
        channel: 'browser',
      }) as never
    );

    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(mocks.authCodeStore.storeCodeRpc).not.toHaveBeenCalled();
  });

  it('finishes passkey login and stores a direct-auth authorization code artifact', async () => {
    const codeVerifier = 'passkey-login-code-verifier';
    const codeChallenge = await s256Challenge(codeVerifier);
    mocks.challengeStore.consumeChallengeRpc.mockResolvedValue({
      challenge: 'passkey-login-challenge',
      metadata: {
        code_challenge: codeChallenge,
        client_id: 'web-client',
        channel: 'browser',
        scope: 'openid profile',
        transaction_id: 'transaction_1',
        origin: 'https://app.example.com',
        rpID: 'app.example.com',
      },
    });
    const { directPasskeyLoginFinishHandler } = await import('../direct-auth');

    const response = await directPasskeyLoginFinishHandler(
      createContext({
        challenge_id: 'challenge_1',
        credential: {
          id: 'credential-id',
          rawId: 'credential-id',
          response: {},
          type: 'public-key',
        },
        code_verifier: codeVerifier,
        channel: 'browser',
      }) as never
    );
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      direct_auth_artifact: expect.any(String) as unknown,
      expires_in: 60,
    });
    expect(mocks.advancePasskeyCounterRpc).toHaveBeenCalledWith(
      'tenant_test',
      'user_existing',
      'account:user_existing',
      'passkey_1',
      4,
      5,
      expect.any(Number)
    );
    expect(mocks.passkey.mirrorCounterAfterAuth).toHaveBeenCalledWith('passkey_1', 5);
    expect(mocks.userCore.updateLastLogin).toHaveBeenCalledWith('user_existing');
    expect(mocks.authCodeStore.storeCodeRpc).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant_test',
        clientId: 'web-client',
        userId: 'user_existing',
        scope: 'openid profile',
        codeChallenge,
      })
    );
    expect(mocks.challengeStore.storeChallengeRpc).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'direct_auth_code',
        userId: 'user_existing',
        metadata: expect.objectContaining({
          method: 'passkey',
          passkey_id: 'passkey_1',
          transaction_id: 'transaction_1',
          // When the assertion was verified, for the session redeemed from it.
          proven_at: expect.any(Number) as unknown,
        }) as unknown,
      })
    );
  });

  describe('the authorization challenge a passkey login answers', () => {
    const samlChallenge = {
      tenantId: 'tenant_test',
      type: 'reauth',
      userId: 'user_existing',
      metadata: {
        protocol: 'saml',
        saml_request_id: '_request-1',
        saml_sp_entity_id: 'https://sp.example.test/entity',
        tenant_id: 'tenant_test',
        sessionUserId: 'user_existing',
        reauth_issued_at: 1_000,
      },
    };
    const oidcChallenge = {
      tenantId: 'tenant_test',
      type: 'login',
      userId: 'anonymous',
      metadata: { client_id: 'web-client' },
    };

    async function finishWith(
      challenge: unknown,
      configureEnv?: (env: ReturnType<typeof createEnv>) => void
    ) {
      const codeVerifier = 'passkey-login-code-verifier';
      mocks.challengeStore.consumeChallengeRpc.mockResolvedValue({
        challenge: 'passkey-login-challenge',
        metadata: {
          code_challenge: await s256Challenge(codeVerifier),
          client_id: 'web-client',
          channel: 'browser',
          scope: 'openid profile',
          transaction_id: 'transaction_1',
          origin: 'https://app.example.com',
          rpID: 'app.example.com',
          authorization_challenge_id: 'challenge_under_test',
        },
      });
      mocks.challengeStore.getChallengeRpc.mockResolvedValue(challenge);
      const { directPasskeyLoginFinishHandler } = await import('../direct-auth');
      const context = createContext({
        challenge_id: 'challenge_1',
        credential: {
          id: 'credential-id',
          rawId: 'credential-id',
          response: {},
          type: 'public-key',
        },
        code_verifier: codeVerifier,
        channel: 'browser',
      });
      configureEnv?.(context.env);
      const response = await directPasskeyLoginFinishHandler(context as never);
      return response;
    }

    const artifactMetadata = () =>
      (
        mocks.challengeStore.storeChallengeRpc.mock.calls.find(
          (call) => (call[0] as { type?: string }).type === 'direct_auth_code'
        )?.[0] as { metadata: Record<string, unknown> } | undefined
      )?.metadata;

    it.each([
      ['the challenge of a SAML request', samlChallenge],
      ['a challenge that is gone', null],
    ])(
      'makes no code for /token for %s, and marks the artifact for the session alone',
      async (_n, challenge) => {
        const response = await finishWith(challenge);

        expect(response.status).toBe(200);
        expect(((await response.json()) as Record<string, unknown>).direct_auth_artifact).toEqual(
          expect.any(String)
        );
        expect(mocks.authCodeStore.storeCodeRpc).not.toHaveBeenCalled();
        expect(artifactMetadata()).toMatchObject({ browser_session_only: true });
      }
    );

    it('still makes the code for the challenge of an OIDC authorization request', async () => {
      const response = await finishWith(oidcChallenge);

      expect(response.status).toBe(200);
      expect(mocks.authCodeStore.storeCodeRpc).toHaveBeenCalled();
      expect(artifactMetadata()).not.toHaveProperty('browser_session_only');
    });

    it('does not access the Cloudflare code store for a SAML browser-only artifact', async () => {
      const response = await finishWith(samlChallenge, (env) => {
        Object.assign(env, { AUTH_RUNTIME_PORTS: {} });
        Object.defineProperty(env, 'AUTH_CODE_STORE', {
          get: () => {
            throw new Error('Cloudflare code store was accessed');
          },
        });
      });

      expect(response.status).toBe(200);
      expect(mocks.authCodeStore.storeCodeRpc).not.toHaveBeenCalled();
      expect(artifactMetadata()).toMatchObject({ browser_session_only: true });
    });

    it('uses the typed runtime code port for an OIDC authorization challenge', async () => {
      const store = vi.fn().mockResolvedValue({ success: true, expiresAt: Date.now() + 60_000 });
      const response = await finishWith(oidcChallenge, (env) => {
        Object.assign(env, { AUTH_RUNTIME_PORTS: { authorizationCodes: { store } } });
        Object.defineProperty(env, 'AUTH_CODE_STORE', {
          get: () => {
            throw new Error('Cloudflare code store was accessed');
          },
        });
      });

      expect(response.status).toBe(200);
      expect(store).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: 'tenant_test', clientId: 'web-client' })
      );
      expect(mocks.authCodeStore.storeCodeRpc).not.toHaveBeenCalled();
    });

    it('issues nothing when the challenge cannot be read', async () => {
      mocks.challengeStore.getChallengeRpc.mockRejectedValue(new Error('store unavailable'));
      const codeVerifier = 'passkey-login-code-verifier';
      mocks.challengeStore.consumeChallengeRpc.mockResolvedValue({
        challenge: 'passkey-login-challenge',
        metadata: {
          code_challenge: await s256Challenge(codeVerifier),
          client_id: 'web-client',
          channel: 'browser',
          authorization_challenge_id: 'challenge_under_test',
          origin: 'https://app.example.com',
          rpID: 'app.example.com',
        },
      });
      const { directPasskeyLoginFinishHandler } = await import('../direct-auth');
      const response = await directPasskeyLoginFinishHandler(
        createContext({
          challenge_id: 'challenge_1',
          credential: {
            id: 'credential-id',
            rawId: 'credential-id',
            response: {},
            type: 'public-key',
          },
          code_verifier: codeVerifier,
          channel: 'browser',
        }) as never
      );

      expect(response.status).toBeGreaterThanOrEqual(500);
      expect(mocks.authCodeStore.storeCodeRpc).not.toHaveBeenCalled();
    });
  });

  it('gives the code, its challenge and the response the configured code lifetime', async () => {
    const codeVerifier = 'passkey-login-code-verifier';
    const codeChallenge = await s256Challenge(codeVerifier);
    mocks.challengeStore.consumeChallengeRpc.mockResolvedValue({
      challenge: 'passkey-login-challenge',
      metadata: {
        code_challenge: codeChallenge,
        client_id: 'web-client',
        channel: 'browser',
        scope: 'openid profile',
        transaction_id: 'transaction_1',
        origin: 'https://app.example.com',
        rpID: 'app.example.com',
      },
    });
    const { directPasskeyLoginFinishHandler } = await import('../direct-auth');
    const context = createContext({
      challenge_id: 'challenge_1',
      credential: { id: 'credential-id', rawId: 'credential-id', response: {}, type: 'public-key' },
      code_verifier: codeVerifier,
      channel: 'browser',
    });
    context.env.SETTINGS = createMockKV({
      'settings:tenant:tenant_test:oauth': JSON.stringify({ 'oauth.auth_code_ttl': 120 }),
    }) as never;

    const response = await directPasskeyLoginFinishHandler(context as never);
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body.expires_in).toBe(120);
    expect(mocks.authCodeStore.storeCodeRpc).toHaveBeenCalledWith(
      expect.objectContaining({ ttlSeconds: 120 })
    );
    expect(mocks.challengeStore.storeChallengeRpc).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'direct_auth_code', ttl: 120 })
    );
  });

  it.each([
    [
      'off',
      {},
      { acr: 'urn:mace:incommon:iap:bronze' },
      ['aal', 'amr', 'assuranceAcr', 'assuranceAmr'],
    ],
    [
      'on, with the acr in ID tokens',
      { 'assurance.enabled': true },
      {
        acr: 'urn:authrim:aal:2',
        aal: 'AAL2',
        amr: ['passkey'],
        assuranceAcr: 'urn:authrim:aal:2',
      },
      [],
    ],
    [
      'on, without it',
      { 'assurance.enabled': true, 'assurance.include_in_id_token': false },
      {
        acr: 'urn:mace:incommon:iap:bronze',
        aal: 'AAL2',
        amr: ['passkey'],
        assuranceAcr: 'urn:authrim:aal:2',
      },
      [],
    ],
  ])(
    'records how a passkey login authenticated on its code with assurance %s',
    async (_label, assurance, recorded, absent) => {
      const codeVerifier = 'passkey-login-code-verifier';
      mocks.challengeStore.consumeChallengeRpc.mockResolvedValue({
        challenge: 'passkey-login-challenge',
        metadata: {
          code_challenge: await s256Challenge(codeVerifier),
          client_id: 'web-client',
          channel: 'browser',
          scope: 'openid profile',
          transaction_id: 'transaction_1',
          origin: 'https://app.example.com',
          rpID: 'app.example.com',
        },
      });
      const { directPasskeyLoginFinishHandler } = await import('../direct-auth');
      const context = createContext({
        challenge_id: 'challenge_1',
        credential: {
          id: 'credential-id',
          rawId: 'credential-id',
          response: {},
          type: 'public-key',
        },
        code_verifier: codeVerifier,
        channel: 'browser',
      });
      context.env.SETTINGS = createMockKV({
        'settings:tenant:tenant_test:assurance': JSON.stringify(assurance),
      }) as never;

      expect((await directPasskeyLoginFinishHandler(context as never)).status).toBe(200);

      const stored = mocks.authCodeStore.storeCodeRpc.mock.calls.at(-1)?.[0] as Record<
        string,
        unknown
      >;
      expect(stored).toMatchObject(recorded);
      for (const field of absent) expect(stored).not.toHaveProperty(field);
    }
  );

  it('demands the user-verified flag of a passkey login assertion', async () => {
    const codeVerifier = 'passkey-login-code-verifier';
    mocks.challengeStore.consumeChallengeRpc.mockResolvedValue({
      challenge: 'passkey-login-challenge',
      metadata: {
        code_challenge: await s256Challenge(codeVerifier),
        client_id: 'web-client',
        channel: 'browser',
        origin: 'https://app.example.com',
        rpID: 'app.example.com',
      },
    });
    const { directPasskeyLoginFinishHandler } = await import('../direct-auth');
    const context = createContext({
      challenge_id: 'challenge_1',
      credential: { id: 'credential-id', rawId: 'credential-id', response: {}, type: 'public-key' },
      code_verifier: codeVerifier,
      channel: 'browser',
    });

    expect((await directPasskeyLoginFinishHandler(context as never)).status).toBe(200);

    expect(mocks.verifyAuthenticationResponse).toHaveBeenCalledWith(
      expect.objectContaining({ requireUserVerification: true })
    );
  });

  it('asks for user verification when a passkey login starts, whatever the request says', async () => {
    const { directPasskeyLoginStartHandler } = await import('../direct-auth');

    const response = await directPasskeyLoginStartHandler(
      createContext(
        {
          client_id: 'web-client',
          code_challenge: 'challenge',
          code_challenge_method: 'S256',
          channel: 'browser',
          user_verification: 'discouraged',
        },
        webHeaders(),
        'https://app.example.com/api/v1/auth/direct/passkey/login/start'
      ) as never
    );

    expect(response.status).toBe(200);
    expect(mocks.generateAuthenticationOptions).toHaveBeenCalledWith(
      expect.objectContaining({ userVerification: 'required' })
    );
  });

  it('spends no passkey login challenge while the assurance settings cannot be read', async () => {
    const { directPasskeyLoginFinishHandler } = await import('../direct-auth');
    const context = createContext({
      challenge_id: 'challenge_1',
      credential: { id: 'credential-id', rawId: 'credential-id', response: {}, type: 'public-key' },
      code_verifier: 'passkey-login-code-verifier',
      channel: 'browser',
    });
    context.env.SETTINGS = {
      get: vi.fn(async (key: string) => {
        if (key === 'settings:tenant:tenant_test:assurance') throw new Error('KV unavailable');
        return null;
      }),
    } as never;

    const response = await directPasskeyLoginFinishHandler(context as never);

    expect(response.status).toBe(503);
    expect(mocks.challengeStore.consumeChallengeRpc).not.toHaveBeenCalled();
    expect(mocks.authCodeStore.storeCodeRpc).not.toHaveBeenCalled();
  });

  it('keeps login successful when the asynchronous Passkey D1 mirror is write-fenced', async () => {
    const codeVerifier = 'passkey-login-code-verifier';
    const codeChallenge = await s256Challenge(codeVerifier);
    mocks.challengeStore.consumeChallengeRpc.mockResolvedValue({
      challenge: 'passkey-login-challenge',
      metadata: {
        code_challenge: codeChallenge,
        client_id: 'web-client',
        channel: 'browser',
        scope: 'openid profile',
        transaction_id: 'transaction_1',
        origin: 'https://app.example.com',
        rpID: 'app.example.com',
      },
    });
    mocks.passkey.mirrorCounterAfterAuth.mockRejectedValue(
      new Error('D1_ERROR: tenant_placement_migration_write_fenced private-row')
    );
    const { directPasskeyLoginFinishHandler } = await import('../direct-auth');

    const response = await directPasskeyLoginFinishHandler(
      createContext({
        challenge_id: 'challenge_1',
        credential: {
          id: 'credential-id',
          rawId: 'credential-id',
          response: {},
          type: 'public-key',
        },
        code_verifier: codeVerifier,
        channel: 'browser',
      }) as never
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ direct_auth_artifact: expect.any(String) as unknown });
    expect(JSON.stringify(body)).not.toContain('private-row');
    expect(mocks.authCodeStore.storeCodeRpc).toHaveBeenCalled();
  });

  it('marks passkey login credential misses as safe for signalUnknownCredential', async () => {
    const codeVerifier = 'passkey-login-code-verifier';
    const codeChallenge = await s256Challenge(codeVerifier);
    mocks.challengeStore.consumeChallengeRpc.mockResolvedValue({
      challenge: 'passkey-login-challenge',
      metadata: {
        code_challenge: codeChallenge,
        client_id: 'web-client',
        channel: 'browser',
        origin: 'https://app.example.com',
        rpID: 'app.example.com',
      },
    });
    mocks.passkey.findByCredentialId.mockResolvedValue(null);
    const { directPasskeyLoginFinishHandler } = await import('../direct-auth');

    const response = await directPasskeyLoginFinishHandler(
      createContext({
        challenge_id: 'challenge_1',
        credential: {
          id: 'missing-credential-id',
          rawId: 'missing-credential-id',
          response: {},
          type: 'public-key',
        },
        code_verifier: codeVerifier,
        channel: 'browser',
      }) as never
    );
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(400);
    expect(body.webauthn_signal).toEqual({ unknown_credential: true });
    expect(mocks.verifyAuthenticationResponse).not.toHaveBeenCalled();
  });

  it('keeps the Flow interaction a passkey start names only once it is checked', async () => {
    const { directPasskeyLoginStartHandler } = await import('../direct-auth');
    const start = (interactionId: string) =>
      directPasskeyLoginStartHandler(
        createContext(
          {
            client_id: 'web-client',
            code_challenge: 'pkce-challenge',
            code_challenge_method: 'S256',
            channel: 'browser',
          },
          { ...webHeaders(), 'x-authrim-interaction-id': interactionId },
          'https://app.example.com/api/v1/auth/direct/passkey/login/start'
        ) as never
      );

    attemptRecording.resolve.mockResolvedValueOnce('int-1');
    expect((await start('int-1')).status).toBe(200);
    expect(attemptRecording.resolve).toHaveBeenLastCalledWith(expect.anything(), {
      tenantId: 'tenant_test',
      interactionId: 'int-1',
    });
    expect(mocks.challengeStore.storeChallengeRpc).toHaveBeenLastCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({ attempt_interaction_id: 'int-1' }) as unknown,
      })
    );

    attemptRecording.resolve.mockResolvedValueOnce(null);
    expect((await start('int-forged')).status).toBe(200);
    expect(mocks.challengeStore.storeChallengeRpc.mock.lastCall?.[0]?.metadata).not.toHaveProperty(
      'attempt_interaction_id'
    );
  });

  it('records a passkey failure against the interaction its challenge holds', async () => {
    const codeVerifier = 'passkey-login-code-verifier';
    mocks.challengeStore.consumeChallengeRpc.mockResolvedValue({
      challenge: 'passkey-login-challenge',
      metadata: {
        code_challenge: await s256Challenge(codeVerifier),
        client_id: 'web-client',
        channel: 'browser',
        origin: 'https://app.example.com',
        rpID: 'app.example.com',
        attempt_interaction_id: 'int-1',
      },
    });
    mocks.passkey.findByCredentialId.mockResolvedValue(null);
    const { directPasskeyLoginFinishHandler } = await import('../direct-auth');

    const context = createContext(
      {
        challenge_id: 'challenge_1',
        credential: {
          id: 'missing-credential-id',
          rawId: 'missing-credential-id',
          response: {},
          type: 'public-key',
        },
        code_verifier: codeVerifier,
        channel: 'browser',
      },
      // Named at verify time: never what the failure is recorded against.
      { 'x-authrim-interaction-id': 'int-2' }
    );
    const response = await directPasskeyLoginFinishHandler(context as never);

    expect(response.status).toBe(400);
    await vi.waitFor(() => expect(attemptRecording.record).toHaveBeenCalledTimes(1));
    const recorded = attemptRecording.record.mock.calls[0];
    expect(recorded).toHaveLength(4);
    expect(recorded?.[0]).toBe(context.env);
    expect(recorded?.[1]).toBe(mocks.coreAdapter);
    expect(recorded?.[2]).toBeNull();
    expect(recorded?.[3]).toEqual({
      tenantId: 'tenant_test',
      interactionId: 'int-1',
      method: 'passkey',
      reasonCode: 'credential_not_found',
      userId: null,
    });
    expect(attemptRecording.resolve).not.toHaveBeenCalled();
  });

  it('uses the browser origin for passkey login through the Login UI proxy', async () => {
    mocks.getWebOriginRegistry.mockResolvedValue({
      origins: [{ origin: 'https://login.test.authrim.com', handoff_allowed: true }],
    });
    mocks.userPII.findByTenantAndEmail.mockResolvedValue({
      id: 'user_existing',
      email: 'user@example.com',
      name: 'Example User',
    });
    mocks.passkey.findByUserId.mockResolvedValue([
      {
        credential_id: 'credential-id',
        transports: ['internal'],
      },
    ]);
    const { directPasskeyLoginStartHandler } = await import('../direct-auth');
    const context = createContext(
      {
        client_id: 'web-client',
        code_challenge: 'pkce-challenge',
        code_challenge_method: 'S256',
        channel: 'browser',
        email: 'user@example.com',
      },
      tenantProxyHeaders(),
      'https://test.authrim.com/api/v1/auth/direct/passkey/login/start'
    );
    context.env.ALLOWED_ORIGINS = 'https://login.test.authrim.com';

    const response = await directPasskeyLoginStartHandler(context as never);

    expect(response.status).toBe(200);
    expect(mocks.generateAuthenticationOptions).toHaveBeenCalledWith(
      expect.objectContaining({
        rpID: 'login.test.authrim.com',
      })
    );
    expect(mocks.challengeStore.storeChallengeRpc).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          origin: 'https://login.test.authrim.com',
          rpID: 'login.test.authrim.com',
        }) as unknown,
      })
    );
  });

  it.each([
    ['refuses a sign-up carried by a re-authentication challenge', 'reauth', {}, 400],
    [
      'checks the sign-up switch for a sign-up carried by a login challenge',
      'login',
      { 'authentication-methods.passkey.signup_enabled': false },
      403,
    ],
  ])('%s', async (_label, type, settings, status) => {
    mocks.challengeStore.getChallengeRpc.mockResolvedValue({
      id: 'authorization_challenge',
      tenantId: 'tenant_test',
      type,
      userId: 'user_existing',
      challenge: 'authorization_challenge',
    });
    const { directPasskeySignupStartHandler } = await import('../direct-auth');
    const context = createContext(
      {
        client_id: 'web-client',
        email: 'new@example.com',
        code_challenge: 'signup-pkce-challenge',
        code_challenge_method: 'S256',
        channel: 'browser',
        authorization_challenge_id: 'authorization_challenge',
      },
      webHeaders()
    );
    context.env.SETTINGS = createMockKV({
      'settings:tenant:tenant_test:authentication-methods': JSON.stringify(settings),
    }) as never;

    const response = await directPasskeySignupStartHandler(context as never);

    expect(response.status).toBe(status);
    expect(mocks.generateRegistrationOptions).not.toHaveBeenCalled();
  });

  it('refuses a passkey sign-up whose attributes do not fit its Flow screen', async () => {
    mocks.checkSignUpScreen.mockResolvedValueOnce({
      ok: false,
      reason: 'unknown_field',
      field: 'role',
    });
    const { directPasskeySignupStartHandler } = await import('../direct-auth');

    const response = await directPasskeySignupStartHandler(
      createContext(
        {
          client_id: 'web-client',
          email: 'new@example.com',
          code_challenge: 'signup-pkce-challenge',
          code_challenge_method: 'S256',
          channel: 'browser',
          custom_fields: { role: 'admin' },
        },
        { ...webHeaders(), 'X-Authrim-Interaction-Id': 'fi_1' }
      ) as never
    );
    const body = await response.json<Record<string, unknown>>();

    expect(response.status).toBe(400);
    expect(JSON.stringify(body)).toContain('signup_screen_unknown_field');
    expect(JSON.stringify(body)).not.toContain('admin');
    expect(mocks.checkSignUpScreen).toHaveBeenCalledWith(expect.anything(), 'tenant_test', {
      customFields: { role: 'admin' },
    });
    expect(mocks.validateRegistrationFieldSubmissionFromEnv).not.toHaveBeenCalled();
    expect(mocks.generateRegistrationOptions).not.toHaveBeenCalled();
  });

  it('refuses a passkey sign-up outside a Flow where sign-ups go through one', async () => {
    mocks.checkSignUpScreen.mockResolvedValueOnce({
      ok: false,
      reason: 'flow_required',
      field: null,
    });
    const { directPasskeySignupStartHandler } = await import('../direct-auth');

    const response = await directPasskeySignupStartHandler(
      createContext(
        {
          client_id: 'web-client',
          email: 'new@example.com',
          code_challenge: 'signup-pkce-challenge',
          code_challenge_method: 'S256',
          channel: 'browser',
        },
        webHeaders()
      ) as never
    );

    expect(response.status).toBe(403);
    expect(JSON.stringify(await response.json())).toContain('signup_flow_required');
    expect(mocks.generateRegistrationOptions).not.toHaveBeenCalled();
  });

  it('starts passkey signup by creating a new user and storing challenge mapping', async () => {
    mocks.validateRegistrationFieldSubmissionFromEnv.mockResolvedValueOnce({
      ok: true,
      values: { affiliation: 'Faculty' },
    });
    const { directPasskeySignupStartHandler } = await import('../direct-auth');

    const response = await directPasskeySignupStartHandler(
      createContext(
        {
          client_id: 'web-client',
          display_name: 'New User',
          code_challenge: 'signup-pkce-challenge',
          code_challenge_method: 'S256',
          channel: 'browser',
          scope: 'openid email',
          authenticator_type: 'platform',
          custom_fields: { affiliation: 'Faculty' },
        },
        webHeaders()
      ) as never
    );
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      challenge_id: expect.any(String) as unknown,
      options: expect.objectContaining({
        challenge: 'passkey-signup-challenge',
      }) as unknown,
    });
    expect(mocks.userCore.createUser).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'user_new',
        tenant_id: 'tenant_test',
        email_verified: false,
      })
    );
    expect(mocks.userPII.createPII).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'user_new',
        email: null,
        preferred_username: undefined,
      })
    );
    expect(mocks.challengeStore.storeChallengeRpc).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'direct_passkey_signup:user_new',
        type: 'direct_passkey_signup',
        userId: 'user_new',
        metadata: expect.objectContaining({
          client_id: 'web-client',
          channel: 'browser',
          code_challenge: 'signup-pkce-challenge',
          origin: 'https://app.example.com',
          custom_fields: { affiliation: 'Faculty' },
        }) as unknown,
      })
    );
    expect(mocks.challengeStore.storeChallengeRpc).toHaveBeenCalledWith(
      expect.objectContaining({
        id: expect.stringMatching(/^direct_passkey_signup_map:/) as unknown,
        type: 'direct_passkey_signup_map',
        userId: 'user_new',
      })
    );
  });

  it('refuses email-bearing passkey signup without mailbox proof before creating an account', async () => {
    const { directPasskeySignupStartHandler } = await import('../direct-auth');
    const response = await directPasskeySignupStartHandler(
      createContext(
        {
          client_id: 'web-client',
          email: 'victim@example.com',
          code_challenge: 'signup-pkce-challenge',
          code_challenge_method: 'S256',
          channel: 'browser',
        },
        webHeaders()
      ) as never
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ reason: 'signup_email_check_required' });
    expect(mocks.userCore.createUser).not.toHaveBeenCalled();
    expect(mocks.generateRegistrationOptions).not.toHaveBeenCalled();
  });

  it('starts passkey signup without email for a tenant-exclusive account', async () => {
    mocks.getWebOriginRegistry.mockResolvedValueOnce({
      origins: [{ origin: 'https://login.test.authrim.com', handoff_allowed: true }],
    });
    mocks.provisionTenantD1EmailAccount.mockResolvedValueOnce({
      status: 'ready',
      accountId: 'account:user_new',
      userId: 'user_new',
    });
    const { directPasskeySignupStartHandler } = await import('../direct-auth');

    const context = createContext(
      {
        client_id: 'web-client',
        code_challenge: 'signup-pkce-challenge',
        code_challenge_method: 'S256',
        channel: 'browser',
      },
      tenantProxyHeaders(),
      'https://test.authrim.com/api/v1/auth/direct/passkey/signup/start'
    );
    context.get = vi.fn((key: string) => {
      if (key === 'tenantId') return 'tenant_test';
      if (key === 'tenantMetadataContext') {
        return { tenantId: 'tenant_test', route: { allocationScope: 'tenant_exclusive' } };
      }
      return undefined;
    }) as never;
    context.env.ALLOWED_ORIGINS = 'https://login.test.authrim.com';

    const response = await directPasskeySignupStartHandler(context as never);

    expect(response.status).toBe(200);
    expect(mocks.provisionTenantD1EmailAccount).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        flow: 'passkey',
        email: null,
        runtimeUser: expect.objectContaining({
          piiFields: expect.not.objectContaining({ email: true }) as unknown,
          sensitiveValues: expect.not.objectContaining({
            email: expect.anything() as unknown,
          }) as unknown,
        }) as unknown,
      })
    );
    const provisioningCallOrder =
      mocks.provisionTenantD1EmailAccount.mock.invocationCallOrder.at(-1);
    const piiStoreCallOrder = mocks.createPIIContextFromHono.mock.invocationCallOrder.at(-1);
    expect(provisioningCallOrder).toBeDefined();
    expect(piiStoreCallOrder).toBeDefined();
    expect(piiStoreCallOrder).toBeGreaterThan(provisioningCallOrder!);
    expect(mocks.generateRegistrationOptions).toHaveBeenCalledWith(
      expect.objectContaining({
        userName: 'user_new',
        userDisplayName: 'user_new',
        // User verification is always required.
        authenticatorSelection: expect.objectContaining({
          userVerification: 'required',
        }) as unknown,
      })
    );
  });

  it('provisions a routed account before passkey signup in a shared pool', async () => {
    mocks.getWebOriginRegistry.mockResolvedValueOnce({
      origins: [{ origin: 'https://login.test.authrim.com', handoff_allowed: true }],
    });
    const { directPasskeySignupStartHandler } = await import('../direct-auth');

    const context = createContext(
      {
        client_id: 'web-client',
        code_challenge: 'signup-pkce-challenge',
        code_challenge_method: 'S256',
        channel: 'browser',
      },
      tenantProxyHeaders(),
      'https://test.authrim.com/api/v1/auth/direct/passkey/signup/start'
    );
    context.get = vi.fn((key: string) => {
      if (key === 'tenantId') return 'tenant_test';
      if (key === 'tenantMetadataContext') {
        return {
          tenantId: 'tenant_test',
          route: { allocationScope: 'shared_pool' },
        };
      }
      return undefined;
    }) as never;
    context.env.ALLOWED_ORIGINS = 'https://login.test.authrim.com';

    const response = await directPasskeySignupStartHandler(context as never);

    expect(response.status).toBe(200);
    expect(mocks.provisionTenantD1EmailAccount).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        flow: 'passkey',
        email: null,
      })
    );
    expect(mocks.resolveAccountDataContextFromHono).toHaveBeenCalledWith(
      context,
      'account:user_new'
    );
    expect(mocks.createAccountAuthContextFromHono).toHaveBeenCalled();
  });

  it('reuses the same candidate user when an email-less tenant account resumes after 202', async () => {
    mocks.generateUserIdFromSettings
      .mockReset()
      .mockResolvedValue('user_new')
      .mockResolvedValueOnce('user_first')
      .mockResolvedValueOnce('user_second');
    mocks.getWebOriginRegistry.mockResolvedValue({
      origins: [{ origin: 'https://login.test.authrim.com', handoff_allowed: true }],
    });
    mocks.provisionTenantD1EmailAccount
      .mockReset()
      .mockResolvedValue({
        status: 'ready',
        accountId: 'account:user_new',
        userId: 'user_new',
      })
      .mockResolvedValueOnce({
        status: 'pending',
        response: Response.json(
          {
            status: 'provisioning',
            provisioning_token: 'A'.repeat(43),
            status_endpoint: '/api/v1/auth/account-provisioning/status',
            retry_after_ms: 500,
            resume_user_id: 'user_first',
          },
          { status: 202 }
        ),
      })
      .mockResolvedValueOnce({
        status: 'ready',
        accountId: 'account:user_first',
        userId: 'user_first',
      });
    mocks.resolvePasskeyProvisioningResumeUserId.mockResolvedValueOnce('user_first');
    const { directPasskeySignupStartHandler } = await import('../direct-auth');
    const request = {
      client_id: 'web-client',
      code_challenge: 'signup-pkce-challenge',
      code_challenge_method: 'S256',
      channel: 'browser',
    };

    const createContextForRequest = (body: Record<string, unknown>) => {
      const context = createContext(
        body,
        tenantProxyHeaders(),
        'https://test.authrim.com/api/v1/auth/direct/passkey/signup/start'
      );
      context.get = vi.fn((key: string) => {
        if (key === 'tenantId') return 'tenant_test';
        if (key === 'tenantMetadataContext') {
          return { tenantId: 'tenant_test', route: { allocationScope: 'tenant_exclusive' } };
        }
        return undefined;
      }) as never;
      context.env.ALLOWED_ORIGINS = 'https://login.test.authrim.com';
      return context;
    };

    const firstResponse = await directPasskeySignupStartHandler(
      createContextForRequest(request) as never
    );
    expect(firstResponse.status).toBe(202);

    const resumedResponse = await directPasskeySignupStartHandler(
      createContextForRequest({
        ...request,
        provisioning_token: 'A'.repeat(43),
        resume_user_id: 'user_first',
      }) as never
    );
    expect(resumedResponse.status).toBe(200);
    expect(mocks.generateUserIdFromSettings).toHaveBeenCalledOnce();
    expect(mocks.provisionTenantD1EmailAccount).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      expect.objectContaining({ candidateUserId: 'user_first' })
    );
    expect(mocks.provisionTenantD1EmailAccount).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      expect.objectContaining({ candidateUserId: 'user_first' })
    );
    // The resumed start was checked against its screen too: its attributes are sent again, and
    // one that changes them to what the screen does not ask for is refused.
    expect(mocks.checkSignUpScreen).toHaveBeenCalledTimes(2);
    mocks.resolvePasskeyProvisioningResumeUserId.mockResolvedValueOnce('user_first');
    mocks.checkSignUpScreen.mockResolvedValueOnce({
      ok: false,
      reason: 'unknown_field',
      field: 'role',
    });
    const altered = await directPasskeySignupStartHandler(
      createContextForRequest({
        ...request,
        custom_fields: { role: 'admin' },
        provisioning_token: 'A'.repeat(43),
        resume_user_id: 'user_first',
      }) as never
    );
    expect(altered.status).toBe(400);
    expect(JSON.stringify(await altered.json())).toContain('signup_screen_unknown_field');
    expect(mocks.checkSignUpScreen).toHaveBeenLastCalledWith(expect.anything(), 'tenant_test', {
      customFields: { role: 'admin' },
    });
  });

  it("does not attach a passkey to a resumed sign-up's unverified email account", async () => {
    mocks.getWebOriginRegistry.mockResolvedValue({
      origins: [{ origin: 'https://login.test.authrim.com', handoff_allowed: true }],
    });
    mocks.provisionTenantD1EmailAccount.mockReset();
    const { directPasskeySignupStartHandler } = await import('../direct-auth');
    const start = (resumeUserId: string) => {
      const context = createContext(
        {
          client_id: 'web-client',
          email: 'new@example.com',
          code_challenge: 'signup-pkce-challenge',
          code_challenge_method: 'S256',
          channel: 'browser',
          provisioning_token: 'A'.repeat(43),
          resume_user_id: resumeUserId,
        },
        tenantProxyHeaders(),
        'https://test.authrim.com/api/v1/auth/direct/passkey/signup/start'
      );
      context.get = vi.fn((key: string) => {
        if (key === 'tenantId') return 'tenant_test';
        if (key === 'tenantMetadataContext') {
          return { tenantId: 'tenant_test', route: { allocationScope: 'tenant_exclusive' } };
        }
        return undefined;
      }) as never;
      context.env.ALLOWED_ORIGINS = 'https://login.test.authrim.com';
      return directPasskeySignupStartHandler(context as never);
    };
    // The account the provisioning made, found at the address.
    mocks.userPII.findByTenantAndEmail.mockResolvedValue({
      id: 'user_first',
      email: 'new@example.com',
    });
    mocks.userCore.findById.mockImplementation(async (id: string) => ({
      id,
      is_active: 1,
      user_type: 'end_user',
    }));

    // The server-issued resume token proves account continuity, not mailbox control.
    mocks.resolvePasskeyProvisioningResumeUserId.mockResolvedValueOnce('user_first');
    expect((await start('user_first')).status).toBe(403);
    expect(mocks.provisionTenantD1EmailAccount).not.toHaveBeenCalled();
    expect(mocks.passkey.findByUserId).toHaveBeenCalledWith('user_first');
    expect(mocks.generateRegistrationOptions).not.toHaveBeenCalled();

    // Its token names another user than the account at the address: in use.
    mocks.resolvePasskeyProvisioningResumeUserId.mockResolvedValueOnce('user_other');
    expect((await start('user_other')).status).toBe(409);

    // An account that already has a passkey (the sign-up finished, or another's): in use.
    mocks.resolvePasskeyProvisioningResumeUserId.mockResolvedValueOnce('user_first');
    mocks.passkey.findByUserId.mockResolvedValueOnce([{ credential_id: 'cred-1', transports: [] }]);
    expect((await start('user_first')).status).toBe(409);

    // A user the request names that no token stands for: refused before anything.
    mocks.resolvePasskeyProvisioningResumeUserId.mockResolvedValueOnce(null);
    expect((await start('user_first')).status).toBe(400);
    expect(mocks.provisionTenantD1EmailAccount).not.toHaveBeenCalled();
  });

  it('rejects passkey signup start when the signup usage is disabled', async () => {
    const { directPasskeySignupStartHandler } = await import('../direct-auth');
    const context = createContext(
      {
        client_id: 'web-client',
        email: 'new@example.com',
        code_challenge: 'signup-pkce-challenge',
        code_challenge_method: 'S256',
        channel: 'browser',
      },
      webHeaders()
    );
    context.env.SETTINGS = createMockKV({
      'settings:tenant:tenant_test:authentication-methods': JSON.stringify({
        'authentication-methods.passkey.login_enabled': true,
        'authentication-methods.passkey.signup_enabled': false,
      }),
    }) as never;

    const response = await directPasskeySignupStartHandler(context as never);

    expect(response.status).toBe(403);
    expect(mocks.userCore.createUser).not.toHaveBeenCalled();
    expect(mocks.generateRegistrationOptions).not.toHaveBeenCalled();
  });

  it('rejects passkey signup for an existing user', async () => {
    mocks.userPII.findByTenantAndEmail.mockResolvedValue({
      id: 'user_existing',
      email: 'existing@example.com',
      name: 'Existing User',
    });
    const { directPasskeySignupStartHandler } = await import('../direct-auth');

    const response = await directPasskeySignupStartHandler(
      createContext(
        {
          client_id: 'web-client',
          email: 'existing@example.com',
          code_challenge: 'signup-pkce-challenge',
          code_challenge_method: 'S256',
          channel: 'browser',
        },
        webHeaders()
      ) as never
    );

    expect(response.status).toBe(409);
    expect(mocks.generateRegistrationOptions).not.toHaveBeenCalled();
    expect(mocks.challengeStore.storeChallengeRpc).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'direct_passkey_signup' })
    );
  });

  it('uses the browser origin for passkey signup through the Login UI proxy', async () => {
    mocks.getWebOriginRegistry.mockResolvedValue({
      origins: [{ origin: 'https://login.test.authrim.com', handoff_allowed: true }],
    });
    const { directPasskeySignupStartHandler } = await import('../direct-auth');
    const context = createContext(
      {
        client_id: 'web-client',
        display_name: 'New User',
        code_challenge: 'signup-pkce-challenge',
        code_challenge_method: 'S256',
        channel: 'browser',
        authenticator_type: 'platform',
      },
      tenantProxyHeaders(),
      'https://test.authrim.com/api/v1/auth/direct/passkey/signup/start'
    );
    context.env.ALLOWED_ORIGINS = 'https://login.test.authrim.com';

    const response = await directPasskeySignupStartHandler(context as never);

    expect(response.status).toBe(200);
    expect(mocks.generateRegistrationOptions).toHaveBeenCalledWith(
      expect.objectContaining({
        rpID: 'login.test.authrim.com',
      })
    );
    expect(mocks.challengeStore.storeChallengeRpc).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          origin: 'https://login.test.authrim.com',
          rpID: 'login.test.authrim.com',
        }) as unknown,
      })
    );
  });

  it('finishes passkey signup and binds the resulting artifact to the original PKCE challenge', async () => {
    const codeVerifier = 'passkey-signup-code-verifier';
    const codeChallenge = await s256Challenge(codeVerifier);
    mocks.challengeStore.getChallengeRpc.mockResolvedValue({
      userId: 'user_new',
    });
    mocks.challengeStore.consumeChallengeRpc.mockResolvedValue({
      challenge: 'passkey-signup-challenge',
      email: 'new@example.com',
      metadata: {
        code_challenge: codeChallenge,
        client_id: 'web-client',
        channel: 'browser',
        scope: 'openid email',
        origin: 'https://app.example.com',
        rpID: 'app.example.com',
        custom_fields: { affiliation: 'Faculty' },
      },
    });
    mocks.userCore.findById.mockResolvedValue({
      id: 'user_new',
      is_active: true,
      created_at: Date.now(),
    });
    mocks.publishTenantD1PasskeyRoute.mockResolvedValue(201);
    const { directPasskeySignupFinishHandler } = await import('../direct-auth');

    const response = await directPasskeySignupFinishHandler(
      createContext({
        challenge_id: 'signup_challenge',
        credential: {
          id: 'new-credential',
          rawId: 'new-credential',
          response: {
            transports: ['internal'],
          },
          type: 'public-key',
        },
        code_verifier: codeVerifier,
        channel: 'browser',
      }) as never
    );
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(mocks.verifyRegistrationResponse).toHaveBeenCalledWith(
      expect.objectContaining({ requireUserVerification: true })
    );
    expect(body).toMatchObject({
      direct_auth_artifact: expect.any(String) as unknown,
      expires_in: 60,
      is_new_user: true,
    });
    expect(mocks.passkey.create).toHaveBeenCalledWith(
      expect.objectContaining({
        user_id: 'user_new',
        public_key: Buffer.from([6, 5, 4, 3]).toString('base64'),
        transports: ['internal'],
        device_name: 'Direct Auth Passkey',
        aaguid: '08987058-cadc-4b81-b6e1-30de50dcbe96',
      })
    );
    expect(mocks.coreAdapter.execute).not.toHaveBeenCalledWith(
      expect.stringContaining('email_verified = 1'),
      expect.any(Array)
    );
    expect(mocks.persistRegistrationFieldValuesFromEnv).toHaveBeenCalledWith(
      expect.any(Object),
      'tenant_test',
      'user_new',
      { affiliation: 'Faculty' }
    );
    expect(mocks.authCodeStore.storeCodeRpc).toHaveBeenCalledWith(
      expect.objectContaining({
        clientId: 'web-client',
        userId: 'user_new',
        scope: 'openid email',
        codeChallenge,
      })
    );
  });

  describe('A0: a passkey sign-up reserves its grant bound at the attestation (§4.7)', () => {
    async function signupFinish() {
      const codeVerifier = 'passkey-signup-code-verifier';
      const codeChallenge = await s256Challenge(codeVerifier);
      mocks.challengeStore.getChallengeRpc.mockResolvedValue({
        userId: 'user_new',
      });
      mocks.challengeStore.consumeChallengeRpc.mockResolvedValue({
        challenge: 'passkey-signup-challenge',
        email: 'new@example.com',
        metadata: {
          code_challenge: codeChallenge,
          client_id: 'web-client',
          channel: 'browser',
          scope: 'openid email',
          origin: 'https://app.example.com',
          rpID: 'app.example.com',
          custom_fields: { affiliation: 'Faculty' },
        },
      });
      mocks.userCore.findById.mockResolvedValue({
        id: 'user_new',
        is_active: true,
        created_at: Date.now(),
      });
      mocks.publishTenantD1PasskeyRoute.mockResolvedValue(201);
      const { directPasskeySignupFinishHandler } = await import('../direct-auth');

      const response = await directPasskeySignupFinishHandler(
        createContext({
          challenge_id: 'signup_challenge',
          credential: {
            id: 'new-credential',
            rawId: 'new-credential',
            response: {
              transports: ['internal'],
            },
            type: 'public-key',
          },
          code_verifier: codeVerifier,
          channel: 'browser',
        }) as never
      );
      return response;
    }

    it('initializes the authentication state, reserves, and stores the bound on the code and the artifact', async () => {
      const B = 1_800_000_000_002;
      mocks.reserveGrantBound.mockResolvedValue({
        outcome: 'bound',
        boundAtMs: B,
        source: 'reserved',
      });
      const response = await signupFinish();
      expect(response.status).toBe(200);
      expect(mocks.reserveGrantBound).toHaveBeenCalledWith(expect.anything(), {
        tenantId: 'tenant_test',
        userId: 'user_new',
        provenAtMs: expect.any(Number),
      });
      expect(mocks.authCodeStore.storeCodeRpc).toHaveBeenCalledWith(
        expect.objectContaining({ bound: { kind: 'bound', ms: B } })
      );
      const artifact = mocks.challengeStore.storeChallengeRpc.mock.calls
        .map((call) => call[0] as { type: string; metadata: Record<string, unknown> })
        .find((stored) => stored.type === 'direct_auth_code');
      expect(artifact?.metadata.proof_bound_at_ms).toBe(B);
    });

    it.each([
      ['unavailable', { outcome: 'unavailable' }, 503],
      ['denied', { outcome: 'deny', reason: 'account_not_active' }, 400],
    ])('makes no code when the reservation is %s', async (_label, outcome, status) => {
      mocks.reserveGrantBound.mockResolvedValue(outcome);
      const response = await signupFinish();
      expect(response.status).toBe(status);
      expect(mocks.authCodeStore.storeCodeRpc).not.toHaveBeenCalled();
    });
  });

  it('finishes tenant-exclusive passkey signup using the routed account database context', async () => {
    const codeVerifier = 'tenant-passkey-signup-code-verifier';
    const codeChallenge = await s256Challenge(codeVerifier);
    mocks.challengeStore.getChallengeRpc.mockResolvedValue({ userId: 'user_new' });
    mocks.challengeStore.consumeChallengeRpc.mockResolvedValue({
      challenge: 'tenant-passkey-signup-challenge',
      metadata: {
        code_challenge: codeChallenge,
        client_id: 'web-client',
        channel: 'browser',
        origin: 'https://app.example.com',
        rpID: 'app.example.com',
      },
    });
    mocks.publishTenantD1PasskeyRoute.mockResolvedValue(201);
    mocks.userCore.findById.mockResolvedValue({
      id: 'user_new',
      is_active: true,
      created_at: Date.now(),
    });
    const context = createContext({
      challenge_id: 'tenant_signup_challenge',
      credential: {
        id: 'tenant-new-credential',
        rawId: 'tenant-new-credential',
        response: { transports: ['internal'] },
        type: 'public-key',
      },
      code_verifier: codeVerifier,
      channel: 'browser',
    });
    context.get = vi.fn((key: string) => {
      if (key === 'tenantId') return 'tenant_test';
      if (key === 'tenantMetadataContext') {
        return { tenantId: 'tenant_test', route: { allocationScope: 'tenant_exclusive' } };
      }
      return undefined;
    }) as never;

    const { directPasskeySignupFinishHandler } = await import('../direct-auth');
    const response = await directPasskeySignupFinishHandler(context as never);

    expect(response.status).toBe(200);
    expect(mocks.resolveAccountDataContextFromHono).toHaveBeenCalledWith(context, 'user_new');
    expect(mocks.createAccountAuthContextFromHono).toHaveBeenCalled();
    expect(mocks.passkey.create).toHaveBeenCalledWith(
      expect.objectContaining({ user_id: 'user_new' })
    );
  });

  describe('an invitation carried by passkey signup', () => {
    const anonymousInvitation = {
      id: 'invite_1',
      token: 'invite-token',
      tenant_id: 'tenant_test',
      invited_email: null as string | null,
      role_id: 'role_member',
      org_id: null,
      max_uses: 1000,
      use_count: 3,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
    };
    const proof = 'P'.repeat(43);

    function signupStartContext(extra: Record<string, unknown> = {}) {
      return createContext(
        {
          client_id: 'web-client',
          email: 'new@example.com',
          code_challenge: 'signup-pkce-challenge',
          code_challenge_method: 'S256',
          channel: 'browser',
          invite_token: 'invite-token',
          ...extra,
        },
        webHeaders()
      );
    }

    function requireInvitationEmailVerification(context: ReturnType<typeof createContext>) {
      context.env.SETTINGS = createMockKV({
        'settings:tenant:tenant_test:authentication-methods': JSON.stringify({
          'authentication-methods.invitation.email_verification': 'required',
        }),
      }) as never;
      return context;
    }

    function storedProof(overrides: Record<string, unknown> = {}) {
      return {
        id: `invitation_email_proof:${proof}`,
        tenantId: 'tenant_test',
        type: 'invitation_email_proof',
        email: 'new@example.com',
        metadata: { invitation_id: 'invite_1' },
        ...overrides,
      };
    }

    async function finishInvitedSignup(metadata: Record<string, unknown>) {
      const codeVerifier = 'invited-passkey-signup-code-verifier';
      mocks.challengeStore.getChallengeRpc.mockResolvedValue({ userId: 'user_new' });
      mocks.challengeStore.consumeChallengeRpc.mockResolvedValue({
        challenge: 'passkey-signup-challenge',
        email: 'new@example.com',
        metadata: {
          code_challenge: await s256Challenge(codeVerifier),
          client_id: 'web-client',
          channel: 'browser',
          origin: 'https://app.example.com',
          rpID: 'app.example.com',
          ...metadata,
        },
      });
      mocks.userCore.findById.mockResolvedValue({
        id: 'user_new',
        is_active: true,
        created_at: Date.now(),
      });
      mocks.publishTenantD1PasskeyRoute.mockResolvedValue(201);
      const { directPasskeySignupFinishHandler } = await import('../direct-auth');
      return directPasskeySignupFinishHandler(
        createContext({
          challenge_id: 'signup_challenge',
          credential: {
            id: 'new-credential',
            rawId: 'new-credential',
            response: { transports: ['internal'] },
            type: 'public-key',
          },
          code_verifier: codeVerifier,
          channel: 'browser',
          // Ignored: the account an invitation is applied to is the one the challenge names.
          user_id: 'victim_user',
        }) as never
      );
    }

    const reserved = { invite_id: 'invite_1', invite_reservation_id: 'inr_1' };

    beforeEach(() => {
      mocks.findActiveInvitationByToken.mockResolvedValue(anonymousInvitation);
      mocks.reserveInvitationUse.mockResolvedValue({ status: 'reserved', reservationId: 'inr_1' });
      mocks.bindInvitationReservation.mockResolvedValue(true);
      mocks.findInvitationById.mockResolvedValue(anonymousInvitation);
      mocks.claimInvitationReservation.mockResolvedValue(true);
      mocks.applyInvitationAssignments.mockResolvedValue({
        roleAssignment: { success: true, assignment_id: 'ra_1' },
      });
    });

    it('reserves a use, held by the email, before the account exists and records it on the challenge', async () => {
      mocks.findActiveInvitationByToken.mockResolvedValue({
        ...anonymousInvitation,
        invited_email: 'new@example.com',
      });
      mocks.challengeStore.getChallengeRpc.mockResolvedValue(storedProof());
      const { directPasskeySignupStartHandler } = await import('../direct-auth');

      const response = await directPasskeySignupStartHandler(
        signupStartContext({ invitation_email_proof: proof }) as never
      );

      expect(response.status).toBe(200);
      expect(mocks.findActiveInvitationByToken).toHaveBeenCalledWith(
        mocks.coreAdapter,
        'invite-token',
        expect.any(Number)
      );
      expect(mocks.reserveInvitationUse).toHaveBeenCalledWith(mocks.coreAdapter, {
        invitationId: 'invite_1',
        tenantId: 'tenant_test',
        holder: await invitationHolderForEmail('new@example.com'),
        now: expect.any(Number) as unknown,
      });
      expect(mocks.reserveInvitationUse.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.userCore.createUser.mock.invocationCallOrder[0]
      );
      expect(mocks.challengeStore.storeChallengeRpc).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'direct_passkey_signup:user_new',
          userId: 'user_new',
          metadata: expect.objectContaining(reserved) as unknown,
        })
      );
      // Bound to the account once it exists, so it can only be applied to that account.
      expect(mocks.bindInvitationReservation).toHaveBeenCalledWith(mocks.coreAdapter, {
        reservationId: 'inr_1',
        invitationId: 'invite_1',
        tenantId: 'tenant_test',
        userId: 'user_new',
      });
      expect(mocks.userCore.createUser.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.bindInvitationReservation.mock.invocationCallOrder[0]
      );
      // Nothing is applied before the passkey is registered.
      expect(mocks.claimInvitationReservation).not.toHaveBeenCalled();
      expect(mocks.applyInvitationAssignments).not.toHaveBeenCalled();
      expect(mocks.userCore.createUser).toHaveBeenCalledWith(
        expect.objectContaining({ email_verified: true })
      );
    });

    it('holds the use by the account it creates when the sign-up gives no email', async () => {
      const { directPasskeySignupStartHandler } = await import('../direct-auth');

      const response = await directPasskeySignupStartHandler(
        signupStartContext({ email: undefined }) as never
      );

      expect(response.status).toBe(200);
      expect(mocks.reserveInvitationUse).toHaveBeenCalledWith(
        mocks.coreAdapter,
        expect.objectContaining({ holder: 'user:user_new' })
      );
    });

    it.each([
      ['an unknown invitation', null, {}, 404, false],
      [
        "another tenant's invitation",
        { ...anonymousInvitation, tenant_id: 'tenant_other' },
        {},
        404,
        false,
      ],
      [
        'an invitation for another email',
        { ...anonymousInvitation, invited_email: 'Invited@Example.com' },
        {},
        400,
        false,
      ],
      [
        'an email-restricted invitation without an email',
        { ...anonymousInvitation, invited_email: 'invited@example.com' },
        { email: undefined },
        400,
        false,
      ],
      ['an invitation without a use left', anonymousInvitation, {}, 404, true],
    ])(
      'refuses %s before an account is created',
      async (_label, invitation, extra, status, reservationTried) => {
        mocks.findActiveInvitationByToken.mockResolvedValue(invitation);
        mocks.reserveInvitationUse.mockResolvedValue({ status: 'unavailable' });
        const { directPasskeySignupStartHandler } = await import('../direct-auth');

        const response = await directPasskeySignupStartHandler(signupStartContext(extra) as never);

        expect(response.status).toBe(status);
        expect(mocks.reserveInvitationUse).toHaveBeenCalledTimes(reservationTried ? 1 : 0);
        expect(mocks.userCore.createUser).not.toHaveBeenCalled();
        expect(mocks.challengeStore.storeChallengeRpc).not.toHaveBeenCalled();
      }
    );

    it.each(['', 42])('rejects a malformed invitation token %j', async (inviteToken) => {
      const { directPasskeySignupStartHandler } = await import('../direct-auth');

      const response = await directPasskeySignupStartHandler(
        signupStartContext({ invite_token: inviteToken }) as never
      );

      expect(response.status).toBe(400);
      expect(mocks.findActiveInvitationByToken).not.toHaveBeenCalled();
      expect(mocks.userCore.createUser).not.toHaveBeenCalled();
    });

    it('requires proof for the email an invitation names even when tenant policy is optional', async () => {
      mocks.findActiveInvitationByToken.mockResolvedValue({
        ...anonymousInvitation,
        invited_email: 'New@Example.com',
      });
      const { directPasskeySignupStartHandler } = await import('../direct-auth');

      const response = await directPasskeySignupStartHandler(signupStartContext() as never);

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        reason: 'invitation_email_verification_required',
      });
      expect(mocks.reserveInvitationUse).not.toHaveBeenCalled();
    });

    it('asks for the invited email to be proved when the tenant requires it', async () => {
      mocks.findActiveInvitationByToken.mockResolvedValue({
        ...anonymousInvitation,
        invited_email: 'new@example.com',
      });
      const { directPasskeySignupStartHandler } = await import('../direct-auth');

      const response = await directPasskeySignupStartHandler(
        requireInvitationEmailVerification(signupStartContext()) as never
      );
      const body = (await response.json()) as Record<string, unknown>;

      expect(response.status).toBe(400);
      expect(body).toMatchObject({
        error: 'interaction_required',
        reason: 'invitation_email_verification_required',
      });
      expect(mocks.reserveInvitationUse).not.toHaveBeenCalled();
      expect(mocks.userCore.createUser).not.toHaveBeenCalled();
    });

    it.each([
      ['a proof of another invitation', storedProof({ metadata: { invitation_id: 'invite_2' } })],
      ['a proof of another email', storedProof({ email: 'other@example.com' })],
      ["another tenant's proof", storedProof({ tenantId: 'tenant_other' })],
      ['an unknown proof', null],
    ])('does not take %s as the invited email proved', async (_label, stored) => {
      mocks.findActiveInvitationByToken.mockResolvedValue({
        ...anonymousInvitation,
        invited_email: 'new@example.com',
      });
      mocks.challengeStore.getChallengeRpc.mockResolvedValue(stored);
      const { directPasskeySignupStartHandler } = await import('../direct-auth');

      const response = await directPasskeySignupStartHandler(
        requireInvitationEmailVerification(
          signupStartContext({ invitation_email_proof: proof })
        ) as never
      );

      expect(response.status).toBe(400);
      expect(mocks.reserveInvitationUse).not.toHaveBeenCalled();
    });

    it('accepts a proof of the invited email and records the email as verified', async () => {
      mocks.findActiveInvitationByToken.mockResolvedValue({
        ...anonymousInvitation,
        invited_email: 'New@Example.com',
      });
      mocks.challengeStore.getChallengeRpc.mockResolvedValue(storedProof());
      const { directPasskeySignupStartHandler } = await import('../direct-auth');

      const response = await directPasskeySignupStartHandler(
        requireInvitationEmailVerification(
          signupStartContext({ invitation_email_proof: proof })
        ) as never
      );

      expect(response.status).toBe(200);
      expect(mocks.challengeStore.getChallengeRpc).toHaveBeenCalledWith(
        `invitation_email_proof:${proof}`
      );
      expect(mocks.userCore.createUser).toHaveBeenCalledWith(
        expect.objectContaining({ email_verified: true })
      );
    });

    it('gives the reserved use back when the account cannot be created', async () => {
      mocks.findActiveInvitationByToken.mockResolvedValue({
        ...anonymousInvitation,
        invited_email: 'new@example.com',
      });
      mocks.challengeStore.getChallengeRpc.mockResolvedValue(storedProof());
      mocks.userCore.createUser.mockRejectedValueOnce(new Error('write failed'));
      const { directPasskeySignupStartHandler } = await import('../direct-auth');

      const response = await directPasskeySignupStartHandler(
        signupStartContext({ invitation_email_proof: proof }) as never
      );

      expect(response.status).toBe(500);
      expect(mocks.releaseInvitationReservation).toHaveBeenCalledWith(mocks.coreAdapter, {
        reservationId: 'inr_1',
        invitationId: 'invite_1',
        tenantId: 'tenant_test',
      });
    });

    it('applies the reserved use to the account the signup challenge is bound to', async () => {
      const response = await finishInvitedSignup(reserved);

      expect(response.status).toBe(200);
      expect(mocks.claimInvitationReservation).toHaveBeenCalledWith(mocks.coreAdapter, {
        reservationId: 'inr_1',
        invitationId: 'invite_1',
        tenantId: 'tenant_test',
        userId: 'user_new',
        now: expect.any(Number) as unknown,
      });
      expect(mocks.applyInvitationAssignments).toHaveBeenCalledTimes(1);
      // The role is defined where the invitation is; assigned in the account's database.
      expect(mocks.applyInvitationAssignments).toHaveBeenCalledWith(
        { metadata: mocks.coreAdapter, account: mocks.coreAdapter },
        {
          userId: 'user_new',
          tenantId: 'tenant_test',
          roleId: 'role_member',
          // No group on this invitation; the membership would carry the invitation id.
          groupId: undefined,
          invitationId: 'invite_1',
          cache: undefined,
        }
      );
      // Claimed before anything is assigned, and assigned before the artifact is issued so the
      // first tokens can carry the role.
      expect(mocks.claimInvitationReservation.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.applyInvitationAssignments.mock.invocationCallOrder[0]
      );
      expect(mocks.applyInvitationAssignments.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.authCodeStore.storeCodeRpc.mock.invocationCallOrder[0]
      );
      expect(mocks.reserveInvitationUse).not.toHaveBeenCalled();
    });

    it('uses the tenant database for the reservation and the account database for assignments when routed', async () => {
      const accountAdapter = { execute: vi.fn(), queryOne: vi.fn() };
      const original = mocks.createAccountAuthContextFromHono.getMockImplementation();
      mocks.createAccountAuthContextFromHono.mockImplementation(() => ({
        coreAdapter: accountAdapter,
        repositories: { userCore: mocks.userCore, passkey: mocks.passkey },
      }));
      try {
        const codeVerifier = 'routed-invited-passkey-code-verifier';
        mocks.challengeStore.getChallengeRpc.mockResolvedValue({ userId: 'user_new' });
        mocks.challengeStore.consumeChallengeRpc.mockResolvedValue({
          challenge: 'passkey-signup-challenge',
          metadata: {
            code_challenge: await s256Challenge(codeVerifier),
            client_id: 'web-client',
            channel: 'browser',
            origin: 'https://app.example.com',
            rpID: 'app.example.com',
            ...reserved,
          },
        });
        mocks.userCore.findById.mockResolvedValue({
          id: 'user_new',
          is_active: true,
          created_at: Date.now(),
        });
        mocks.publishTenantD1PasskeyRoute.mockResolvedValue(201);
        const context = createContext({
          challenge_id: 'routed_signup_challenge',
          credential: {
            id: 'routed-credential',
            rawId: 'routed-credential',
            response: { transports: ['internal'] },
            type: 'public-key',
          },
          code_verifier: codeVerifier,
          channel: 'browser',
        });
        context.get = vi.fn((key: string) => {
          if (key === 'tenantId') return 'tenant_test';
          if (key === 'tenantMetadataContext') {
            return { tenantId: 'tenant_test', route: { allocationScope: 'tenant_exclusive' } };
          }
          return undefined;
        }) as never;
        const { directPasskeySignupFinishHandler } = await import('../direct-auth');

        const response = await directPasskeySignupFinishHandler(context as never);

        expect(response.status).toBe(200);
        expect(mocks.claimInvitationReservation).toHaveBeenCalledWith(
          mocks.coreAdapter,
          expect.objectContaining({ userId: 'user_new' })
        );
        expect(mocks.applyInvitationAssignments).toHaveBeenCalledWith(
          { metadata: mocks.coreAdapter, account: accountAdapter },
          expect.objectContaining({ userId: 'user_new', roleId: 'role_member' })
        );
      } finally {
        mocks.createAccountAuthContextFromHono.mockImplementation(original!);
      }
    });

    it('applies nothing when the reservation is no longer held', async () => {
      mocks.claimInvitationReservation.mockResolvedValue(false);

      const response = await finishInvitedSignup(reserved);

      expect(response.status).toBe(200);
      expect(mocks.applyInvitationAssignments).not.toHaveBeenCalled();
      expect(mocks.warn).toHaveBeenCalledWith(
        expect.stringContaining('Invitation'),
        expect.objectContaining({ invite_id: 'invite_1', reason: 'reservation_lost' })
      );
    });

    it('applies nothing when the invitation was deleted', async () => {
      mocks.findInvitationById.mockResolvedValue(null);

      const response = await finishInvitedSignup(reserved);

      expect(response.status).toBe(200);
      expect(mocks.claimInvitationReservation).not.toHaveBeenCalled();
      expect(mocks.applyInvitationAssignments).not.toHaveBeenCalled();
    });

    it.each([
      ['a signup that carried no invitation', {}],
      [
        'a challenge from before reservations (token only)',
        { invite_id: 'invite_1', invite_token: 'invite-token' },
      ],
    ])('does not look an invitation up for %s', async (_label, metadata) => {
      const response = await finishInvitedSignup(metadata);

      expect(response.status).toBe(200);
      expect(mocks.findInvitationById).not.toHaveBeenCalled();
      expect(mocks.claimInvitationReservation).not.toHaveBeenCalled();
      expect(mocks.applyInvitationAssignments).not.toHaveBeenCalled();
    });
  });

  it.each([null, 1, {}, ''])(
    'rejects malformed optional RP IDs during passkey addition: %j',
    async (client_id) => {
      const { directPasskeyRegisterStartHandler } = await import('../direct-auth');
      const response = await directPasskeyRegisterStartHandler(
        createContext(
          { client_id },
          {
            ...webHeaders(),
            authorization: 'Bearer 0_session_existing',
          }
        ) as never
      );
      expect(response.status).toBe(400);
      expect(mocks.generateRegistrationOptions).not.toHaveBeenCalled();
    }
  );

  it.each([true, false])(
    'uses the shared RP ID for authenticated passkey addition only at an opted-in origin: %s',
    async (allowed) => {
      mocks.getClient.mockResolvedValue({
        client_id: 'web-client',
        application_type: 'web',
        allowed_redirect_origins: ['https://app.example.com'],
        webauthn_related_origins: [
          allowed ? 'https://app.example.com' : 'https://other.example.com',
        ],
      });
      const { directPasskeyRegisterStartHandler } = await import('../direct-auth');
      const response = await directPasskeyRegisterStartHandler(
        createContext(
          { client_id: 'web-client' },
          {
            ...webHeaders(),
            authorization: 'Bearer 0_session_existing',
          }
        ) as never
      );
      expect(response.status).toBe(allowed ? 200 : 403);
      if (allowed) {
        expect(mocks.generateRegistrationOptions).toHaveBeenCalledWith(
          expect.objectContaining({ rpID: 'issuer.example.com' })
        );
        expect(mocks.challengeStore.storeChallengeRpc).toHaveBeenCalledWith(
          expect.objectContaining({
            metadata: expect.objectContaining({
              client_id: 'web-client',
              related_origin: true,
              rpID: 'issuer.example.com',
            }) as unknown,
          })
        );
      } else expect(mocks.generateRegistrationOptions).not.toHaveBeenCalled();
    }
  );

  it('starts authenticated passkey registration with existing credentials excluded', async () => {
    mocks.passkey.findByUserId.mockResolvedValue([
      {
        credential_id: 'existing-credential',
        transports: ['internal'],
      },
    ]);
    const { directPasskeyRegisterStartHandler } = await import('../direct-auth');

    const response = await directPasskeyRegisterStartHandler(
      createContext(
        {
          display_name: 'Work laptop',
          authenticator_type: 'platform',
        },
        {
          ...webHeaders(),
          authorization: 'Bearer 0_session_existing',
        }
      ) as never
    );
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      challenge_id: expect.any(String) as unknown,
      options: expect.objectContaining({
        challenge: 'passkey-signup-challenge',
      }) as unknown,
    });
    expect(mocks.generateRegistrationOptions).toHaveBeenCalledWith(
      expect.objectContaining({
        rpID: 'app.example.com',
        userName: 'user@example.com',
        userDisplayName: 'Work laptop',
        excludeCredentials: [
          expect.objectContaining({
            type: 'public-key',
            transports: ['internal'],
          }),
        ],
        authenticatorSelection: expect.objectContaining({
          authenticatorAttachment: 'platform',
          // User verification is always required.
          userVerification: 'required',
        }) as unknown,
      })
    );
    expect(mocks.challengeStore.storeChallengeRpc).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'direct_passkey_register:user_existing',
        type: 'direct_passkey_register',
        userId: 'user_existing',
        metadata: expect.objectContaining({
          session_id: '0_session_existing',
          display_name: 'Work laptop',
          origin: 'https://app.example.com',
          rpID: 'app.example.com',
        }) as unknown,
      })
    );
  });

  it.each(['preferred', 'discouraged'])(
    'requires user verification in passkey signup options whatever the request asks (%s)',
    async (requested) => {
      const { directPasskeySignupStartHandler } = await import('../direct-auth');

      const response = await directPasskeySignupStartHandler(
        createContext(
          {
            client_id: 'web-client',
            code_challenge: 'signup-pkce-challenge',
            code_challenge_method: 'S256',
            channel: 'browser',
            user_verification: requested,
            resident_key: 'preferred',
          },
          webHeaders()
        ) as never
      );

      expect(response.status).toBe(200);
      expect(mocks.generateRegistrationOptions).toHaveBeenCalledWith(
        expect.objectContaining({
          // The finish step refuses a registration without the user-verified flag.
          authenticatorSelection: expect.objectContaining({
            userVerification: 'required',
            residentKey: 'preferred',
          }) as unknown,
        })
      );
    }
  );

  it.each(['preferred', 'discouraged'])(
    'requires user verification in passkey add options whatever the request asks (%s)',
    async (requested) => {
      const { directPasskeyRegisterStartHandler } = await import('../direct-auth');

      const response = await directPasskeyRegisterStartHandler(
        createContext(
          { display_name: 'Work laptop', user_verification: requested, resident_key: 'preferred' },
          { ...webHeaders(), authorization: 'Bearer 0_session_existing' }
        ) as never
      );

      expect(response.status).toBe(200);
      expect(mocks.generateRegistrationOptions).toHaveBeenCalledWith(
        expect.objectContaining({
          authenticatorSelection: expect.objectContaining({
            userVerification: 'required',
            residentKey: 'preferred',
          }) as unknown,
        })
      );
    }
  );

  it('uses the browser origin for authenticated passkey registration through the Login UI proxy', async () => {
    const { directPasskeyRegisterStartHandler } = await import('../direct-auth');
    const context = createContext(
      {
        display_name: 'Work laptop',
        authenticator_type: 'platform',
      },
      {
        ...tenantProxyHeaders(),
        authorization: 'Bearer 0_session_existing',
      },
      'https://test.authrim.com/api/v1/auth/direct/passkey/register/start'
    );
    context.env.ALLOWED_ORIGINS = 'https://login.test.authrim.com';

    const response = await directPasskeyRegisterStartHandler(context as never);

    expect(response.status).toBe(200);
    expect(mocks.generateRegistrationOptions).toHaveBeenCalledWith(
      expect.objectContaining({
        rpID: 'login.test.authrim.com',
      })
    );
    expect(mocks.challengeStore.storeChallengeRpc).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          origin: 'https://login.test.authrim.com',
          rpID: 'login.test.authrim.com',
        }) as unknown,
      })
    );
  });

  it('finishes authenticated passkey registration and removes the challenge mapping', async () => {
    mocks.challengeStore.getChallengeRpc.mockResolvedValue({
      userId: 'user_existing',
    });
    mocks.challengeStore.consumeChallengeRpc.mockResolvedValue({
      challenge: 'passkey-register-challenge',
      metadata: {
        origin: 'https://app.example.com',
        rpID: 'app.example.com',
        session_id: '0_session_existing',
        display_name: 'Work laptop',
        authenticator_type: 'platform',
      },
    });
    const { directPasskeyRegisterFinishHandler } = await import('../direct-auth');

    const response = await directPasskeyRegisterFinishHandler(
      createContext({
        challenge_id: 'register_challenge',
        credential: {
          id: 'registered-credential',
          rawId: 'registered-credential',
          response: {
            transports: ['internal'],
          },
          type: 'public-key',
        },
        device_name: 'Work laptop',
      }) as never
    );
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(mocks.verifyRegistrationResponse).toHaveBeenCalledWith(
      expect.objectContaining({ requireUserVerification: true })
    );
    expect(body).toMatchObject({
      credential_id: expect.any(String) as unknown,
      public_key: Buffer.from([6, 5, 4, 3]).toString('base64'),
      authenticator_type: 'platform',
      transports: ['internal'],
    });
    expect(mocks.passkey.create).toHaveBeenCalledWith(
      expect.objectContaining({
        user_id: 'user_existing',
        device_name: 'Work laptop',
        transports: ['internal'],
        aaguid: '08987058-cadc-4b81-b6e1-30de50dcbe96',
      })
    );
    expect(mocks.challengeStore.deleteChallengeRpc).toHaveBeenCalledWith(
      'direct_passkey_register_map:register_challenge'
    );
  });

  it('refuses passkey signup with a recently deleted address as with an address in use', async () => {
    mocks.userPII.findByTenantAndEmail.mockResolvedValue(null);
    const { directPasskeySignupStartHandler } = await import('../direct-auth');
    registrationCheck.override = 'blocked';
    let response: Response;
    try {
      response = await directPasskeySignupStartHandler(
        createContext(
          {
            client_id: 'web-client',
            email: 'deleted@example.com',
            code_challenge: 'signup-pkce-challenge',
            code_challenge_method: 'S256',
            channel: 'browser',
          },
          webHeaders()
        ) as never
      );
    } finally {
      registrationCheck.override = null;
    }

    expect(response.status).toBe(409);
    expect(mocks.userCore.createUser).not.toHaveBeenCalled();
    expect(mocks.generateRegistrationOptions).not.toHaveBeenCalled();
  });

  describe('a sign-up held to the tenant’s registration Flow', () => {
    /** The tenant's own published registration Flow, with this policy on its registration step. */
    const withTenantFlow = (policy: Record<string, unknown>) => {
      const runtime = {
        ui: {
          steps: [
            {
              id: 'register',
              component: 'registration_method_selector',
              config: { registration_policy: policy },
            },
          ],
        },
      };
      const earlier = mocks.coreAdapter.queryOne.getMockImplementation();
      mocks.coreAdapter.queryOne.mockImplementation(async (sql: string, params?: unknown[]) =>
        String(sql).includes('FROM flow_assignments')
          ? { runtime_snapshot_json: JSON.stringify(runtime) }
          : earlier
            ? ((await earlier(sql, params)) as unknown)
            : null
      );
    };
    const signUp = async (email: string) => {
      const { directPasskeySignupStartHandler } = await import('../direct-auth');
      return directPasskeySignupStartHandler(
        createContext(
          {
            client_id: 'web-client',
            email,
            code_challenge: 'signup-pkce-challenge',
            code_challenge_method: 'S256',
            channel: 'browser',
          },
          webHeaders()
        ) as never
      );
    };

    it('refuses an address outside its domains, by passkey and by email code alike', async () => {
      withTenantFlow({
        eligibility: 'domain',
        allowed_domains: ['example.com'],
        denied_response: 'reason',
      });
      const refused = await signUp('someone@elsewhere.test');
      expect(refused.status).toBe(403);
      expect(JSON.stringify(await refused.json())).toContain('email_domain_not_allowed');
      expect(mocks.generateRegistrationOptions).not.toHaveBeenCalled();

      const { directEmailCodeSendHandler } = await import('../direct-auth');
      const sent = await directEmailCodeSendHandler(
        enableEmailOtp(
          createContext(
            {
              client_id: 'web-client',
              email: 'someone@elsewhere.test',
              code_challenge: 'email-pkce-challenge',
              code_challenge_method: 'S256',
              channel: 'browser',
            },
            webHeaders()
          )
        ) as never
      );
      // The usual answer (a refusal here would tell a new address from one with an account),
      // and nothing made or sent.
      expect(sent.status).toBe(200);
      expect(mocks.userCore.createUser).not.toHaveBeenCalled();
      expect(
        mocks.challengeStore.storeChallengeRpc.mock.calls.filter(
          ([request]) => (request as { type?: string }).type === 'direct_email_code'
        )
      ).toEqual([]);
    });

    it('refuses a passkey sign-up that carries no address where the Flow lists domains', async () => {
      // The runtime goes past a sign-up email check for an account with no address, which relies on
      // this: a Flow that only takes some domains never makes an address-less account.
      withTenantFlow({
        eligibility: 'domain',
        allowed_domains: ['example.com'],
        denied_response: 'reason',
      });
      const { directPasskeySignupStartHandler } = await import('../direct-auth');
      const refused = await directPasskeySignupStartHandler(
        createContext(
          {
            client_id: 'web-client',
            code_challenge: 'signup-pkce-challenge',
            code_challenge_method: 'S256',
            channel: 'browser',
          },
          webHeaders()
        ) as never
      );
      expect(refused.status).toBe(403);
      expect(JSON.stringify(await refused.json())).toContain('email_domain_not_allowed');
      expect(mocks.generateRegistrationOptions).not.toHaveBeenCalled();
      expect(mocks.userCore.createUser).not.toHaveBeenCalled();
    });

    it('answers one refusal for every reason when it says none', async () => {
      withTenantFlow({ eligibility: 'domain', allowed_domains: ['example.com'] });
      const refused = await signUp('someone@elsewhere.test');
      const body = JSON.stringify(await refused.json());
      expect(body).toContain('signup_not_allowed');
      expect(body).not.toContain('email_domain_not_allowed');
    });

    it('tells the owner of an address in use by email, and refuses as for any other reason', async () => {
      withTenantFlow({ duplicate: 'mail' });
      mocks.userPII.findByTenantAndEmail.mockResolvedValue({
        id: 'user_existing',
        email: 'existing@example.com',
        name: 'Existing User',
      });
      const refused = await signUp('existing@example.com');
      expect(refused.status).toBe(403);
      expect(JSON.stringify(await refused.json())).toContain('signup_not_allowed');
      expect(mocks.emailNotifier.send).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'existing@example.com',
          subject: 'You already have an account',
        })
      );
      expect(mocks.generateRegistrationOptions).not.toHaveBeenCalled();
    });
  });

  it('sends nothing to a recently deleted address, with the usual reply', async () => {
    const { directEmailCodeSendHandler } = await import('../direct-auth');
    const send = (email: string) =>
      directEmailCodeSendHandler(
        enableEmailOtp(
          createContext(
            {
              client_id: 'web-client',
              email,
              code_challenge: 'email-pkce-challenge',
              code_challenge_method: 'S256',
              channel: 'browser',
            },
            webHeaders()
          )
        ) as never
      );
    const sent = (await (await send('new@example.com')).json()) as Record<string, unknown>;
    mocks.challengeStore.storeChallengeRpc.mockClear();
    mocks.userCore.createUser.mockClear();

    registrationCheck.override = 'blocked';
    let refused: Record<string, unknown>;
    try {
      refused = (await (await send('deleted@example.com')).json()) as Record<string, unknown>;
    } finally {
      registrationCheck.override = null;
    }

    expect(Object.keys(refused).sort()).toEqual(Object.keys(sent).sort());
    expect(refused.expires_in).toBe(sent.expires_in);
    expect(mocks.userCore.createUser).not.toHaveBeenCalled();
    expect(
      mocks.challengeStore.storeChallengeRpc.mock.calls.filter(
        ([request]) => (request as { type?: string }).type === 'direct_email_code'
      )
    ).toHaveLength(0);
  });

  it("uses the tenant's email code lifetime, for a code sent and for a send that sends nothing", async () => {
    const { directEmailCodeSendHandler } = await import('../direct-auth');
    const lifetime = {
      'settings:tenant:tenant_test:credentials': JSON.stringify({
        'credentials.email_code_ttl': 600,
      }),
    };
    const send = (email: string, overrides: Record<string, boolean | string> = {}) =>
      directEmailCodeSendHandler(
        enableEmailOtp(
          createContext(
            {
              client_id: 'web-client',
              email,
              code_challenge: 'email-pkce-challenge',
              code_challenge_method: 'S256',
              channel: 'browser',
            },
            webHeaders()
          ),
          lifetime,
          overrides
        ) as never
      );

    const sent = (await (await send('new@example.com')).json()) as Record<string, unknown>;
    expect(sent).toMatchObject({ expires_in: 600 });
    expect(mocks.challengeStore.storeChallengeRpc).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'direct_email_code', ttl: 600 })
    );

    // Signing up by email turned off: nothing is sent, and the answer looks the same.
    const suppressed = (await (
      await send('other@example.com', { 'authentication-methods.email_otp.signup_enabled': false })
    ).json()) as Record<string, unknown>;
    expect(suppressed).toMatchObject({ expires_in: 600 });
    expect(
      mocks.challengeStore.storeChallengeRpc.mock.calls.filter(
        ([request]) => (request as { type?: string }).type === 'direct_email_code'
      )
    ).toHaveLength(1);
  });

  it('gives no lifetime to a code whose sign-in challenge is gone by the time it is sent', async () => {
    mocks.challengeStore.getChallengeRpc
      .mockResolvedValueOnce({
        tenantId: 'tenant_test',
        type: 'login',
        challenge: 'login_challenge',
        expiresAt: Date.now() + 120_000,
      })
      .mockResolvedValueOnce(null);
    const { directEmailCodeSendHandler } = await import('../direct-auth');

    const response = await directEmailCodeSendHandler(
      enableEmailOtp(
        createContext(
          {
            client_id: 'web-client',
            email: 'new@example.com',
            code_challenge: 'email-pkce-challenge',
            code_challenge_method: 'S256',
            channel: 'browser',
            authorization_challenge_id: 'login_challenge',
          },
          webHeaders()
        )
      ) as never
    );

    expect(((await response.json()) as { expires_in: number }).expires_in).toBe(1);
  });

  it('never lets a code outlast the sign-in challenge it continues', async () => {
    mocks.challengeStore.getChallengeRpc.mockResolvedValue({
      tenantId: 'tenant_test',
      type: 'login',
      challenge: 'login_challenge',
      expiresAt: Date.now() + 120_000,
    });
    const { directEmailCodeSendHandler } = await import('../direct-auth');

    const response = await directEmailCodeSendHandler(
      enableEmailOtp(
        createContext(
          {
            client_id: 'web-client',
            email: 'new@example.com',
            code_challenge: 'email-pkce-challenge',
            code_challenge_method: 'S256',
            channel: 'browser',
            authorization_challenge_id: 'login_challenge',
          },
          webHeaders()
        ),
        {
          'settings:tenant:tenant_test:credentials': JSON.stringify({
            'credentials.email_code_ttl': 600,
          }),
        }
      ) as never
    );
    const body = (await response.json()) as { expires_in: number };

    expect(body.expires_in).toBeGreaterThan(110);
    expect(body.expires_in).toBeLessThanOrEqual(120);
    // The store also ends it with the challenge, however long storing takes.
    expect(mocks.challengeStore.storeChallengeRpc).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'direct_email_code',
        ttl: body.expires_in,
        notAfterMs: expect.any(Number) as unknown,
      })
    );
  });

  it.each([
    [
      "the tenant's email send limit",
      { 'rate_limit.email_max_requests': 6, 'rate_limit.email_window': 1800 },
      { windowSeconds: 1800, maxRequests: 6 },
    ],
    [
      'the default limit for a value out of range',
      { 'rate_limit.email_max_requests': 50, 'rate_limit.email_window': 10 },
      { windowSeconds: 900, maxRequests: 3 },
    ],
  ])('counts email code sends against %s', async (_label, saved, expected) => {
    const { directEmailCodeSendHandler } = await import('../direct-auth');
    mocks.rateLimiter.incrementRpc.mockResolvedValueOnce({ allowed: false, retryAfter: 60 });

    const response = await directEmailCodeSendHandler(
      enableEmailOtp(
        createContext(
          {
            client_id: 'web-client',
            email: 'new@example.com',
            code_challenge: 'email-pkce-challenge',
            code_challenge_method: 'S256',
            channel: 'browser',
          },
          webHeaders()
        ),
        { 'settings:tenant:tenant_test:rate-limit': JSON.stringify(saved) }
      ) as never
    );

    expect(response.status).toBe(429);
    expect(mocks.rateLimiter.incrementRpc).toHaveBeenCalledWith(
      'direct_email_code:new@example.com',
      expected
    );
  });

  describe('a sign-in Flow that guides an address without an account', () => {
    const loginRuntime = (config: Record<string, unknown>) =>
      JSON.stringify({
        ui: { steps: [{ id: 'signin', component: 'authentication_method_selector', config }] },
      });
    /** The interaction the send names (a sign-in Flow's), and the tenant's registration Flow. */
    const serve = (options: {
      signInConfig?: Record<string, unknown>;
      kind?: string;
      state?: string;
      registrationFlow?: boolean;
    }) => {
      const earlier = mocks.coreAdapter.queryOne.getMockImplementation();
      mocks.coreAdapter.queryOne.mockImplementation(async (sql: string, params?: unknown[]) => {
        const text = String(sql);
        if (text.includes('FROM flow_interactions i')) {
          return {
            runtime_snapshot_json: loginRuntime(options.signInConfig ?? {}),
            kind: options.kind ?? 'login',
            state: options.state ?? 'active',
            expires_at: Math.floor(Date.now() / 1000) + 600,
            context_json: null,
            client_id: 'rp-client',
            saml_sp_id: null,
          };
        }
        if (
          text.includes('SELECT flow_id, flow_version_id, state, expires_at FROM flow_interactions')
        ) {
          return null;
        }
        if (text.includes('FROM flow_assignments')) {
          return options.registrationFlow
            ? {
                runtime_snapshot_json: JSON.stringify({
                  flow_kind: 'registration',
                  ui: {
                    steps: [{ id: 'reg', component: 'registration_method_selector', config: {} }],
                  },
                }),
              }
            : null;
        }
        return earlier ? ((await earlier(text, params)) as unknown) : null;
      });
    };
    const send = async (
      email: string,
      extra: Record<string, unknown> = {},
      kv: Record<string, string> = {}
    ) => {
      const { directEmailCodeSendHandler } = await import('../direct-auth');
      return directEmailCodeSendHandler(
        enableEmailOtp(
          createContext(
            {
              client_id: 'web-client',
              email,
              code_challenge: 'email-pkce-challenge',
              code_challenge_method: 'S256',
              channel: 'browser',
              runtime_interaction_id: 'interaction_1',
              ...extra,
            },
            webHeaders()
          ),
          kv
        ) as never
      );
    };
    const sentCodes = () =>
      mocks.challengeStore.storeChallengeRpc.mock.calls.filter(
        ([request]) => (request as { type?: string }).type === 'direct_email_code'
      );

    it('answers account_not_found for an unknown address, creating and sending nothing', async () => {
      serve({ signInConfig: { unregistered_signin: 'guide' } });
      const response = await send('new@example.com');
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({
        error: 'account_not_found',
        error_description: 'No account uses this address',
        sign_up_available: false,
      });
      expect(mocks.userCore.createUser).not.toHaveBeenCalled();
      expect(sentCodes()).toEqual([]);
      expect(mocks.emailNotifier.send).not.toHaveBeenCalled();
    });

    it('counts the send limit before it answers', async () => {
      serve({ signInConfig: { unregistered_signin: 'guide' } });
      mocks.rateLimiter.incrementRpc.mockResolvedValueOnce({ allowed: false, retryAfter: 60 });
      const response = await send('new@example.com');
      expect(response.status).toBe(429);
      expect(mocks.rateLimiter.incrementRpc).toHaveBeenCalledWith(
        'direct_email_code:new@example.com',
        expect.anything()
      );
    });

    it('says a sign-up is available only with a tenant registration Flow and the switch link on', async () => {
      serve({ signInConfig: { unregistered_signin: 'guide' }, registrationFlow: true });
      expect(await (await send('new@example.com')).json()).toMatchObject({
        sign_up_available: true,
      });
      expect(
        await (
          await send(
            'new@example.com',
            {},
            {
              'settings:tenant:tenant_test:login-ui': JSON.stringify({
                'login-ui.auth_switch_link_enabled': false,
              }),
            }
          )
        ).json()
      ).toMatchObject({ sign_up_available: false });
    });

    it('keeps private RP login replies without registering an unknown address', async () => {
      serve({ signInConfig: { unregistered_signin: 'generic' } });
      const generic = await send('new@example.com');
      expect(generic.status).toBe(200);
      expect(mocks.userCore.createUser).not.toHaveBeenCalled();

      vi.clearAllMocks();
      serve({ signInConfig: { unregistered_signin: 'guide' }, state: 'completed' });
      mocks.rateLimiter.incrementRpc.mockResolvedValue({ allowed: true });
      expect((await send('other@example.com')).status).toBe(200);

      vi.clearAllMocks();
      serve({ signInConfig: { unregistered_signin: 'guide' }, kind: 'registration' });
      mocks.rateLimiter.incrementRpc.mockResolvedValue({ allowed: true });
      expect((await send('third@example.com')).status).toBe(200);
    });

    it('does not guide a send that fails human verification, answering as without a guide', async () => {
      serve({ signInConfig: { unregistered_signin: 'guide' } });
      mocks.verifyHumanVerificationForAction.mockResolvedValueOnce(
        new Response('{}', { status: 403 })
      );
      const response = await send('new@example.com');
      // The usual accepted answer: nothing made, nothing sent, no guide.
      expect(response.status).toBe(200);
      expect(await response.clone().text()).not.toContain('account_not_found');
      expect(mocks.userCore.createUser).not.toHaveBeenCalled();
      expect(sentCodes()).toEqual([]);
    });

    it('holds a guided send to the login human verification, whatever screen the caller declares', async () => {
      serve({ signInConfig: { unregistered_signin: 'guide' } });
      const { directEmailCodeSendHandler } = await import('../direct-auth');
      const sendDeclaring = (token?: string) =>
        directEmailCodeSendHandler(
          enableEmailOtp(
            createContext(
              {
                client_id: 'web-client',
                email: 'new@example.com',
                code_challenge: 'email-pkce-challenge',
                code_challenge_method: 'S256',
                channel: 'browser',
                runtime_interaction_id: 'interaction_1',
                ...(token ? { human_verification_response: token } : {}),
              },
              { ...webHeaders(), 'X-Authrim-Human-Verification-Action': 'signup' }
            ),
            {},
            {
              'authentication-methods.human_verification.provider': 'turnstile',
              'authentication-methods.human_verification.login_enabled': true,
              'authentication-methods.human_verification.signup_enabled': false,
            }
          ) as never
        );
      // The sign-up screen asks for no token, but sign-in does: no guide, and no sign-up.
      const without = await sendDeclaring();
      expect(without.status).toBe(200);
      expect(await without.clone().text()).not.toContain('account_not_found');
      expect(mocks.userCore.createUser).not.toHaveBeenCalled();
      expect(sentCodes()).toEqual([]);
      // With a token the guide is given.
      expect((await sendDeclaring('token')).status).toBe(404);
    });

    it('never signs an address up from a guided sign-in, even where only sign-up is enabled', async () => {
      serve({ signInConfig: { unregistered_signin: 'guide' } });
      const { directEmailCodeSendHandler } = await import('../direct-auth');
      const response = await directEmailCodeSendHandler(
        enableEmailOtp(
          createContext(
            {
              client_id: 'web-client',
              email: 'new@example.com',
              code_challenge: 'email-pkce-challenge',
              code_challenge_method: 'S256',
              channel: 'browser',
              runtime_interaction_id: 'interaction_1',
            },
            webHeaders()
          ),
          {},
          {
            'authentication-methods.email_otp.login_enabled': false,
            'authentication-methods.email_otp.signup_enabled': true,
          }
        ) as never
      );
      expect(response.status).toBe(200);
      expect(await response.clone().text()).not.toContain('account_not_found');
      expect(mocks.userCore.createUser).not.toHaveBeenCalled();
      expect(sentCodes()).toEqual([]);
      expect(mocks.emailNotifier.send).not.toHaveBeenCalled();
    });

    it('does not guide a send when the email code is not enabled for sign-in', async () => {
      serve({ signInConfig: { unregistered_signin: 'guide' } });
      const { directEmailCodeSendHandler } = await import('../direct-auth');
      const response = await directEmailCodeSendHandler(
        enableEmailOtp(
          createContext(
            {
              client_id: 'web-client',
              email: 'new@example.com',
              code_challenge: 'email-pkce-challenge',
              code_challenge_method: 'S256',
              channel: 'browser',
              runtime_interaction_id: 'interaction_1',
            },
            webHeaders()
          ),
          {},
          {
            'authentication-methods.email_otp.login_enabled': false,
            'authentication-methods.email_otp.signup_enabled': false,
          }
        ) as never
      );
      expect(response.status).toBe(200);
      expect(await response.clone().text()).not.toContain('account_not_found');
      expect(mocks.userCore.createUser).not.toHaveBeenCalled();
      expect(sentCodes()).toEqual([]);
    });

    it('still sends a code to an address that has an account', async () => {
      serve({ signInConfig: { unregistered_signin: 'guide' } });
      mocks.userPII.findByTenantAndEmail.mockResolvedValue({
        id: 'user_existing',
        email: 'existing@example.com',
        name: 'Existing User',
      });
      const response = await send('existing@example.com');
      expect(response.status).toBe(200);
      expect(mocks.userCore.createUser).not.toHaveBeenCalled();
    });

    it('does not guide an invitation sign-up', async () => {
      serve({ signInConfig: { unregistered_signin: 'guide' } });
      const response = await send('new@example.com', { invite_token: 'unknown-token' });
      // Refused by the invitation check before the lookup, not guided.
      expect(await response.clone().text()).not.toContain('account_not_found');
    });
  });

  it('sends an email code for a new user and stores a hashed one-time challenge', async () => {
    const { directEmailCodeSendHandler } = await import('../direct-auth');

    const response = await directEmailCodeSendHandler(
      enableEmailOtp(
        createContext(
          {
            client_id: 'web-client',
            email: 'new@example.com',
            code_challenge: 'email-pkce-challenge',
            code_challenge_method: 'S256',
            channel: 'browser',
            scope: 'openid email',
          },
          webHeaders()
        )
      ) as never
    );
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      attempt_id: expect.any(String) as unknown,
      expires_in: 300,
      masked_email: 'n***w@example.com',
    });
    expect(body).not.toHaveProperty('_dev_code');
    expect(mocks.rateLimiter.incrementRpc).toHaveBeenCalledWith(
      'direct_email_code:new@example.com',
      {
        windowSeconds: 900,
        maxRequests: 3,
      }
    );
    expect(mocks.hashEmailCode).toHaveBeenCalledWith(
      '123456',
      'new@example.com',
      expect.any(String),
      expect.any(Number),
      'otp-test-secret'
    );
    expect(mocks.challengeStore.storeChallengeRpc).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'direct_email_code',
        userId: 'user_new',
        challenge: 'hashed-email-code',
        email: 'new@example.com',
        metadata: expect.objectContaining({
          client_id: 'web-client',
          channel: 'browser',
          code_challenge: 'email-pkce-challenge',
          email_hash: 'hashed-email',
        }) as unknown,
      })
    );
  });

  const emailSendBody = (extra: Record<string, unknown> = {}) => ({
    client_id: 'web-client',
    email: 'same@example.com',
    code_challenge: 'email-pkce-challenge',
    code_challenge_method: 'S256',
    channel: 'browser',
    scope: 'openid email',
    ...extra,
  });
  const reauthChallenge = (userId: string) => ({
    id: 'reauth_challenge',
    tenantId: 'tenant_test',
    type: 'reauth',
    userId,
    challenge: 'reauth_challenge',
  });
  const storedEmailCodes = () =>
    mocks.challengeStore.storeChallengeRpc.mock.calls.filter(
      ([request]) => (request as { type?: string }).type === 'direct_email_code'
    );

  it('sends a re-authentication code only to the user the challenge names', async () => {
    mocks.userPII.findByTenantAndEmail.mockResolvedValue({
      id: 'user_existing',
      email: 'same@example.com',
      name: 'Existing User',
    });
    mocks.challengeStore.getChallengeRpc.mockResolvedValue(reauthChallenge('user_existing'));
    const { directEmailCodeSendHandler } = await import('../direct-auth');

    const response = await directEmailCodeSendHandler(
      enableEmailOtp(
        createContext(
          emailSendBody({ authorization_challenge_id: 'reauth_challenge' }),
          webHeaders()
        )
      ) as never
    );

    expect(response.status).toBe(200);
    expect(storedEmailCodes()).toHaveLength(1);
    expect(storedEmailCodes()[0][0]).toMatchObject({
      metadata: expect.objectContaining({
        usage: 'reauth',
        reauth_user_id: 'user_existing',
      }) as unknown,
    });
  });

  it.each([
    ['the challenge of a SAML request', 'user_existing', 1],
    ['the challenge of a SAML request of someone else', 'user_other', 0],
  ])('starts the email code of %s only for the user it names', async (_name, userId, sent) => {
    mocks.userPII.findByTenantAndEmail.mockResolvedValue({
      id: 'user_existing',
      email: 'same@example.com',
      name: 'Existing User',
    });
    mocks.challengeStore.getChallengeRpc.mockResolvedValue({
      id: 'reauth_challenge',
      tenantId: 'tenant_test',
      type: 'reauth',
      userId,
      challenge: 'reauth_challenge',
      metadata: {
        protocol: 'saml',
        saml_request_id: '_request-1',
        saml_sp_entity_id: 'https://sp.example.test/entity',
        tenant_id: 'tenant_test',
        sessionUserId: userId,
        reauth_issued_at: 1_000,
      },
    });
    const { directEmailCodeSendHandler } = await import('../direct-auth');

    const response = await directEmailCodeSendHandler(
      enableEmailOtp(
        createContext(
          emailSendBody({ authorization_challenge_id: 'reauth_challenge' }),
          webHeaders()
        )
      ) as never
    );

    // Answered the same either way; a code is stored (and sent) only for the user named.
    expect(response.status).toBe(200);
    expect(storedEmailCodes()).toHaveLength(sent);
  });

  it('answers but sends nothing for a re-authentication challenge naming someone else', async () => {
    mocks.userPII.findByTenantAndEmail.mockResolvedValue({
      id: 'user_existing',
      email: 'same@example.com',
      name: 'Existing User',
    });
    mocks.challengeStore.getChallengeRpc.mockResolvedValue(reauthChallenge('user_other'));
    const { directEmailCodeSendHandler } = await import('../direct-auth');

    const response = await directEmailCodeSendHandler(
      enableEmailOtp(
        createContext(
          emailSendBody({ authorization_challenge_id: 'reauth_challenge' }),
          webHeaders()
        ),
        {},
        { 'authentication-methods.email_otp.login_enabled': false }
      ) as never
    );

    expect(response.status).toBe(200);
    expect(storedEmailCodes()).toHaveLength(0);
    expect(mocks.emailNotifier.send).not.toHaveBeenCalled();
    // Nothing else about the address is looked at, human verification included.
    expect(mocks.verifyHumanVerificationForAction).not.toHaveBeenCalled();
  });

  it('judges a new address as a sign-up whatever challenge it comes with', async () => {
    mocks.challengeStore.getChallengeRpc.mockResolvedValue({
      id: 'login_challenge',
      tenantId: 'tenant_test',
      type: 'login',
      challenge: 'login_challenge',
    });
    const { directEmailCodeSendHandler } = await import('../direct-auth');

    const response = await directEmailCodeSendHandler(
      enableEmailOtp(
        createContext(
          emailSendBody({
            email: 'brand-new@example.com',
            authorization_challenge_id: 'login_challenge',
          }),
          webHeaders()
        ),
        {},
        { 'authentication-methods.email_otp.signup_enabled': false }
      ) as never
    );

    expect(response.status).toBe(200);
    expect(storedEmailCodes()).toHaveLength(0);
  });

  it('keeps the accepted response indistinguishable when delivery fails or the account is absent', async () => {
    mocks.userPII.findByTenantAndEmail.mockResolvedValueOnce({
      id: 'user_existing',
      email: 'same@example.com',
      name: 'Existing User',
    });
    mocks.emailNotifier.send.mockResolvedValueOnce({ success: false });
    const { directEmailCodeSendHandler } = await import('../direct-auth');
    const request = () =>
      enableEmailOtp(
        createContext(
          {
            client_id: 'web-client',
            email: 'same@example.com',
            code_challenge: 'email-pkce-challenge',
            code_challenge_method: 'S256',
            channel: 'browser',
          },
          webHeaders()
        ),
        {},
        { 'authentication-methods.email_otp.signup_enabled': false }
      );

    const deliveryFailureResponse = await directEmailCodeSendHandler(request() as never);
    const deliveryFailureBody = (await deliveryFailureResponse.json()) as Record<string, unknown>;

    mocks.userPII.findByTenantAndEmail.mockResolvedValueOnce(null);
    const absentAccountResponse = await directEmailCodeSendHandler(request() as never);
    const absentAccountBody = (await absentAccountResponse.json()) as Record<string, unknown>;

    expect(deliveryFailureResponse.status).toBe(200);
    expect(absentAccountResponse.status).toBe(200);
    expect(deliveryFailureBody).toMatchObject({
      attempt_id: expect.any(String) as unknown,
      expires_in: 300,
      masked_email: 's***e@example.com',
    });
    expect(absentAccountBody).toMatchObject({
      attempt_id: expect.any(String) as unknown,
      expires_in: 300,
      masked_email: 's***e@example.com',
    });
    expect(Object.keys(deliveryFailureBody).sort()).toEqual(Object.keys(absentAccountBody).sort());
    expect(mocks.challengeStore.deleteChallengeRpc).toHaveBeenCalledWith(
      expect.stringMatching(/^direct_email_code:/)
    );
  });

  it.each(['account_creation_previous_account_deleting', 'account_creation_generations_exhausted'])(
    'answers a refused account (%s) as a send, sending nothing',
    async (code) => {
      mocks.resolveOtpAccountCoreDataContextByIdentifierFromHono.mockRejectedValueOnce(
        new Error('account_data_route_not_found')
      );
      mocks.provisionTenantD1EmailAccount.mockRejectedValueOnce(new Error(code));
      const context = enableEmailOtp(
        createContext(
          {
            client_id: 'web-client',
            email: 'new@example.com',
            code_challenge: 'email-pkce-challenge',
            code_challenge_method: 'S256',
            channel: 'browser',
          },
          webHeaders()
        )
      );
      context.get = vi.fn((key: string) => {
        if (key === 'tenantId') return 'tenant_test';
        if (key === 'tenantMetadataContext') {
          return { tenantId: 'tenant_test', route: { allocationScope: 'tenant_exclusive' } };
        }
        return undefined;
      }) as never;
      const { directEmailCodeSendHandler } = await import('../direct-auth');

      const response = await directEmailCodeSendHandler(context as never);

      // The shape and status of any accepted send: nothing tells what became of the address.
      expect(response.status).toBe(200);
      const body = await response.json<Record<string, unknown>>();
      expect(Object.keys(body).sort()).toEqual(['attempt_id', 'expires_in', 'masked_email']);
      expect(mocks.emailNotifier.send).not.toHaveBeenCalled();
    }
  );

  it('returns 202 without sending an OTP while a tenant-D1 account route is pending', async () => {
    mocks.resolveOtpAccountCoreDataContextByIdentifierFromHono.mockRejectedValueOnce(
      new Error('account_data_route_not_found')
    );
    mocks.provisionTenantD1EmailAccount.mockResolvedValueOnce({
      status: 'pending',
      response: Response.json(
        {
          status: 'provisioning',
          provisioning_token: 'A'.repeat(43),
          status_endpoint: '/api/v1/auth/account-provisioning/status',
          retry_after_ms: 500,
        },
        { status: 202 }
      ),
    });
    const context = enableEmailOtp(
      createContext(
        {
          client_id: 'web-client',
          email: 'new@example.com',
          code_challenge: 'email-pkce-challenge',
          code_challenge_method: 'S256',
          channel: 'browser',
        },
        webHeaders()
      )
    );
    context.get = vi.fn((key: string) => {
      if (key === 'tenantId') return 'tenant_test';
      if (key === 'tenantMetadataContext') {
        return { tenantId: 'tenant_test', route: { allocationScope: 'tenant_exclusive' } };
      }
      return undefined;
    }) as never;
    const { directEmailCodeSendHandler } = await import('../direct-auth');

    const response = await directEmailCodeSendHandler(context as never);
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ status: 'provisioning' });
    expect(mocks.provisionTenantD1EmailAccount).toHaveBeenCalledWith(
      context,
      expect.objectContaining({
        tenantId: 'tenant_test',
        candidateUserId: 'user_new',
        flow: 'email_code',
        email: 'new@example.com',
        runtimeUser: expect.objectContaining({
          sourceRef: 'auth:email_code',
          sensitiveValues: expect.objectContaining({ email: 'new@example.com' }) as unknown,
        }) as unknown,
      })
    );
    // No code yet: only the record that resumes this send, as the sign-up it is.
    expect(mocks.challengeStore.storeChallengeRpc).toHaveBeenCalledTimes(1);
    expect(mocks.challengeStore.storeChallengeRpc).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'direct_email_send_resume',
        ttl: 300,
        metadata: { usage: 'signup' },
      })
    );
    expect(mocks.emailNotifier.send).not.toHaveBeenCalled();
  });

  it('resumes a provisioned send as the sign-up it was, without asking its proof again', async () => {
    storeSendResumeRecords();
    mocks.userPII.findByTenantAndEmail.mockResolvedValue({
      id: 'user_existing',
      email: 'user@example.com',
    });
    const { directEmailCodeSendHandler } = await import('../direct-auth');

    const response = await directEmailCodeSendHandler(
      enableEmailOtp(
        createContext(
          {
            client_id: 'web-client',
            email: 'user@example.com',
            code_challenge: 'email-pkce-challenge',
            code_challenge_method: 'S256',
            channel: 'browser',
            human_verification_response: 'spent-token',
          },
          { ...webHeaders(), 'X-Authrim-Human-Verification-Action': 'signup' }
        )
      ) as never
    );

    expect(response.status).toBe(200);
    // Its single-use token was spent when it was first sent.
    expect(mocks.verifyHumanVerificationForAction).not.toHaveBeenCalled();
    expect(mocks.emailNotifier.send).toHaveBeenCalled();
    // The code is issued for what the send was: the sign-up.
    expect(mocks.challengeStore.storeChallengeRpc).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'direct_email_code',
        metadata: expect.objectContaining({ usage: 'signup' }) as unknown,
      })
    );
  });

  it("checks a resumed sign-up's attributes again and keeps them with its code", async () => {
    storeSendResumeRecords();
    mocks.userPII.findByTenantAndEmail.mockResolvedValue({
      id: 'user_existing',
      email: 'user@example.com',
    });
    mocks.validateRegistrationFieldSubmissionFromEnv.mockResolvedValueOnce({
      ok: true,
      values: { company: 'Acme' },
    });
    const { directEmailCodeSendHandler } = await import('../direct-auth');
    const send = () =>
      directEmailCodeSendHandler(
        enableEmailOtp(
          createContext(
            {
              client_id: 'web-client',
              email: 'user@example.com',
              code_challenge: 'email-pkce-challenge',
              code_challenge_method: 'S256',
              channel: 'browser',
              custom_fields: { company: 'Acme' },
            },
            { ...webHeaders(), 'X-Authrim-Human-Verification-Action': 'signup' }
          )
        ) as never
      );

    expect((await send()).status).toBe(200);
    expect(mocks.checkSignUpScreen.mock.calls.at(-1)?.[2]).toMatchObject({
      customFields: { company: 'Acme' },
    });
    const issued = mocks.challengeStore.storeChallengeRpc.mock.calls
      .map(([request]) => request as { type?: string; metadata?: Record<string, unknown> })
      .find((request) => request.type === 'direct_email_code');
    expect(issued?.metadata?.custom_fields).toEqual({ company: 'Acme' });

    // Attributes the screen does not ask for: nothing sent, answered as usual.
    mocks.emailNotifier.send.mockClear();
    mocks.checkSignUpScreen.mockResolvedValueOnce({
      ok: false,
      reason: 'unknown_field',
      field: 'role',
    });
    expect((await send()).status).toBe(200);
    expect(mocks.emailNotifier.send).not.toHaveBeenCalled();
    // The refused send left its record (used up by the send that went out only).
    expect(
      mocks.challengeStore.consumeChallengeRpc.mock.calls.filter(
        ([request]) => (request as { type?: string })?.type === 'direct_email_send_resume'
      )
    ).toHaveLength(1);
  });

  it("resumes a lite tenant's provisioned send only behind a fresh proof, using the record then", async () => {
    mocks.readLiteMode.mockResolvedValue('always');
    mocks.userPII.findByTenantAndEmail.mockResolvedValue({
      id: 'user_existing',
      email: 'user@example.com',
    });
    const record = (id: string) => ({
      id,
      tenantId: 'tenant_test',
      type: 'direct_email_send_resume',
      challenge: id.slice('direct_email_send_resume:'.length),
      consumed: false,
      metadata: { usage: 'signup' },
    });
    mocks.challengeStore.getChallengeRpc.mockImplementation(async (id: string) =>
      id.startsWith('direct_email_send_resume:') ? record(id) : null
    );
    const resumeConsumes = () =>
      mocks.challengeStore.consumeChallengeRpc.mock.calls.filter(
        ([request]) => (request as { type?: string })?.type === 'direct_email_send_resume'
      );
    mocks.challengeStore.consumeChallengeRpc.mockImplementation(
      async (request: { type?: string }) =>
        request?.type === 'direct_email_send_resume' ? { metadata: { usage: 'signup' } } : undefined
    );
    const { directEmailCodeSendHandler } = await import('../direct-auth');
    const send = () =>
      directEmailCodeSendHandler(
        enableEmailOtp(
          createContext(
            {
              client_id: 'web-client',
              email: 'user@example.com',
              code_challenge: 'email-pkce-challenge',
              code_challenge_method: 'S256',
              channel: 'browser',
              human_verification_response: 'fresh-proof',
            },
            { ...webHeaders(), 'X-Authrim-Human-Verification-Action': 'signup' }
          )
        ) as never
      );

    // A proof refused: nothing sent, and the record is left for the next try.
    mocks.verifyHumanVerificationForAction.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'human_verification_failed' }), { status: 403 })
    );
    expect((await send()).status).toBe(200);
    expect(mocks.emailNotifier.send).not.toHaveBeenCalled();
    expect(resumeConsumes()).toHaveLength(0);

    // A proof passed: the sign-up's code goes out, and the record is used up.
    mocks.verifyHumanVerificationForAction.mockResolvedValueOnce(null);
    expect((await send()).status).toBe(200);
    expect(mocks.verifyHumanVerificationForAction.mock.calls.at(-1)?.slice(1)).toEqual([
      'signup',
      'fresh-proof',
      [],
    ]);
    expect(resumeConsumes()).toHaveLength(1);
    expect(mocks.emailNotifier.send).toHaveBeenCalledTimes(1);
    const issued = mocks.challengeStore.storeChallengeRpc.mock.calls
      .map(([request]) => request as { type?: string; metadata?: { usage?: string } })
      .find((request) => request.type === 'direct_email_code');
    expect(issued?.metadata?.usage).toBe('signup');

    // A record another send used meanwhile: nothing sent.
    mocks.verifyHumanVerificationForAction.mockResolvedValueOnce(null);
    mocks.challengeStore.consumeChallengeRpc.mockImplementation(
      async (request: { type?: string }) => {
        if (request?.type === 'direct_email_send_resume') throw new Error('Challenge consumed');
        return undefined;
      }
    );
    expect((await send()).status).toBe(200);
    expect(mocks.emailNotifier.send).toHaveBeenCalledTimes(1);
  });

  it('keys a resume record by the whole send, a screen named or not', async () => {
    mocks.userPII.findByTenantAndEmail.mockResolvedValue({
      id: 'user_existing',
      email: 'user@example.com',
    });
    mocks.challengeStore.getChallengeRpc.mockResolvedValue({
      tenantId: 'tenant_test',
      type: 'login',
      challenge: 'login_challenge',
    });
    const { directEmailCodeSendHandler } = await import('../direct-auth');
    const send = (extra: Record<string, unknown>, headers: Record<string, string> = {}) =>
      directEmailCodeSendHandler(
        enableEmailOtp(
          createContext(
            {
              client_id: 'web-client',
              email: 'user@example.com',
              code_challenge: 'email-pkce-challenge',
              code_challenge_method: 'S256',
              channel: 'browser',
              ...extra,
            },
            { ...webHeaders(), ...headers }
          )
        ) as never
      );

    await send({});
    await send({});
    await send({ authorization_challenge_id: 'login_challenge' });
    await send({}, { 'X-Authrim-Human-Verification-Action': 'login' });

    const ids = mocks.challengeStore.getChallengeRpc.mock.calls
      .map(([id]) => id as string)
      .filter((id) => id.startsWith('direct_email_send_resume:'));
    expect(ids).toHaveLength(4);
    // The same send, sent again without naming a screen, keeps its key.
    expect(ids[1]).toBe(ids[0]);
    // Another challenge or screen is another send.
    expect(new Set(ids).size).toBe(3);
  });

  it('uses the routed Core-only OTP read for an existing tenant-D1 account', async () => {
    const context = enableEmailOtp(
      createContext(
        {
          client_id: 'web-client',
          email: 'USER@example.com',
          code_challenge: 'email-pkce-challenge',
          code_challenge_method: 'S256',
          channel: 'browser',
        },
        webHeaders()
      )
    );
    context.get = vi.fn((key: string) => {
      if (key === 'tenantId') return 'tenant_test';
      if (key === 'tenantMetadataContext') {
        return { tenantId: 'tenant_test', route: { allocationScope: 'tenant_exclusive' } };
      }
      return undefined;
    }) as never;
    const { directEmailCodeSendHandler } = await import('../direct-auth');

    const response = await directEmailCodeSendHandler(context as never);

    expect(response.status).toBe(200);
    expect(mocks.resolveOtpAccountCoreDataContextByIdentifierFromHono).toHaveBeenCalledWith(
      context,
      {
        indexKind: 'email_exact',
        identifier: 'user@example.com',
        trustedEmail: 'user@example.com',
      }
    );
    expect(mocks.userCore.findById).not.toHaveBeenCalled();
    expect(mocks.userPII.findByTenantAndEmail).not.toHaveBeenCalled();
    expect(mocks.userPII.createPII).not.toHaveBeenCalled();
    expect(mocks.challengeStore.storeChallengeRpc).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user_existing',
        email: 'user@example.com',
      })
    );
  });

  it('accepts a valid email verification presentation without sending an OTP', async () => {
    mocks.userPII.findByTenantAndEmail.mockResolvedValue({
      id: 'user_existing',
      email: 'existing@example.com',
      name: 'Existing User',
    });
    const protocolMetadata = {
      interaction_id: 'interaction_1',
      expected_origin: 'https://app.example.com',
      source_step_id: 'auth:step',
      verification_step_id: 'email-verify:step',
      contract_hash: 'contract_hash',
    };
    mocks.challengeStore.getChallengeRpc.mockResolvedValue({
      challenge: 'protocol-nonce',
      tenantId: 'tenant_test',
      type: 'email_verification_protocol',
      metadata: protocolMetadata,
    });
    mocks.challengeStore.consumeChallengeRpc.mockResolvedValue({
      challenge: 'protocol-nonce',
      metadata: protocolMetadata,
    });
    mocks.verifyEmailVerificationProtocol.mockResolvedValue({
      verified: true,
      issuer: 'https://mail.example.com',
    });
    const { directEmailCodeSendHandler } = await import('../direct-auth');

    const response = await directEmailCodeSendHandler(
      enableEmailOtp(
        createContext(
          {
            client_id: 'web-client',
            email: 'existing@example.com',
            code_challenge: 'email-pkce-challenge',
            code_challenge_method: 'S256',
            channel: 'browser',
            scope: 'openid email',
            email_verification_token: 'presentation-token',
            email_verification_challenge_id: 'challenge_1',
            runtime_interaction_id: 'interaction_1',
          },
          webHeaders()
        )
      ) as never
    );
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      direct_auth_artifact: expect.any(String) as unknown,
      expires_in: 60,
      is_new_user: false,
    });
    expect(body).not.toHaveProperty('attempt_id');
    expect(mocks.verifyEmailVerificationProtocol).toHaveBeenCalledWith({
      presentationToken: 'presentation-token',
      expectedEmail: 'existing@example.com',
      expectedNonce: 'protocol-nonce',
      expectedAudience: 'https://app.example.com',
    });
    expect(mocks.challengeStore.getChallengeRpc).toHaveBeenCalledWith(
      'email_verification_protocol:challenge_1'
    );
    expect(mocks.coreAdapter.queryOne).toHaveBeenCalledWith(
      expect.stringContaining('FROM flow_interactions'),
      ['tenant_test', 'interaction_1']
    );
    expect(mocks.challengeStore.consumeChallengeRpc).toHaveBeenCalledWith({
      id: 'email_verification_protocol:challenge_1',
      tenantId: 'tenant_test',
      type: 'email_verification_protocol',
      challenge: 'protocol-nonce',
    });
    expect(mocks.challengeStore.storeChallengeRpc).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'direct_auth_code',
        metadata: expect.objectContaining({
          method: 'email_verification_protocol',
          runtime_interaction_id: 'interaction_1',
          // When the email was proven, for the session redeemed from it.
          proven_at: expect.any(Number) as unknown,
        }) as unknown,
      })
    );
    expect(mocks.generateEmailCode).not.toHaveBeenCalled();
    expect(mocks.hashEmailCode).not.toHaveBeenCalled();
    expect(mocks.emailNotifier.send).not.toHaveBeenCalled();
    expect(mocks.publishEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        type: 'auth.email_verification_protocol.succeeded',
        data: expect.objectContaining({
          userId: 'user_existing',
          method: 'email_verification_protocol',
        }) as unknown,
      })
    );
  });

  it('keeps a runtime-bound EVP request in the Flow tenant instead of email-domain routing', async () => {
    mocks.getDefaultTenantId.mockReturnValue('tenant_test');
    mocks.resolveTenantFromEmailDomain.mockResolvedValue('tenant_other');
    mocks.userPII.findByTenantAndEmail.mockResolvedValue({
      id: 'user_existing',
      email: 'existing@other.example',
      name: 'Existing User',
    });
    const protocolMetadata = {
      interaction_id: 'interaction_1',
      expected_origin: 'https://app.example.com',
      source_step_id: 'auth:step',
      verification_step_id: 'email-verify:step',
      contract_hash: 'contract_hash',
    };
    mocks.challengeStore.getChallengeRpc.mockResolvedValue({
      challenge: 'protocol-nonce',
      tenantId: 'tenant_test',
      type: 'email_verification_protocol',
      metadata: protocolMetadata,
    });
    mocks.challengeStore.consumeChallengeRpc.mockResolvedValue({
      challenge: 'protocol-nonce',
      metadata: protocolMetadata,
    });
    mocks.verifyEmailVerificationProtocol.mockResolvedValue({
      verified: true,
      issuer: 'https://mail.example.com',
    });
    const { directEmailCodeSendHandler } = await import('../direct-auth');

    const response = await directEmailCodeSendHandler(
      enableEmailOtp(
        createContext(
          {
            client_id: 'web-client',
            email: 'existing@other.example',
            code_challenge: 'email-pkce-challenge',
            code_challenge_method: 'S256',
            channel: 'browser',
            email_verification_token: 'presentation-token',
            email_verification_challenge_id: 'challenge_1',
            runtime_interaction_id: 'interaction_1',
          },
          webHeaders()
        )
      ) as never
    );
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toHaveProperty('direct_auth_artifact');
    expect(body).not.toHaveProperty('attempt_id');
    expect(mocks.resolveTenantFromEmailDomain).not.toHaveBeenCalled();
    expect(mocks.verifyEmailVerificationProtocol).toHaveBeenCalledTimes(1);
    expect(consumesOtherThanSendResume()).toHaveLength(1);
    expect(mocks.authCodeStore.storeCodeRpc).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 'tenant_test', userId: 'user_existing' })
    );
    expect(mocks.emailNotifier.send).not.toHaveBeenCalled();
  });

  it('rejects a runtime-bound invitation that would cross the Flow tenant boundary', async () => {
    mocks.findActiveInvitationByToken.mockResolvedValueOnce({
      id: 'invite_1',
      token: 'invite-token',
      tenant_id: 'tenant_other',
      invited_email: 'existing@other.example',
      role_id: null,
      org_id: null,
      max_uses: 1,
      use_count: 0,
      expires_at: Math.floor(Date.now() / 1000) + 300,
    });
    const { directEmailCodeSendHandler } = await import('../direct-auth');

    const response = await directEmailCodeSendHandler(
      enableEmailOtp(
        createContext(
          {
            client_id: 'web-client',
            email: 'existing@other.example',
            code_challenge: 'email-pkce-challenge',
            code_challenge_method: 'S256',
            channel: 'browser',
            invite_token: 'invite-token',
            email_verification_token: 'presentation-token',
            email_verification_challenge_id: 'challenge_1',
            runtime_interaction_id: 'interaction_1',
          },
          webHeaders()
        )
      ) as never
    );

    expect(response.status).toBe(400);
    expect(mocks.rateLimiter.incrementRpc).not.toHaveBeenCalled();
    expect(mocks.userPII.findByTenantAndEmail).not.toHaveBeenCalled();
    expect(mocks.verifyEmailVerificationProtocol).not.toHaveBeenCalled();
    expect(consumesOtherThanSendResume()).toHaveLength(0);
    expect(mocks.authCodeStore.storeCodeRpc).not.toHaveBeenCalled();
    expect(mocks.emailNotifier.send).not.toHaveBeenCalled();
  });

  it('falls back to OTP without consuming the challenge when EVP validation fails', async () => {
    mocks.userPII.findByTenantAndEmail.mockResolvedValue({
      id: 'user_existing',
      email: 'existing@example.com',
      name: 'Existing User',
    });
    mocks.challengeStore.getChallengeRpc.mockResolvedValue({
      challenge: 'protocol-nonce',
      tenantId: 'tenant_test',
      type: 'email_verification_protocol',
      metadata: {
        interaction_id: 'interaction_1',
        expected_origin: 'https://app.example.com',
        source_step_id: 'auth:step',
        verification_step_id: 'email-verify:step',
        contract_hash: 'contract_hash',
      },
    });
    const { directEmailCodeSendHandler } = await import('../direct-auth');

    const response = await directEmailCodeSendHandler(
      enableEmailOtp(
        createContext(
          {
            client_id: 'web-client',
            email: 'existing@example.com',
            code_challenge: 'email-pkce-challenge',
            code_challenge_method: 'S256',
            channel: 'browser',
            email_verification_token: 'invalid-presentation-token',
            email_verification_challenge_id: 'challenge_1',
            runtime_interaction_id: 'interaction_1',
          },
          webHeaders()
        )
      ) as never
    );
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      attempt_id: expect.any(String) as unknown,
      expires_in: 300,
    });
    expect(mocks.verifyEmailVerificationProtocol).toHaveBeenCalledTimes(1);
    expect(consumesOtherThanSendResume()).toHaveLength(0);
    expect(mocks.challengeStore.storeChallengeRpc).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'direct_email_code',
        metadata: expect.objectContaining({ runtime_interaction_id: 'interaction_1' }) as unknown,
      })
    );
    expect(mocks.emailNotifier.send).toHaveBeenCalledTimes(1);
  });

  it('checks the external origin before validating an EVP presentation', async () => {
    mocks.userPII.findByTenantAndEmail.mockResolvedValue({
      id: 'user_existing',
      email: 'existing@example.com',
      name: 'Existing User',
    });
    mocks.challengeStore.getChallengeRpc.mockResolvedValue({
      challenge: 'protocol-nonce',
      tenantId: 'tenant_test',
      type: 'email_verification_protocol',
      metadata: {
        interaction_id: 'interaction_1',
        expected_origin: 'https://different.example.com',
        source_step_id: 'auth:step',
        verification_step_id: 'email-verify:step',
        contract_hash: 'contract_hash',
      },
    });
    const { directEmailCodeSendHandler } = await import('../direct-auth');

    const response = await directEmailCodeSendHandler(
      enableEmailOtp(
        createContext(
          {
            client_id: 'web-client',
            email: 'existing@example.com',
            code_challenge: 'email-pkce-challenge',
            code_challenge_method: 'S256',
            channel: 'browser',
            email_verification_token: 'presentation-token',
            email_verification_challenge_id: 'challenge_1',
            runtime_interaction_id: 'interaction_1',
          },
          webHeaders()
        )
      ) as never
    );

    expect(response.status).toBe(200);
    expect(mocks.verifyEmailVerificationProtocol).not.toHaveBeenCalled();
    expect(consumesOtherThanSendResume()).toHaveLength(0);
    expect(mocks.emailNotifier.send).toHaveBeenCalledTimes(1);
  });

  it('falls back to OTP when the EVP challenge no longer matches the active Flow step', async () => {
    mocks.userPII.findByTenantAndEmail.mockResolvedValue({
      id: 'user_existing',
      email: 'existing@example.com',
      name: 'Existing User',
    });
    mocks.challengeStore.getChallengeRpc.mockResolvedValue({
      challenge: 'protocol-nonce',
      tenantId: 'tenant_test',
      type: 'email_verification_protocol',
      metadata: {
        interaction_id: 'interaction_1',
        expected_origin: 'https://app.example.com',
        source_step_id: 'auth:step',
        verification_step_id: 'email-verify:step',
        contract_hash: 'contract_hash',
      },
    });
    // The send's registration policy is read first: the interaction runs no registration Flow,
    // and the tenant has none of its own.
    mocks.coreAdapter.queryOne.mockResolvedValueOnce(null);
    mocks.coreAdapter.queryOne.mockResolvedValueOnce(null);
    // The interaction profile lookup also finds no RP login.
    mocks.coreAdapter.queryOne.mockResolvedValueOnce(null);
    mocks.coreAdapter.queryOne.mockResolvedValueOnce({
      state: 'active',
      current_step_id: 'complete:step',
      contract_hash: 'contract_hash',
      expires_at: Math.floor(Date.now() / 1000) + 300,
    });
    const { directEmailCodeSendHandler } = await import('../direct-auth');

    const response = await directEmailCodeSendHandler(
      enableEmailOtp(
        createContext(
          {
            client_id: 'web-client',
            email: 'existing@example.com',
            code_challenge: 'email-pkce-challenge',
            code_challenge_method: 'S256',
            channel: 'browser',
            email_verification_token: 'presentation-token',
            email_verification_challenge_id: 'challenge_1',
            runtime_interaction_id: 'interaction_1',
          },
          webHeaders()
        )
      ) as never
    );
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toHaveProperty('attempt_id');
    expect(mocks.verifyEmailVerificationProtocol).not.toHaveBeenCalled();
    expect(consumesOtherThanSendResume()).toHaveLength(0);
    expect(mocks.emailNotifier.send).toHaveBeenCalledTimes(1);
  });

  it('falls back to OTP when a verified EVP challenge loses the atomic consume race', async () => {
    mocks.userPII.findByTenantAndEmail.mockResolvedValue({
      id: 'user_existing',
      email: 'existing@example.com',
      name: 'Existing User',
    });
    mocks.challengeStore.getChallengeRpc.mockResolvedValue({
      challenge: 'protocol-nonce',
      tenantId: 'tenant_test',
      type: 'email_verification_protocol',
      metadata: {
        interaction_id: 'interaction_1',
        expected_origin: 'https://app.example.com',
        source_step_id: 'auth:step',
        verification_step_id: 'email-verify:step',
        contract_hash: 'contract_hash',
      },
    });
    // Another request consumed the EVP challenge first (no send to resume either).
    mocks.challengeStore.consumeChallengeRpc.mockImplementation(async () => {
      throw new Error('already consumed');
    });
    mocks.verifyEmailVerificationProtocol.mockResolvedValue({
      verified: true,
      issuer: 'https://mail.example.com',
    });
    const { directEmailCodeSendHandler } = await import('../direct-auth');

    const response = await directEmailCodeSendHandler(
      enableEmailOtp(
        createContext(
          {
            client_id: 'web-client',
            email: 'existing@example.com',
            code_challenge: 'email-pkce-challenge',
            code_challenge_method: 'S256',
            channel: 'browser',
            email_verification_token: 'presentation-token',
            email_verification_challenge_id: 'challenge_1',
            runtime_interaction_id: 'interaction_1',
          },
          webHeaders()
        )
      ) as never
    );
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toHaveProperty('attempt_id');
    expect(body).not.toHaveProperty('direct_auth_artifact');
    expect(mocks.verifyEmailVerificationProtocol).toHaveBeenCalledTimes(1);
    expect(mocks.authCodeStore.storeCodeRpc).not.toHaveBeenCalled();
    expect(mocks.emailNotifier.send).toHaveBeenCalledTimes(1);
  });

  it('returns an accepted email-code response when Email OTP is disabled by default', async () => {
    const { directEmailCodeSendHandler } = await import('../direct-auth');

    const response = await directEmailCodeSendHandler(
      createContext(
        {
          client_id: 'web-client',
          email: 'new@example.com',
          code_challenge: 'email-pkce-challenge',
          code_challenge_method: 'S256',
          channel: 'browser',
          scope: 'openid email',
          email_verification_token: 'presentation-token',
          email_verification_challenge_id: 'challenge_1',
          runtime_interaction_id: 'interaction_1',
        },
        webHeaders()
      ) as never
    );
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      attempt_id: expect.any(String) as unknown,
      expires_in: 300,
      masked_email: 'n***w@example.com',
    });
    expect(mocks.hashEmailCode).not.toHaveBeenCalled();
    expect(mocks.verifyEmailVerificationProtocol).not.toHaveBeenCalled();
    expect(mocks.challengeStore.storeChallengeRpc).not.toHaveBeenCalled();
    expect(mocks.emailNotifier.send).not.toHaveBeenCalled();
  });

  it('does not validate signup registration fields for existing email-code users', async () => {
    mocks.resolveTenantFromEmailDomain.mockResolvedValue('tenant_other');
    mocks.userPII.findByTenantAndEmail.mockResolvedValue({
      id: 'user_existing',
      email: 'existing@example.com',
      name: 'Existing User',
    });
    const { directEmailCodeSendHandler } = await import('../direct-auth');

    const response = await directEmailCodeSendHandler(
      enableEmailOtp(
        createContext(
          {
            client_id: 'web-client',
            email: 'existing@example.com',
            code_challenge: 'email-pkce-challenge',
            code_challenge_method: 'S256',
            channel: 'browser',
          },
          webHeaders()
        )
      ) as never
    );

    expect(response.status).toBe(200);
    expect(mocks.resolveTenantFromEmailDomain).not.toHaveBeenCalled();
    expect(mocks.validateRegistrationFieldSubmissionFromEnv).not.toHaveBeenCalled();
  });

  it('returns an accepted email-code response when login usage is disabled', async () => {
    mocks.userPII.findByTenantAndEmail.mockResolvedValue({
      id: 'user_existing',
      email: 'existing@example.com',
      name: 'Existing User',
    });
    const { directEmailCodeSendHandler } = await import('../direct-auth');
    const context = createContext(
      {
        client_id: 'web-client',
        email: 'existing@example.com',
        code_challenge: 'email-pkce-challenge',
        code_challenge_method: 'S256',
        channel: 'browser',
      },
      webHeaders()
    );
    context.env.SETTINGS = createMockKV({
      'settings:tenant:tenant_test:authentication-methods': JSON.stringify({
        'authentication-methods.email_otp.login_enabled': false,
        'authentication-methods.email_otp.signup_enabled': true,
      }),
    }) as never;

    const response = await directEmailCodeSendHandler(context as never);
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      attempt_id: expect.any(String) as unknown,
      expires_in: 300,
      masked_email: 'e***g@example.com',
    });
    expect(body).not.toHaveProperty('error');
    expect(mocks.hashEmailCode).not.toHaveBeenCalled();
    expect(mocks.challengeStore.storeChallengeRpc).not.toHaveBeenCalled();
    expect(mocks.emailNotifier.send).not.toHaveBeenCalled();
  });

  it('returns an accepted email-code response when signup usage is disabled', async () => {
    const { directEmailCodeSendHandler } = await import('../direct-auth');
    const context = createContext(
      {
        client_id: 'web-client',
        email: 'new@example.com',
        code_challenge: 'email-pkce-challenge',
        code_challenge_method: 'S256',
        channel: 'browser',
      },
      webHeaders()
    );
    context.env.SETTINGS = createMockKV({
      'settings:tenant:tenant_test:authentication-methods': JSON.stringify({
        'authentication-methods.email_otp.login_enabled': true,
        'authentication-methods.email_otp.signup_enabled': false,
      }),
    }) as never;

    const response = await directEmailCodeSendHandler(context as never);
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      attempt_id: expect.any(String) as unknown,
      expires_in: 300,
      masked_email: 'n***w@example.com',
    });
    expect(body).not.toHaveProperty('error');
    expect(mocks.userCore.createUser).not.toHaveBeenCalled();
    expect(mocks.hashEmailCode).not.toHaveBeenCalled();
    expect(mocks.challengeStore.storeChallengeRpc).not.toHaveBeenCalled();
    expect(mocks.emailNotifier.send).not.toHaveBeenCalled();
  });

  it('returns an accepted email-code response when signup Turnstile is missing', async () => {
    const { directEmailCodeSendHandler } = await import('../direct-auth');
    const context = createContext(
      {
        client_id: 'web-client',
        email: 'new@example.com',
        code_challenge: 'email-pkce-challenge',
        code_challenge_method: 'S256',
        channel: 'browser',
      },
      webHeaders()
    );
    context.env.SETTINGS = createEmailOtpEnabledSettings(
      {
        'plugins:enabled:human-verification-cloudflare-turnstile:tenant:tenant_test': 'true',
        'plugins:config:human-verification-cloudflare-turnstile:tenant:tenant_test': JSON.stringify(
          {
            siteKey: '0x4AAAAAA_site_key',
            secretKey: '0x4AAAAAA_secret_key',
            failurePolicy: 'fail_closed',
          }
        ),
      },
      {
        'authentication-methods.human_verification.provider':
          'human-verification-cloudflare-turnstile',
        'authentication-methods.human_verification.login_enabled': false,
        'authentication-methods.human_verification.signup_enabled': true,
      }
    ) as never;

    const response = await directEmailCodeSendHandler(context as never);
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      attempt_id: expect.any(String) as unknown,
      expires_in: 300,
      masked_email: 'n***w@example.com',
    });
    expect(body).not.toHaveProperty('error');
    expect(mocks.userCore.createUser).not.toHaveBeenCalled();
    expect(mocks.hashEmailCode).not.toHaveBeenCalled();
    expect(mocks.challengeStore.storeChallengeRpc).not.toHaveBeenCalled();
    expect(mocks.emailNotifier.send).not.toHaveBeenCalled();
  });

  it.each([
    // The sign-up screen, carrying the login challenge it was linked from, signs up a new address.
    ['signup', 'new@example.com', 'login_challenge', 'signup', []],
    // The shared login form signs up a new address: its token, plus the sign-up setting.
    ['login', 'new@example.com', undefined, 'login', ['signup']],
    ['login', 'user@example.com', 'login_challenge', 'login', []],
    // A client that does not name its screen keeps the earlier inference.
    [undefined, 'new@example.com', undefined, 'signup', []],
  ] as const)(
    'checks a %s-screen token for %s (challenge %s) as %s, also requiring %j',
    async (screen, email, challengeId, action, alsoRequiredFor) => {
      if (challengeId) {
        mocks.challengeStore.getChallengeRpc.mockResolvedValue({
          tenantId: 'tenant_test',
          type: 'login',
          challenge: challengeId,
        });
      }
      if (email === 'user@example.com') {
        mocks.userPII.findByTenantAndEmail.mockResolvedValue({ id: 'user_existing', email });
      }
      const { directEmailCodeSendHandler } = await import('../direct-auth');

      const response = await directEmailCodeSendHandler(
        enableEmailOtp(
          createContext(
            {
              client_id: 'web-client',
              email,
              code_challenge: 'email-pkce-challenge',
              code_challenge_method: 'S256',
              channel: 'browser',
              ...(challengeId ? { authorization_challenge_id: challengeId } : {}),
              human_verification_response: 'human-token',
            },
            {
              ...webHeaders(),
              ...(screen ? { 'X-Authrim-Human-Verification-Action': screen } : {}),
            }
          )
        ) as never
      );

      expect(response.status).toBe(200);
      expect(mocks.verifyHumanVerificationForAction).toHaveBeenCalledWith(
        expect.anything(),
        action,
        'human-token',
        alsoRequiredFor
      );
    }
  );

  it('checks a re-authentication email code against its own screen whatever the client names', async () => {
    mocks.challengeStore.getChallengeRpc.mockResolvedValue({
      tenantId: 'tenant_test',
      type: 'reauth',
      userId: 'user_existing',
      challenge: 'reauth_challenge',
    });
    mocks.userPII.findByTenantAndEmail.mockResolvedValue({
      id: 'user_existing',
      email: 'user@example.com',
    });
    const { directEmailCodeSendHandler } = await import('../direct-auth');

    await directEmailCodeSendHandler(
      enableEmailOtp(
        createContext(
          {
            client_id: 'web-client',
            email: 'user@example.com',
            code_challenge: 'email-pkce-challenge',
            code_challenge_method: 'S256',
            channel: 'browser',
            authorization_challenge_id: 'reauth_challenge',
            human_verification_response: 'human-token',
          },
          { ...webHeaders(), 'X-Authrim-Human-Verification-Action': 'signup' }
        )
      ) as never
    );

    expect(mocks.verifyHumanVerificationForAction).toHaveBeenCalledWith(
      expect.anything(),
      'reauth',
      'human-token',
      []
    );
  });

  it('returns an accepted email-code response when signup field validation fails', async () => {
    mocks.validateRegistrationFieldSubmissionFromEnv.mockResolvedValueOnce({
      ok: false,
      error: 'Missing required registration fields',
      missingRequiredFields: [
        {
          fieldKey: 'company',
          label: 'Company',
          fieldType: 'text',
        },
      ],
    });
    const { directEmailCodeSendHandler } = await import('../direct-auth');

    const response = await directEmailCodeSendHandler(
      enableEmailOtp(
        createContext(
          {
            client_id: 'web-client',
            email: 'new@example.com',
            code_challenge: 'email-pkce-challenge',
            code_challenge_method: 'S256',
            channel: 'browser',
          },
          webHeaders()
        )
      ) as never
    );
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      attempt_id: expect.any(String) as unknown,
      expires_in: 300,
      masked_email: 'n***w@example.com',
    });
    expect(body).not.toHaveProperty('error');
    expect(body).not.toHaveProperty('extensions');
    expect(mocks.userCore.createUser).not.toHaveBeenCalled();
    expect(mocks.hashEmailCode).not.toHaveBeenCalled();
    expect(mocks.challengeStore.storeChallengeRpc).not.toHaveBeenCalled();
    expect(mocks.emailNotifier.send).not.toHaveBeenCalled();
  });

  it('sends nothing, and answers as usual, for a sign-up that does not fit its Flow screen', async () => {
    mocks.checkSignUpScreen.mockResolvedValueOnce({
      ok: false,
      reason: 'required',
      field: 'company',
    });
    const { directEmailCodeSendHandler } = await import('../direct-auth');

    const response = await directEmailCodeSendHandler(
      enableEmailOtp(
        createContext(
          {
            client_id: 'web-client',
            email: 'new@example.com',
            code_challenge: 'email-pkce-challenge',
            code_challenge_method: 'S256',
            channel: 'browser',
            runtime_interaction_id: 'fi_1',
          },
          webHeaders()
        )
      ) as never
    );
    const body = await response.json<Record<string, unknown>>();

    expect(response.status).toBe(200);
    expect(typeof body.attempt_id).toBe('string');
    expect(body.expires_in).toBe(300);
    expect(body).not.toHaveProperty('error');
    expect(mocks.checkSignUpScreen).toHaveBeenCalledWith(
      expect.anything(),
      'tenant_test',
      // The name goes with it too (a required name part needs one).
      expect.objectContaining({ customFields: undefined, interactionId: 'fi_1' })
    );
    expect(mocks.validateRegistrationFieldSubmissionFromEnv).not.toHaveBeenCalled();
    expect(mocks.userCore.createUser).not.toHaveBeenCalled();
    expect(mocks.emailNotifier.send).not.toHaveBeenCalled();
  });

  it('returns the generic accepted envelope when no email notifier is configured', async () => {
    mocks.getNotifier.mockReturnValue(null);
    const { directEmailCodeSendHandler } = await import('../direct-auth');

    const response = await directEmailCodeSendHandler(
      enableEmailOtp(
        createContext(
          {
            client_id: 'web-client',
            email: 'new@example.com',
            code_challenge: 'email-pkce-challenge',
            code_challenge_method: 'S256',
            channel: 'browser',
          },
          webHeaders()
        )
      ) as never
    );
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      attempt_id: expect.any(String) as unknown,
      expires_in: 300,
      masked_email: 'n***w@example.com',
    });
    expect(body).not.toHaveProperty('_dev_code');
    expect(body).not.toHaveProperty('code');
    expect(body).not.toHaveProperty('error');
    expect(mocks.challengeStore.deleteChallengeRpc).toHaveBeenCalledWith(
      expect.stringMatching(/^direct_email_code:/)
    );
  });

  it('returns the generic accepted envelope without provider details when delivery is rejected', async () => {
    mocks.emailNotifier.send.mockResolvedValueOnce({
      success: false,
      error: 'provider secret detail',
    });
    const { directEmailCodeSendHandler } = await import('../direct-auth');

    const response = await directEmailCodeSendHandler(
      enableEmailOtp(
        createContext(
          {
            client_id: 'web-client',
            email: 'new@example.com',
            code_challenge: 'email-pkce-challenge',
            code_challenge_method: 'S256',
            channel: 'browser',
          },
          webHeaders()
        )
      ) as never
    );
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      attempt_id: expect.any(String) as unknown,
      expires_in: 300,
      masked_email: 'n***w@example.com',
    });
    expect(body).not.toHaveProperty('error');
    expect(JSON.stringify(body)).not.toContain('provider secret detail');
  });

  it('keeps the accepted email-code response generic when OTP_HMAC_SECRET is missing', async () => {
    const { directEmailCodeSendHandler } = await import('../direct-auth');
    const ctx = enableEmailOtp(
      createContext(
        {
          client_id: 'web-client',
          email: 'new@example.com',
          code_challenge: 'email-pkce-challenge',
          code_challenge_method: 'S256',
          channel: 'browser',
        },
        webHeaders()
      )
    );
    delete (ctx.env as { OTP_HMAC_SECRET?: string }).OTP_HMAC_SECRET;

    const response = await directEmailCodeSendHandler(ctx as never);

    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      attempt_id: expect.any(String) as unknown,
      expires_in: 300,
      masked_email: 'n***w@example.com',
    });
    expect(body).not.toHaveProperty('error');
    expect(mocks.hashEmailCode).not.toHaveBeenCalled();
  });

  it('keeps the accepted email-code response generic when challenge persistence fails', async () => {
    mocks.challengeStore.storeChallengeRpc.mockRejectedValueOnce(new Error('storage unavailable'));
    const { directEmailCodeSendHandler } = await import('../direct-auth');

    const response = await directEmailCodeSendHandler(
      enableEmailOtp(
        createContext(
          {
            client_id: 'web-client',
            email: 'new@example.com',
            code_challenge: 'email-pkce-challenge',
            code_challenge_method: 'S256',
            channel: 'browser',
          },
          webHeaders()
        )
      ) as never
    );
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      attempt_id: expect.any(String) as unknown,
      expires_in: 300,
      masked_email: 'n***w@example.com',
    });
    expect(body).not.toHaveProperty('error');
    expect(mocks.emailNotifier.send).not.toHaveBeenCalled();
  });

  it('allows email-code signup from a tenant Login UI proxy origin not present in registry', async () => {
    mocks.getWebOriginRegistry.mockResolvedValue({
      origins: [{ origin: 'https://login.test.authrim.com', handoff_allowed: true }],
    });
    const { directEmailCodeSendHandler } = await import('../direct-auth');

    const response = await directEmailCodeSendHandler(
      enableEmailOtp(
        createContext(
          {
            client_id: 'web-client',
            email: 'new@example.com',
            code_challenge: 'email-pkce-challenge',
            code_challenge_method: 'S256',
            channel: 'browser',
          },
          tenantProxyHeaders(),
          'https://test.authrim.com/api/v1/auth/direct/email-code/send'
        )
      ) as never
    );

    expect(response.status).toBe(200);
  });

  it.each([
    ['with a presentation, refuses it before the send limit is counted', true],
    ['without one, sends a code as before', false],
  ])(
    'while the assurance settings cannot be read, an email code send %s',
    async (_label, presented) => {
      const { directEmailCodeSendHandler } = await import('../direct-auth');
      const context = enableEmailOtp(
        createContext(
          {
            client_id: 'web-client',
            email: 'existing@example.com',
            code_challenge: 'email-pkce-challenge',
            code_challenge_method: 'S256',
            channel: 'browser',
            scope: 'openid email',
            ...(presented
              ? {
                  email_verification_token: 'presentation-token',
                  email_verification_challenge_id: 'challenge_1',
                  runtime_interaction_id: 'interaction_1',
                }
              : {}),
          },
          webHeaders()
        )
      ) as { env: { SETTINGS: { get: (key: string) => Promise<string | null> } } };
      const settings = context.env.SETTINGS;
      context.env.SETTINGS = {
        ...settings,
        get: async (key: string) => {
          if (key === 'settings:tenant:tenant_test:assurance') throw new Error('KV unavailable');
          return settings.get(key);
        },
      };

      const response = await directEmailCodeSendHandler(context as never);

      if (presented) {
        expect(response.status).toBe(503);
        expect(mocks.rateLimiter.incrementRpc).not.toHaveBeenCalled();
      } else {
        expect(response.status).toBe(200);
        expect(mocks.rateLimiter.incrementRpc).toHaveBeenCalled();
      }
    }
  );

  it('spends no email code while the assurance settings cannot be read', async () => {
    const challengeData = {
      challenge: 'hashed-email-code',
      userId: 'user_existing',
      email: 'user@example.com',
      metadata: {
        code_challenge: await s256Challenge('email-code-verifier'),
        client_id: 'web-client',
        channel: 'browser',
        scope: 'openid email',
        transaction_id: 'attempt_1',
        issued_at: Date.now() - 10_000,
      },
    };
    mocks.challengeStore.getChallengeRpc.mockResolvedValue(challengeData);
    const { directEmailCodeVerifyHandler } = await import('../direct-auth');
    const context = createContext({
      attempt_id: 'attempt_1',
      code: '123456',
      code_verifier: 'email-code-verifier',
      channel: 'browser',
    });
    context.env.SETTINGS = {
      get: vi.fn(async (key: string) => {
        if (key === 'settings:tenant:tenant_test:assurance') throw new Error('KV unavailable');
        return null;
      }),
    } as never;

    const response = await directEmailCodeVerifyHandler(context as never);

    expect(response.status).toBe(503);
    expect(mocks.challengeStore.consumeChallengeRpc).not.toHaveBeenCalled();
    // No attempt is counted either: the same code still works once the settings can be read.
    expect(mocks.rateLimiter.incrementRpc).not.toHaveBeenCalled();
  });

  it.each([
    [
      'for another user than the re-authentication',
      { usage: 'reauth', reauth_user_id: 'user_other' },
      {},
    ],
    [
      'once its usage has been turned off',
      { usage: 'login' },
      { 'authentication-methods.email_otp.login_enabled': false },
    ],
  ])('issues nothing for a code sent %s', async (_label, extra, overrides) => {
    const codeVerifier = 'email-code-verifier';
    const challengeData = {
      challenge: 'hashed-email-code',
      userId: 'user_existing',
      email: 'user@example.com',
      metadata: {
        code_challenge: await s256Challenge(codeVerifier),
        client_id: 'web-client',
        channel: 'browser',
        scope: 'openid email',
        transaction_id: 'attempt_1',
        issued_at: Date.now() - 10_000,
        ...extra,
      },
    };
    mocks.challengeStore.getChallengeRpc.mockResolvedValue(challengeData);
    mocks.challengeStore.consumeChallengeRpc.mockResolvedValue(challengeData);
    const { directEmailCodeVerifyHandler } = await import('../direct-auth');

    const response = await directEmailCodeVerifyHandler(
      enableEmailOtp(
        createContext({
          attempt_id: 'attempt_1',
          code: '123456',
          code_verifier: codeVerifier,
          channel: 'browser',
        }),
        {},
        overrides
      ) as never
    );

    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(mocks.authCodeStore.storeCodeRpc).not.toHaveBeenCalled();
    expect(mocks.coreAdapter.execute).not.toHaveBeenCalledWith(
      expect.stringContaining('email_verified = 1'),
      expect.anything()
    );
  });

  it.each([
    ['refuses a re-authentication by an unknown method', undefined, true],
    ['lets a directory password complete a re-authentication', 'directory_password', false],
  ] as const)('%s', async (_label, method, refused) => {
    mocks.challengeStore.consumeChallengeRpc
      .mockRejectedValueOnce(new Error('not a login challenge'))
      .mockResolvedValueOnce({
        userId: 'user_existing',
        metadata: { sessionUserId: 'user_existing' },
      });
    const { consumeAuthorizationChallengeContinuation } = await import('../direct-auth');
    const context = createContext({});
    (context as unknown as { header: unknown }).header = vi.fn();

    const result = await consumeAuthorizationChallengeContinuation(
      context as never,
      'tenant_test',
      'reauth_challenge',
      'user_existing',
      1_000,
      'https://op.example.com',
      method
    );

    expect('error' in result).toBe(refused);
  });

  it.each([
    ['refuses a proof made before the re-authentication was asked for', 999, 999_000, true],
    ['accepts a proof made after it', 1_001, 1_001_000, false],
    // A proof the server did not date cannot show it came after the request, however late.
    ['refuses a proof of unknown time', 1_001, undefined, true],
    // Within the same second, the proof time in milliseconds decides.
    ['refuses a proof made just before it in the same second', 1_000, 999_999, true],
    ['accepts a proof made just after it in the same second', 1_000, 1_000_001, false],
  ])('%s', async (_label, authTime, provenAtMs, refused) => {
    mocks.challengeStore.consumeChallengeRpc
      .mockRejectedValueOnce(new Error('not a login challenge'))
      .mockResolvedValueOnce({
        userId: 'user_existing',
        metadata: { sessionUserId: 'user_existing', reauth_issued_at: 1_000_000 },
      });
    const { consumeAuthorizationChallengeContinuation } = await import('../direct-auth');
    const context = createContext({});
    (context as unknown as { header: unknown }).header = vi.fn();

    const result = await consumeAuthorizationChallengeContinuation(
      context as never,
      'tenant_test',
      'reauth_challenge',
      'user_existing',
      authTime,
      'https://op.example.com',
      'directory_password',
      provenAtMs
    );

    expect('error' in result).toBe(refused);
  });

  it.each([
    // SSO off for the client: the browser's earlier sign-in must not answer the challenge.
    [
      'refuses an earlier session for an SSO-off sign-in',
      { fresh_sign_in_after: 1_000_000 },
      900,
      900_000,
      true,
    ],
    [
      'accepts a sign-in made after the challenge',
      { fresh_sign_in_after: 1_000_000 },
      1_001,
      1_000_500,
      false,
    ],
    // A proof dated to the millisecond is compared exactly, with no skew: the browser's earlier
    // sign-in cannot answer a challenge made a moment later.
    [
      'refuses a dated proof 500 ms before the challenge although its auth_time second matches',
      { fresh_sign_in_after: 1_000_000 },
      1_000,
      999_500,
      true,
    ],
    [
      'refuses a dated proof 1 ms before the challenge',
      { fresh_sign_in_after: 1_000_000 },
      1_000,
      999_999,
      true,
    ],
    [
      'accepts a dated proof made in the same millisecond as the challenge',
      { fresh_sign_in_after: 1_000_000 },
      1_000,
      1_000_000,
      false,
    ],
    [
      'accepts a dated proof 1 ms after the challenge',
      { fresh_sign_in_after: 1_000_000 },
      1_000,
      1_000_001,
      false,
    ],
    // A proof the server did not date falls back to its auth_time (whole seconds).
    [
      'accepts an undated sign-in whose auth_time follows the challenge',
      { fresh_sign_in_after: 1_000_000 },
      1_000,
      undefined,
      false,
    ],
    [
      'refuses an undated sign-in whose auth_time precedes the challenge',
      { fresh_sign_in_after: 1_000_000 },
      900,
      undefined,
      true,
    ],
    // SSO on: an existing session answers as before.
    ['accepts an earlier session when SSO is on', {}, 900, 900_000, false],
  ])('%s', async (_label, metadata, authTime, provenAtMs, refused) => {
    mocks.challengeStore.consumeChallengeRpc.mockResolvedValueOnce({
      userId: 'anonymous',
      metadata,
    });
    const { consumeAuthorizationChallengeContinuation } = await import('../direct-auth');
    const context = createContext({});
    (context as unknown as { header: unknown }).header = vi.fn();

    const result = await consumeAuthorizationChallengeContinuation(
      context as never,
      'tenant_test',
      'login_challenge',
      'user_existing',
      authTime,
      'https://op.example.com',
      'totp',
      provenAtMs
    );

    expect('error' in result).toBe(refused);
  });

  describe('isProofOlderThanChallengeRequirement', () => {
    it('compares a dated sign-in proof with the challenge exactly, and an undated one by auth_time', async () => {
      const { isProofOlderThanChallengeRequirement } = await import('../direct-auth');
      const login = { kind: 'login' as const, issuedAt: 1_000_000 };
      // Dated: no skew, the same instant is not older.
      expect(isProofOlderThanChallengeRequirement(login, 1_000, 999_999)).toBe(true);
      expect(isProofOlderThanChallengeRequirement(login, 1_000, 1_000_000)).toBe(false);
      expect(isProofOlderThanChallengeRequirement(login, 1_000, 1_000_001)).toBe(false);
      // The date wins over auth_time, whichever way they differ.
      expect(isProofOlderThanChallengeRequirement(login, 5_000, 999_000)).toBe(true);
      expect(isProofOlderThanChallengeRequirement(login, 1, 1_000_500)).toBe(false);
      // Undated: auth_time is whole seconds, so up to a second earlier still counts as the same.
      expect(isProofOlderThanChallengeRequirement(login, 999)).toBe(false);
      expect(isProofOlderThanChallengeRequirement(login, 998)).toBe(true);
    });

    it('still needs a dated proof for a re-authentication', async () => {
      const { isProofOlderThanChallengeRequirement } = await import('../direct-auth');
      const reauth = { kind: 'reauth' as const, issuedAt: 1_000_000 };
      expect(isProofOlderThanChallengeRequirement(reauth, 2_000)).toBe(true);
      expect(isProofOlderThanChallengeRequirement(reauth, 2_000, 999_999)).toBe(true);
      expect(isProofOlderThanChallengeRequirement(reauth, 2_000, 1_000_000)).toBe(false);
    });
  });

  describe('judging a proof before the authorization challenge is used up', () => {
    async function continueWith(
      stored: Record<string, unknown>,
      proof: { userId: string; authTime: number; provenAtMs?: number; method?: string }
    ) {
      mocks.challengeStore.getChallengeRpc.mockResolvedValueOnce({
        tenantId: 'tenant_test',
        userId: 'anonymous',
        ...stored,
      });
      mocks.challengeStore.consumeChallengeRpc.mockResolvedValueOnce({
        userId: 'anonymous',
        metadata: stored.metadata,
      });
      const { consumeAuthorizationChallengeContinuation } = await import('../direct-auth');
      const context = createContext({});
      (context as unknown as { header: unknown }).header = vi.fn();
      return consumeAuthorizationChallengeContinuation(
        context as never,
        'tenant_test',
        'challenge_1',
        proof.userId,
        proof.authTime,
        'https://op.example.com',
        (proof.method ?? 'totp') as never,
        proof.provenAtMs
      );
    }

    it.each([
      [
        'an artifact proven before an SSO-off sign-in was asked for',
        { type: 'login', metadata: { fresh_sign_in_after: 1_000_000 } },
        { userId: 'user_1', authTime: 900, provenAtMs: 900_000 },
      ],
      [
        'an artifact proven before a re-authentication was asked for',
        { type: 'reauth', metadata: { reauth_issued_at: 1_000_000 } },
        { userId: 'user_1', authTime: 900, provenAtMs: 900_000, method: 'directory_password' },
      ],
      [
        'another user for a re-authentication',
        { type: 'reauth', userId: 'user_1', metadata: { reauth_issued_at: 1_000_000 } },
        { userId: 'user_2', authTime: 1_001, provenAtMs: 1_001_000, method: 'directory_password' },
      ],
      [
        'a re-authentication by a method that cannot take one',
        { type: 'reauth', metadata: { reauth_issued_at: 1_000_000 } },
        { userId: 'user_1', authTime: 1_001, provenAtMs: 1_001_000, method: undefined },
      ],
    ])(
      'refuses %s and leaves the challenge for the proof that answers',
      async (_l, stored, proof) => {
        const result = await continueWith(stored, proof);

        expect('error' in result).toBe(true);
        expect(mocks.challengeStore.consumeChallengeRpc).not.toHaveBeenCalled();
      }
    );

    describe('the challenge of a SAML request', () => {
      const samlStored = (extra: Record<string, unknown> = {}) => ({
        type: 'reauth',
        userId: 'user_1',
        metadata: {
          protocol: 'saml',
          saml_request_id: '_request-1',
          saml_sp_entity_id: 'https://sp.example.test/entity',
          tenant_id: 'tenant_test',
          sessionUserId: 'user_1',
          reauth_issued_at: 1_000_000,
          ...extra,
        },
      });

      it.each([
        [
          'a proof made before the person was sent',
          { userId: 'user_1', authTime: 900, provenAtMs: 900_000, method: 'directory_password' },
        ],
        [
          'a proof of unknown time',
          {
            userId: 'user_1',
            authTime: 1_001,
            provenAtMs: undefined,
            method: 'directory_password',
          },
        ],
        [
          'another user than the one signed in',
          {
            userId: 'user_2',
            authTime: 1_001,
            provenAtMs: 1_001_000,
            method: 'directory_password',
          },
        ],
        [
          'a method that cannot take a re-authentication',
          { userId: 'user_1', authTime: 1_001, provenAtMs: 1_001_000, method: undefined },
        ],
      ])('refuses %s, as for an OIDC re-authentication', async (_l, proof) => {
        const result = await continueWith(samlStored(), proof);

        expect('error' in result).toBe(true);
        expect(mocks.challengeStore.consumeChallengeRpc).not.toHaveBeenCalled();
      });

      it('continues at the SSO endpoint without using the challenge up or making an OIDC confirmation', async () => {
        const result = await continueWith(samlStored(), {
          userId: 'user_1',
          authTime: 1_001,
          provenAtMs: 1_001_000,
          method: 'directory_password',
        });

        expect(result).toEqual({
          type: 'reauth',
          redirectUrl: expect.stringMatching(
            /^\/saml\/idp\/sso\?saml_request_id=_request-1&saml_sp_entity_id=.*&return_to=saml_sso$/
          ) as unknown,
        });
        // Used up by nothing here (the SSO endpoint uses up the stored request), and no
        // /authorize continuation exists for it to be replayed at.
        expect(mocks.challengeStore.consumeChallengeRpc).not.toHaveBeenCalled();
        expect(mocks.challengeStore.storeChallengeRpc).not.toHaveBeenCalled();
      });

      it('refuses one that has lost a part of its binding', async () => {
        const result = await continueWith(samlStored({ saml_sp_entity_id: undefined }), {
          userId: 'user_1',
          authTime: 1_001,
          provenAtMs: 1_001_000,
          method: 'directory_password',
        });

        expect('error' in result && result.error.status).toBe(400);
        expect(mocks.challengeStore.consumeChallengeRpc).not.toHaveBeenCalled();
      });
    });

    describe('the challenge of a prompt=create request', () => {
      const createStored = () => ({
        type: 'login',
        metadata: {
          fresh_sign_in_after: 1_000_000,
          prompt: 'create',
          response_type: 'code',
          client_id: 'web-client',
          redirect_uri: 'https://app.example.com/callback',
          scope: 'openid',
          state: 'create-state',
          issuer: 'https://op.example.com',
        },
      });

      it.each([
        ['long before', 900, 900_000],
        ['500 ms before, in the same second', 1_000, 999_500],
        ['1 ms before', 1_000, 999_999],
      ])(
        'is not answered by a session proven %s the request (the browser was signed in)',
        async (_label, authTime, provenAtMs) => {
          const result = await continueWith(createStored(), {
            userId: 'user_existing',
            authTime,
            provenAtMs,
          });

          expect('error' in result && result.error.status).toBe(403);
          expect(mocks.challengeStore.consumeChallengeRpc).not.toHaveBeenCalled();
        }
      );

      it('continues the original request, still carrying prompt=create, after a new sign-up', async () => {
        const result = await continueWith(createStored(), {
          userId: 'user_new',
          authTime: 1_001,
          provenAtMs: 1_001_000,
        });

        expect(result).toEqual({
          type: 'login',
          redirectUrl: expect.stringMatching(
            /^https:\/\/op\.example\.com\/authorize\?_confirmation_challenge=/
          ) as unknown,
        });
        expect(mocks.challengeStore.storeChallengeRpc).toHaveBeenCalledWith(
          expect.objectContaining({
            userId: 'user_new',
            metadata: expect.objectContaining({
              purpose: 'authorize_confirmation',
              authorization_request: expect.objectContaining({
                prompt: 'create',
                client_id: 'web-client',
                state: 'create-state',
              }) as unknown,
            }) as unknown,
          })
        );
      });
    });

    it('consumes the challenge once for a proof that answers it', async () => {
      const result = await continueWith(
        { type: 'login', metadata: { fresh_sign_in_after: 1_000_000 } },
        { userId: 'user_1', authTime: 1_001, provenAtMs: 1_001_000 }
      );

      expect('error' in result).toBe(false);
      expect(mocks.challengeStore.consumeChallengeRpc).toHaveBeenCalledTimes(1);
      expect(mocks.challengeStore.consumeChallengeRpc).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'login', id: 'challenge_1' })
      );
    });

    it('asks to try again, leaving the challenge, when it cannot be read beforehand', async () => {
      // An older artifact would be refused once the challenge is read; consuming blind would use
      // the challenge up for it.
      mocks.challengeStore.getChallengeRpc.mockRejectedValueOnce(new Error('store unavailable'));
      mocks.challengeStore.consumeChallengeRpc.mockResolvedValueOnce({
        userId: 'anonymous',
        metadata: { fresh_sign_in_after: 1_000_000 },
      });
      const { consumeAuthorizationChallengeContinuation } = await import('../direct-auth');
      const context = createContext({});
      (context as unknown as { header: unknown }).header = vi.fn();

      const result = await consumeAuthorizationChallengeContinuation(
        context as never,
        'tenant_test',
        'challenge_1',
        'user_1',
        900,
        'https://op.example.com',
        'totp',
        900_000
      );

      expect('error' in result && result.error.status).toBe(503);
      expect(mocks.challengeStore.consumeChallengeRpc).not.toHaveBeenCalled();
    });

    describe('a challenge that was continued already', () => {
      const stored = {
        tenantId: 'tenant_test',
        type: 'login',
        userId: 'anonymous',
        consumed: true,
        metadata: { fresh_sign_in_after: 1_000_000, client_id: 'client_1' },
      };
      const confirmation = (extra: Record<string, unknown> = {}) => ({
        tenantId: 'tenant_test',
        userId: 'user_1',
        consumed: false,
        metadata: {
          purpose: 'authorize_confirmation',
          source_challenge_id: 'challenge_1',
          browserBinding: 'binding_1',
          continuation_type: 'login',
          continuation_issuer: 'https://op.example.com',
        },
        ...extra,
      });

      async function again(userId: string, confirmationRecord: unknown) {
        mocks.challengeStore.getChallengeRpc
          .mockResolvedValueOnce(stored)
          .mockResolvedValueOnce(confirmationRecord);
        const { consumeAuthorizationChallengeContinuation } = await import('../direct-auth');
        const context = createContext({});
        const header = vi.fn();
        (context as unknown as { header: unknown }).header = header;
        const result = await consumeAuthorizationChallengeContinuation(
          context as never,
          'tenant_test',
          'challenge_1',
          userId,
          1_001,
          'https://op.example.com',
          'totp',
          1_001_000
        );
        return { result, header };
      }

      it('gives the same confirmation back to the user it was made for, and uses nothing up', async () => {
        const { result, header } = await again('user_1', confirmation());

        expect('error' in result).toBe(false);
        expect(mocks.challengeStore.consumeChallengeRpc).not.toHaveBeenCalled();
        expect(mocks.challengeStore.storeChallengeRpc).not.toHaveBeenCalled();
        expect(header).toHaveBeenCalledWith(
          'Set-Cookie',
          expect.stringContaining('authrim_authorize_confirmation=binding_1'),
          { append: true }
        );
        // The confirmation of an authorization request does not change from one attempt to the next.
        const first = 'redirectUrl' in result ? result.redirectUrl : '';
        const { result: second } = await again('user_1', confirmation());
        expect('redirectUrl' in second && second.redirectUrl).toBe(first);
      });

      it.each([
        ['an artifact older than the sign-in that was asked for', 900, 900_000, true],
        ['a proof made after it', 1_001, 1_001_000, false],
      ])(
        'judges %s by the terms of the challenge when the challenge is gone',
        async (_l, authTime, provenAtMs, refused) => {
          mocks.challengeStore.getChallengeRpc.mockResolvedValueOnce(null).mockResolvedValueOnce(
            confirmation({
              metadata: {
                purpose: 'authorize_confirmation',
                source_challenge_id: 'challenge_1',
                browserBinding: 'binding_1',
                continuation_type: 'login',
                continuation_issuer: 'https://op.example.com',
                continuation_requirement: { fresh_sign_in_after: 1_000_000 },
              },
            })
          );
          const { consumeAuthorizationChallengeContinuation } = await import('../direct-auth');
          const context = createContext({});
          const header = vi.fn();
          (context as unknown as { header: unknown }).header = header;

          const result = await consumeAuthorizationChallengeContinuation(
            context as never,
            'tenant_test',
            'challenge_1',
            'user_1',
            authTime,
            'https://op.example.com',
            'totp',
            provenAtMs
          );

          expect('error' in result).toBe(refused);
          // No binding goes to a proof the challenge would have refused.
          expect(header).toHaveBeenCalledTimes(refused ? 0 : 1);
        }
      );

      it('asks to try again, instead of taking it for gone, when the confirmation cannot be read', async () => {
        mocks.challengeStore.getChallengeRpc
          .mockResolvedValueOnce(stored)
          .mockRejectedValueOnce(new Error('store unavailable'));
        const { consumeAuthorizationChallengeContinuation } = await import('../direct-auth');
        const context = createContext({});
        (context as unknown as { header: unknown }).header = vi.fn();

        const result = await consumeAuthorizationChallengeContinuation(
          context as never,
          'tenant_test',
          'challenge_1',
          'user_1',
          1_001,
          'https://op.example.com',
          'totp',
          1_001_000
        );

        expect('error' in result && result.error.status).toBe(503);
      });

      it.each([
        ['another user', 'user_2', confirmation()],
        ['a confirmation already used', 'user_1', confirmation({ consumed: true })],
        ['no confirmation', 'user_1', null],
      ])('does not give it to %s', async (_label, userId, record) => {
        const { result } = await again(userId, record);

        expect('error' in result && result.error.status).toBe(400);
      });
    });

    it('still refuses a consumed record that does not hold up', async () => {
      // Unreadable beforehand (here: absent), the consumed record is judged all the same.
      mocks.challengeStore.getChallengeRpc.mockResolvedValueOnce(null);
      mocks.challengeStore.consumeChallengeRpc.mockResolvedValueOnce({
        userId: 'anonymous',
        metadata: { fresh_sign_in_after: 1_000_000 },
      });
      const { consumeAuthorizationChallengeContinuation } = await import('../direct-auth');
      const context = createContext({});
      (context as unknown as { header: unknown }).header = vi.fn();

      const result = await consumeAuthorizationChallengeContinuation(
        context as never,
        'tenant_test',
        'challenge_1',
        'user_1',
        900,
        'https://op.example.com',
        'totp',
        900_000
      );

      expect('error' in result).toBe(true);
    });
  });

  it.each([
    [
      'a re-authentication',
      { type: 'reauth', metadata: { reauth_issued_at: 1_000_000 } },
      { kind: 'reauth', issuedAt: 1_000_000 },
    ],
    [
      'an SSO-off sign-in',
      { type: 'login', metadata: { fresh_sign_in_after: 2_000_000 } },
      { kind: 'login', issuedAt: 2_000_000 },
    ],
    ['an ordinary sign-in', { type: 'login', metadata: {} }, null],
  ])(
    'tells the Login UI runtime what %s demands of a proof',
    async (_label, challenge, expected) => {
      mocks.challengeStore.getChallengeRpc.mockResolvedValueOnce({
        tenantId: 'tenant_test',
        ...challenge,
      });
      const { readAuthorizationChallengeFreshness } = await import('../direct-auth');

      await expect(
        readAuthorizationChallengeFreshness({} as never, 'tenant_test', 'challenge')
      ).resolves.toEqual(expected);
    }
  );

  describe('a challenge that was continued, or is gone', () => {
    const confirmation = {
      tenantId: 'tenant_test',
      userId: 'user_1',
      consumed: false,
      metadata: {
        purpose: 'authorize_confirmation',
        source_challenge_id: 'c',
        browserBinding: 'binding_1',
        continuation_type: 'reauth',
        continuation_issuer: 'https://op.example.com',
        continuation_requirement: { reauth_issued_at: 5_000, session_user_id: 'user_1' },
      },
    };

    it('asks what its confirmation says: the user it was continued for and when it was asked', async () => {
      mocks.challengeStore.getChallengeRpc
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(confirmation);
      const { readAuthorizationChallengeFreshness } = await import('../direct-auth');

      await expect(
        readAuthorizationChallengeFreshness({} as never, 'tenant_test', 'c')
      ).resolves.toEqual({
        kind: 'reauth',
        issuedAt: 5_000,
        confirmedFor: 'user_1',
        subjectUserId: 'user_1',
      });
    });

    it('is read the same when it was used but is still there', async () => {
      mocks.challengeStore.getChallengeRpc
        .mockResolvedValueOnce({
          tenantId: 'tenant_test',
          type: 'reauth',
          consumed: true,
          metadata: {},
        })
        .mockResolvedValueOnce(confirmation);
      const { readAuthorizationChallengeFreshness } = await import('../direct-auth');

      const freshness = await readAuthorizationChallengeFreshness({} as never, 'tenant_test', 'c');

      expect(freshness).toMatchObject({ confirmedFor: 'user_1', issuedAt: 5_000 });
    });

    it('is not taken for gone when the confirmation cannot be read', async () => {
      mocks.challengeStore.getChallengeRpc
        .mockResolvedValueOnce(null)
        .mockRejectedValueOnce(new Error('store unavailable'));
      const { readAuthorizationChallengeFreshness } = await import('../direct-auth');

      await expect(
        readAuthorizationChallengeFreshness({} as never, 'tenant_test', 'c')
      ).rejects.toThrow('store unavailable');
    });

    it('answers no proof at all when it is gone and left no confirmation', async () => {
      mocks.challengeStore.getChallengeRpc.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
      const { readAuthorizationChallengeFreshness, isProofOlderThanChallengeRequirement } =
        await import('../direct-auth');

      const freshness = await readAuthorizationChallengeFreshness({} as never, 'tenant_test', 'c');

      expect(freshness).toMatchObject({ gone: true });
      expect(
        isProofOlderThanChallengeRequirement(freshness!, 9_999_999_999, 9_999_999_999_000)
      ).toBe(true);
    });
  });

  it.each([
    [
      'the session user the challenge names',
      { userId: 'anonymous', metadata: { sessionUserId: 'user_a' } },
      'user_a',
    ],
    [
      'the challenge user when no session user is named',
      { userId: 'user_b', metadata: {} },
      'user_b',
    ],
    ['no one for an anonymous challenge', { userId: 'anonymous', metadata: {} }, undefined],
  ])(
    'tells the Login UI runtime whom a re-authentication was asked of: %s',
    async (_l, extra, subject) => {
      mocks.challengeStore.getChallengeRpc.mockResolvedValueOnce({
        tenantId: 'tenant_test',
        type: 'reauth',
        ...extra,
        metadata: { reauth_issued_at: 1_000_000, ...extra.metadata },
      });
      const { readAuthorizationChallengeFreshness } = await import('../direct-auth');

      const freshness = await readAuthorizationChallengeFreshness({} as never, 'tenant_test', 'c');

      expect(freshness?.subjectUserId).toBe(subject);
    }
  );

  it('reads a re-authentication proof with the time of the method it takes', async () => {
    const { reauthProofFromRecord } = await import('../direct-auth');

    // A directory fallback: its email code (taken) was proven after its password (the oldest).
    expect(
      reauthProofFromRecord(
        { proven_at: 1_000, reauth_proven_amr: ['otp'], reauth_proven_at: 2_000 },
        ['pwd', 'directory', 'otp']
      )
    ).toEqual({ method: 'email_otp', provenAtMs: 2_000 });
    // A TOTP merged in later never borrows the email code's time.
    expect(
      reauthProofFromRecord(
        { proven_at: 500, reauth_proven_amr: ['otp'], reauth_proven_at: 2_000 },
        ['pwd', 'directory', 'otp', 'totp']
      )
    ).toEqual({ method: 'email_otp', provenAtMs: 2_000 });
    // A time without its method is not used.
    expect(reauthProofFromRecord({ reauth_proven_at: 2_000 }, ['totp'])).toEqual({
      method: 'totp',
    });
    expect(reauthProofFromRecord({ proven_at: 1_000 }, ['passkey'])).toEqual({
      method: 'passkey',
      provenAtMs: 1_000,
    });
    // An unknown proof time (0 records it as unknown) leaves only the method.
    expect(reauthProofFromRecord({ proven_at: 0 }, ['passkey'])).toEqual({ method: 'passkey' });
    expect(reauthProofFromRecord({ proven_at: 1_000 }, ['passkey_signup'])).toEqual({});
    // An external IdP or SAML login only with a verified new upstream login, paired with its time.
    expect(reauthProofFromRecord({ proven_at: 1_000 }, ['external_idp'])).toEqual({});
    expect(reauthProofFromRecord({ reauth_proven_at: 3_000 }, ['saml'])).toEqual({});
    expect(
      reauthProofFromRecord({ reauth_proven_amr: ['external_idp'], reauth_proven_at: 3_000 }, [
        'external_idp',
      ])
    ).toEqual({ method: 'other', provenAtMs: 3_000 });
  });

  it('reads the proving method from what the session recorded', async () => {
    const { reauthProvenMethodFromAmr } = await import('../direct-auth');

    expect(reauthProvenMethodFromAmr(['passkey'])).toBe('passkey');
    expect(reauthProvenMethodFromAmr(['otp', 'totp'])).toBe('totp');
    expect(reauthProvenMethodFromAmr(['otp'])).toBe('email_otp');
    expect(reauthProvenMethodFromAmr(['email_code'])).toBe('email_otp');
    expect(reauthProvenMethodFromAmr(['pwd', 'directory'])).toBe('directory_password');
    expect(reauthProvenMethodFromAmr(['did'])).toBe('other');
    expect(reauthProvenMethodFromAmr(['external_idp'])).toBe('other');
    expect(reauthProvenMethodFromAmr(['saml'])).toBe('other');
    expect(reauthProvenMethodFromAmr(['anon'])).toBeUndefined();
    // A passkey only just registered proves nothing yet.
    expect(reauthProvenMethodFromAmr(['passkey'], ['passkey'])).toBeUndefined();
    expect(reauthProvenMethodFromAmr(['passkey_signup'])).toBeUndefined();
    expect(reauthProvenMethodFromAmr(undefined)).toBeUndefined();
  });

  it('asks for a new code when the code carries no usage', async () => {
    const codeVerifier = 'email-code-verifier';
    const challengeData = {
      challenge: 'hashed-email-code',
      userId: 'user_existing',
      email: 'user@example.com',
      metadata: {
        code_challenge: await s256Challenge(codeVerifier),
        client_id: 'web-client',
        channel: 'browser',
        transaction_id: 'attempt_1',
        issued_at: Date.now() - 10_000,
      },
    };
    mocks.challengeStore.getChallengeRpc.mockResolvedValue(challengeData);
    mocks.challengeStore.consumeChallengeRpc.mockResolvedValue(challengeData);
    const { directEmailCodeVerifyHandler } = await import('../direct-auth');

    const response = await directEmailCodeVerifyHandler(
      enableEmailOtp(
        createContext({
          attempt_id: 'attempt_1',
          code: '123456',
          code_verifier: codeVerifier,
          channel: 'browser',
        })
      ) as never
    );

    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(mocks.authCodeStore.storeCodeRpc).not.toHaveBeenCalled();
  });

  it.each([
    ['refuses', false, 403],
    ['continues', true, 200],
  ])(
    '%s a re-authentication by a method whose re-authentication switch is %s',
    async (_label, enabled, status) => {
      mocks.challengeStore.consumeChallengeRpc
        .mockRejectedValueOnce(new Error('not a login challenge'))
        .mockResolvedValueOnce({
          userId: 'user_existing',
          metadata: { sessionUserId: 'user_existing' },
        });
      const { consumeAuthorizationChallengeContinuation } = await import('../direct-auth');
      const context = enableEmailOtp(
        createContext({}),
        {},
        {
          'authentication-methods.email_otp.reauth_enabled': enabled,
        }
      );
      (context as unknown as { header: unknown }).header = vi.fn();

      const result = await consumeAuthorizationChallengeContinuation(
        context as never,
        'tenant_test',
        'reauth_challenge',
        'user_existing',
        1_000,
        'https://op.example.com',
        'email_otp'
      );

      if (status === 403) {
        expect('error' in result && result.error.status).toBe(403);
      } else {
        expect('error' in result).toBe(false);
      }
    }
  );

  /** The Direct Auth artifact last stored (its challenge record). */
  const storedArtifact = (): Record<string, unknown> | undefined =>
    (mocks.challengeStore.storeChallengeRpc.mock.calls as Array<[Record<string, unknown>]>)
      .map(([record]) => record)
      .filter((record) => record.type === 'direct_auth_code')
      .at(-1);

  it('carries the checked interaction and the code’s use into the email-code artifact', async () => {
    const codeVerifier = 'email-code-verifier-interaction';
    const codeChallenge = await s256Challenge(codeVerifier);
    const challengeData = {
      challenge: 'hashed-email-code',
      userId: 'user_existing',
      email: 'user@example.com',
      metadata: {
        code_challenge: codeChallenge,
        client_id: 'web-client',
        channel: 'browser',
        usage: 'login',
        transaction_id: 'attempt_2',
        issued_at: Date.now() - 10_000,
        // Named by the header only, and checked when the code was sent.
        attempt_interaction_id: 'int-1',
      },
    };
    mocks.challengeStore.getChallengeRpc.mockResolvedValue(challengeData);
    mocks.challengeStore.consumeChallengeRpc.mockResolvedValue(challengeData);
    const { directEmailCodeVerifyHandler } = await import('../direct-auth');

    const response = await directEmailCodeVerifyHandler(
      enableEmailOtp(
        createContext({
          attempt_id: 'attempt_2',
          code: '123456',
          code_verifier: codeVerifier,
          channel: 'browser',
        })
      ) as never
    );

    expect(response.status).toBe(200);
    expect(storedArtifact()).toMatchObject({
      metadata: { attempt_interaction_id: 'int-1', usage: 'login' },
    });
  });

  it('carries the checked interaction into the passkey artifact', async () => {
    const codeVerifier = 'passkey-login-code-verifier-interaction';
    mocks.challengeStore.consumeChallengeRpc.mockResolvedValue({
      challenge: 'passkey-login-challenge',
      metadata: {
        code_challenge: await s256Challenge(codeVerifier),
        client_id: 'web-client',
        channel: 'browser',
        origin: 'https://app.example.com',
        rpID: 'app.example.com',
        attempt_interaction_id: 'int-1',
      },
    });
    const { directPasskeyLoginFinishHandler } = await import('../direct-auth');

    const response = await directPasskeyLoginFinishHandler(
      createContext({
        challenge_id: 'challenge_1',
        credential: {
          id: 'credential-id',
          rawId: 'credential-id',
          response: {},
          type: 'public-key',
        },
        code_verifier: codeVerifier,
        channel: 'browser',
      }) as never
    );

    expect(response.status).toBe(200);
    expect(storedArtifact()).toMatchObject({
      metadata: { method: 'passkey', attempt_interaction_id: 'int-1' },
    });
  });

  it('verifies an email code and returns a direct-auth artifact bound to PKCE', async () => {
    const codeVerifier = 'email-code-verifier';
    const codeChallenge = await s256Challenge(codeVerifier);
    const issuedAt = Date.now() - 10_000;
    const challengeData = {
      challenge: 'hashed-email-code',
      userId: 'user_existing',
      email: 'user@example.com',
      metadata: {
        code_challenge: codeChallenge,
        client_id: 'web-client',
        channel: 'browser',
        scope: 'openid email',
        usage: 'login',
        transaction_id: 'attempt_1',
        issued_at: issuedAt,
      },
    };
    mocks.challengeStore.getChallengeRpc.mockResolvedValue(challengeData);
    mocks.challengeStore.consumeChallengeRpc.mockResolvedValue(challengeData);
    const { directEmailCodeVerifyHandler } = await import('../direct-auth');

    const response = await directEmailCodeVerifyHandler(
      enableEmailOtp(
        createContext({
          attempt_id: 'attempt_1',
          code: '123456',
          code_verifier: codeVerifier,
          channel: 'browser',
        })
      ) as never
    );
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      direct_auth_artifact: expect.any(String) as unknown,
      expires_in: 60,
      is_new_user: false,
    });
    expect(mocks.verifyEmailCodeHash).toHaveBeenCalledWith(
      '123456',
      'user@example.com',
      'attempt_1',
      issuedAt,
      'hashed-email-code',
      'otp-test-secret'
    );
    expect(mocks.challengeStore.getChallengeRpc).toHaveBeenCalledWith(
      'direct_email_code:attempt_1'
    );
    expect(mocks.challengeStore.consumeChallengeRpc).toHaveBeenCalledTimes(1);
    expect(mocks.coreAdapter.execute).toHaveBeenCalledWith(
      'UPDATE users_core SET email_verified = 1, last_login_at = ?, updated_at = ? WHERE id = ? AND tenant_id = ?',
      [expect.any(Number), expect.any(Number), 'user_existing', 'tenant_test']
    );
    expect(mocks.authCodeStore.storeCodeRpc).toHaveBeenCalledWith(
      expect.objectContaining({
        clientId: 'web-client',
        userId: 'user_existing',
        scope: 'openid email',
        codeChallenge,
      })
    );
  });

  describe('an invitation carried by email-code signup', () => {
    const invitation = {
      id: 'invite_1',
      token: 'invite-token',
      tenant_id: 'tenant_test',
      invited_email: null,
      role_id: null,
      group_id: 'grp_1',
      max_uses: -1,
      use_count: 7,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
    };
    const reserved = { invite_id: 'invite_1', invite_reservation_id: 'inr_1' };

    function sendContext(email: string) {
      return enableEmailOtp(
        createContext(
          {
            client_id: 'web-client',
            email,
            code_challenge: 'email-pkce-challenge',
            code_challenge_method: 'S256',
            channel: 'browser',
            invite_token: 'invite-token',
          },
          webHeaders()
        ),
        {
          'settings:tenant:tenant_test:authentication-methods': JSON.stringify({
            'authentication-methods.email_otp.login_enabled': true,
            'authentication-methods.email_otp.signup_enabled': true,
            // The code proves the email, so even a tenant that requires proof asks for nothing more.
            'authentication-methods.invitation.email_verification': 'required',
          }),
        }
      );
    }

    function storedCodeMetadata() {
      const stored = mocks.challengeStore.storeChallengeRpc.mock.calls
        .map(([request]) => request as { type?: string; metadata?: Record<string, unknown> })
        .find((request) => request.type === 'direct_email_code');
      return stored?.metadata ?? {};
    }

    beforeEach(() => {
      mocks.findActiveInvitationByToken.mockResolvedValue(invitation);
      mocks.reserveInvitationUse.mockResolvedValue({ status: 'reserved', reservationId: 'inr_1' });
      mocks.findInvitationReservation.mockResolvedValue(null);
      mocks.bindInvitationReservation.mockResolvedValue(true);
      mocks.findInvitationById.mockResolvedValue(invitation);
      mocks.claimInvitationReservation.mockResolvedValue(true);
      mocks.applyInvitationAssignments.mockResolvedValue({ orgMembership: { success: true } });
    });

    it("checks a sign-up an invitation moves to another tenant with that tenant's rules", async () => {
      mocks.findActiveInvitationByToken.mockResolvedValue({
        ...invitation,
        tenant_id: 'tenant_invited',
      });
      const { directEmailCodeSendHandler } = await import('../direct-auth');

      const context = enableEmailOtp(
        createContext(
          {
            client_id: 'web-client',
            email: 'new@example.com',
            code_challenge: 'email-pkce-challenge',
            code_challenge_method: 'S256',
            channel: 'browser',
            invite_token: 'invite-token',
          },
          webHeaders()
        ),
        {
          'settings:tenant:tenant_invited:authentication-methods': JSON.stringify({
            'authentication-methods.email_otp.login_enabled': true,
            'authentication-methods.email_otp.signup_enabled': true,
          }),
        }
      ) as unknown as { req: { header: ReturnType<typeof vi.fn> } };
      // The header is not read for this send: its body names the interaction (here none).
      const header = context.req.header.getMockImplementation() as (name: string) => unknown;
      context.req.header.mockImplementation((name: string) =>
        name.toLowerCase() === 'x-authrim-interaction-id' ? 'fi_other' : header(name)
      );
      await directEmailCodeSendHandler(context as never);

      expect(mocks.checkSignUpScreen).toHaveBeenCalledWith(
        expect.anything(),
        'tenant_invited',
        expect.objectContaining({ customFields: undefined, interactionId: null })
      );
    });

    it('reserves a use, held by the address, for a new address and records it on the code', async () => {
      const { directEmailCodeSendHandler } = await import('../direct-auth');

      const response = await directEmailCodeSendHandler(sendContext('new@example.com') as never);

      expect(response.status).toBe(200);
      expect(mocks.reserveInvitationUse).toHaveBeenCalledWith(mocks.coreAdapter, {
        invitationId: 'invite_1',
        tenantId: 'tenant_test',
        holder: await invitationHolderForEmail('new@example.com'),
        now: expect.any(Number) as unknown,
      });
      expect(mocks.reserveInvitationUse.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.userCore.createUser.mock.invocationCallOrder[0]
      );
      expect(storedCodeMetadata()).toMatchObject({ ...reserved, usage: 'signup' });
      expect(storedCodeMetadata()).not.toHaveProperty('invite_token');
      expect(mocks.bindInvitationReservation).toHaveBeenCalledWith(mocks.coreAdapter, {
        reservationId: 'inr_1',
        invitationId: 'invite_1',
        tenantId: 'tenant_test',
        userId: 'user_new',
      });
    });

    it('signs an existing account in without the invitation, answering as for any address', async () => {
      mocks.userPII.findByTenantAndEmail.mockResolvedValue({
        id: 'user_existing',
        email: 'user@example.com',
      });
      const { directEmailCodeSendHandler } = await import('../direct-auth');

      const response = await directEmailCodeSendHandler(sendContext('user@example.com') as never);
      const body = (await response.json()) as Record<string, unknown>;

      expect(response.status).toBe(200);
      expect(body).toMatchObject({ attempt_id: expect.any(String) as unknown, expires_in: 300 });
      expect(mocks.findInvitationReservation).toHaveBeenCalledWith(mocks.coreAdapter, {
        invitationId: 'invite_1',
        tenantId: 'tenant_test',
        holder: await invitationHolderForEmail('user@example.com'),
      });
      expect(mocks.reserveInvitationUse).not.toHaveBeenCalled();
      expect(storedCodeMetadata()).not.toHaveProperty('invite_id');
      expect(storedCodeMetadata()).not.toHaveProperty('invite_reservation_id');
    });

    it('keeps the invitation for a resent code to the account its own sign-up created', async () => {
      mocks.userPII.findByTenantAndEmail.mockResolvedValue({
        id: 'user_existing',
        email: 'user@example.com',
      });
      mocks.findInvitationReservation.mockResolvedValue({
        id: 'inr_1',
        status: 'reserved',
        user_id: 'user_existing',
        expires_at: Math.floor(Date.now() / 1000) + 600,
      });
      mocks.reserveInvitationUse.mockResolvedValue({ status: 'held', reservationId: 'inr_1' });
      const { directEmailCodeSendHandler } = await import('../direct-auth');

      const response = await directEmailCodeSendHandler(sendContext('user@example.com') as never);

      expect(response.status).toBe(200);
      expect(mocks.reserveInvitationUse).toHaveBeenCalledTimes(1);
      expect(storedCodeMetadata()).toMatchObject(reserved);
    });

    it.each([
      [
        'a use another sign-up holds by the address, never bound to this account',
        { user_id: null, expires_at: Math.floor(Date.now() / 1000) + 600 },
      ],
      [
        'a use bound to another account',
        { user_id: 'user_other', expires_at: Math.floor(Date.now() / 1000) + 600 },
      ],
      [
        'a use that expired unapplied',
        { user_id: 'user_existing', expires_at: Math.floor(Date.now() / 1000) - 1 },
      ],
    ])('does not give an existing account %s', async (_label, held) => {
      mocks.userPII.findByTenantAndEmail.mockResolvedValue({
        id: 'user_existing',
        email: 'user@example.com',
      });
      mocks.findInvitationReservation.mockResolvedValue({
        id: 'inr_1',
        status: 'reserved',
        ...held,
      });
      const { directEmailCodeSendHandler } = await import('../direct-auth');

      const response = await directEmailCodeSendHandler(sendContext('user@example.com') as never);

      expect(response.status).toBe(200);
      expect(mocks.reserveInvitationUse).not.toHaveBeenCalled();
      expect(storedCodeMetadata()).not.toHaveProperty('invite_id');
    });

    it('keeps the invitation for the resumed send of a sign-up whose account was being provisioned', async () => {
      storeSendResumeRecords();
      mocks.userPII.findByTenantAndEmail.mockResolvedValue({
        id: 'user_existing',
        email: 'user@example.com',
      });
      mocks.findInvitationReservation.mockResolvedValue({
        id: 'inr_1',
        status: 'reserved',
        user_id: null,
        expires_at: Math.floor(Date.now() / 1000) + 600,
      });
      mocks.reserveInvitationUse.mockResolvedValue({ status: 'held', reservationId: 'inr_1' });
      const { directEmailCodeSendHandler } = await import('../direct-auth');

      const response = await directEmailCodeSendHandler(sendContext('user@example.com') as never);

      expect(response.status).toBe(200);
      expect(storedCodeMetadata()).toMatchObject(reserved);
      expect(mocks.bindInvitationReservation).toHaveBeenCalledWith(
        mocks.coreAdapter,
        expect.objectContaining({ userId: 'user_existing' })
      );
    });

    it('does not take an applied use for an existing account', async () => {
      mocks.userPII.findByTenantAndEmail.mockResolvedValue({
        id: 'user_existing',
        email: 'user@example.com',
      });
      mocks.findInvitationReservation.mockResolvedValue({
        id: 'inr_1',
        status: 'applied',
        expires_at: 0,
      });
      const { directEmailCodeSendHandler } = await import('../direct-auth');

      const response = await directEmailCodeSendHandler(sendContext('user@example.com') as never);

      expect(response.status).toBe(200);
      expect(mocks.reserveInvitationUse).not.toHaveBeenCalled();
      expect(storedCodeMetadata()).not.toHaveProperty('invite_id');
    });

    it('answers a new address whose invitation has no use left as any send, creating and sending nothing', async () => {
      mocks.reserveInvitationUse.mockResolvedValue({ status: 'unavailable' });
      const { directEmailCodeSendHandler } = await import('../direct-auth');

      const response = await directEmailCodeSendHandler(sendContext('new@example.com') as never);
      const body = (await response.json()) as Record<string, unknown>;

      // The same answer an existing address gets, so the invitation reveals no account.
      expect(response.status).toBe(200);
      expect(body).toMatchObject({ attempt_id: expect.any(String) as unknown, expires_in: 300 });
      expect(mocks.userCore.createUser).not.toHaveBeenCalled();
      expect(storedCodeMetadata()).toEqual({});
      expect(mocks.emailNotifier.send).not.toHaveBeenCalled();
    });

    it('applies the reserved use to the user the code was sent to', async () => {
      const codeVerifier = 'invited-email-code-verifier';
      const challengeData = {
        challenge: 'hashed-email-code',
        userId: 'user_existing',
        email: 'user@example.com',
        metadata: {
          code_challenge: await s256Challenge(codeVerifier),
          client_id: 'web-client',
          channel: 'browser',
          usage: 'signup',
          transaction_id: 'attempt_invited',
          issued_at: Date.now() - 10_000,
          ...reserved,
        },
      };
      mocks.challengeStore.getChallengeRpc.mockResolvedValue(challengeData);
      mocks.challengeStore.consumeChallengeRpc.mockResolvedValue(challengeData);
      mocks.applyInvitationAssignments.mockResolvedValue({
        groupMembership: { success: false, error: 'Group not active' },
      });
      const { directEmailCodeVerifyHandler } = await import('../direct-auth');

      const response = await directEmailCodeVerifyHandler(
        enableEmailOtp(
          createContext({
            attempt_id: 'attempt_invited',
            code: '123456',
            code_verifier: codeVerifier,
            channel: 'browser',
            user_id: 'victim_user',
          })
        ) as never
      );

      expect(response.status).toBe(200);
      expect(mocks.claimInvitationReservation).toHaveBeenCalledWith(mocks.coreAdapter, {
        reservationId: 'inr_1',
        invitationId: 'invite_1',
        tenantId: 'tenant_test',
        userId: 'user_existing',
        now: expect.any(Number) as unknown,
      });
      expect(mocks.applyInvitationAssignments).toHaveBeenCalledWith(
        { metadata: mocks.coreAdapter, account: mocks.coreAdapter },
        {
          userId: 'user_existing',
          tenantId: 'tenant_test',
          roleId: null,
          groupId: 'grp_1',
          invitationId: 'invite_1',
          cache: undefined,
        }
      );
      // A failed optional assignment is logged; the sign-in still completes.
      expect(mocks.warn).toHaveBeenCalledWith(
        'Failed to join the group from invitation',
        expect.objectContaining({ invite_id: 'invite_1', error: 'Group not active' })
      );
    });

    it('uses the tenant database for the reservation and the account database for assignments when routed', async () => {
      const codeVerifier = 'routed-invited-email-code-verifier';
      const challengeData = {
        challenge: 'hashed-email-code',
        userId: 'user_existing',
        email: 'user@example.com',
        metadata: {
          code_challenge: await s256Challenge(codeVerifier),
          client_id: 'web-client',
          channel: 'browser',
          usage: 'signup',
          transaction_id: 'attempt_routed_invited',
          issued_at: Date.now() - 10_000,
          ...reserved,
        },
      };
      mocks.challengeStore.getChallengeRpc.mockResolvedValue(challengeData);
      mocks.challengeStore.consumeChallengeRpc.mockResolvedValue(challengeData);
      const context = enableEmailOtp(
        createContext({
          attempt_id: 'attempt_routed_invited',
          code: '123456',
          code_verifier: codeVerifier,
          channel: 'browser',
        })
      );
      context.get = vi.fn((key: string) => {
        if (key === 'tenantId') return 'tenant_test';
        if (key === 'tenantMetadataContext') {
          return { tenantId: 'tenant_test', route: { allocationScope: 'tenant_exclusive' } };
        }
        return undefined;
      }) as never;
      const { directEmailCodeVerifyHandler } = await import('../direct-auth');

      const response = await directEmailCodeVerifyHandler(context as never);

      expect(response.status).toBe(200);
      expect(mocks.claimInvitationReservation).toHaveBeenCalledWith(
        mocks.coreAdapter,
        expect.objectContaining({ userId: 'user_existing' })
      );
      expect(mocks.applyInvitationAssignments).toHaveBeenCalledWith(
        { metadata: mocks.coreAdapter, account: { adapter: 'tenant-core' } },
        expect.objectContaining({ userId: 'user_existing' })
      );
    });
  });

  it('verifies tenant-D1 email OTP with the routed Core projection and one focused update', async () => {
    const codeVerifier = 'tenant-d1-email-code-verifier';
    const codeChallenge = await s256Challenge(codeVerifier);
    const challengeData = {
      challenge: 'hashed-email-code',
      userId: 'user_existing',
      email: 'user@example.com',
      metadata: {
        code_challenge: codeChallenge,
        client_id: 'web-client',
        channel: 'browser',
        scope: 'openid email',
        usage: 'login',
        transaction_id: 'attempt_tenant_d1',
        issued_at: Date.now() - 10_000,
      },
    };
    mocks.challengeStore.getChallengeRpc.mockResolvedValue(challengeData);
    mocks.challengeStore.consumeChallengeRpc.mockResolvedValue(challengeData);
    const context = enableEmailOtp(
      createContext({
        attempt_id: 'attempt_tenant_d1',
        code: '123456',
        code_verifier: codeVerifier,
        channel: 'browser',
      })
    );
    context.get = vi.fn((key: string) => {
      if (key === 'tenantId') return 'tenant_test';
      if (key === 'tenantMetadataContext') {
        return { tenantId: 'tenant_test', route: { allocationScope: 'tenant_exclusive' } };
      }
      return undefined;
    }) as never;
    const { directEmailCodeVerifyHandler } = await import('../direct-auth');

    let release!: () => void;
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const pendingWrite = new Promise<void>((resolve) => {
      release = resolve;
    });
    mocks.markOtpLoginEmailVerified.mockImplementationOnce(async () => {
      started();
      await pendingWrite;
      return true;
    });
    const responsePromise = directEmailCodeVerifyHandler(context as never);
    await entered;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mocks.authCodeStore.storeCodeRpc).not.toHaveBeenCalled();
    release();
    const response = await responsePromise;

    expect(response.status).toBe(200);
    expect(mocks.resolveOtpAccountCoreDataContextByIdentifierFromHono).toHaveBeenCalledWith(
      context,
      {
        indexKind: 'account_id',
        identifier: 'account:user_existing',
        expectedAccountId: 'account:user_existing',
        expectedLegacyUserId: 'user_existing',
        trustedEmail: 'user@example.com',
      }
    );
    expect(mocks.userCore.findById).not.toHaveBeenCalled();
    expect(mocks.userPII.findById).not.toHaveBeenCalled();
    expect(mocks.markOtpLoginEmailVerified).toHaveBeenCalledWith(
      { adapter: 'tenant-core' },
      'tenant_test',
      'user_existing',
      expect.any(Number)
    );
    // The account proven: its unfinished sign-up's mark cleared in its own core store, before
    // the answer (whatever the code was for).
    expect(mocks.clearAccountRegistrationPending).toHaveBeenCalledWith(
      { adapter: 'tenant-core' },
      'tenant_test',
      'user_existing'
    );
    expect(mocks.clearAccountRegistrationPending.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.authCodeStore.storeCodeRpc.mock.invocationCallOrder[0]
    );
    expect(context.executionCtx.waitUntil).not.toHaveBeenCalled();
  });

  it('keeps an email-code challenge available after an invalid code', async () => {
    const codeVerifier = 'email-code-retry-verifier';
    const codeChallenge = await s256Challenge(codeVerifier);
    const challengeData = {
      challenge: 'hashed-email-code',
      userId: 'user_existing',
      email: 'user@example.com',
      metadata: {
        code_challenge: codeChallenge,
        client_id: 'web-client',
        channel: 'browser',
        scope: 'openid email',
        usage: 'login',
        transaction_id: 'attempt_retry',
        issued_at: Date.now() - 10_000,
      },
    };
    mocks.challengeStore.getChallengeRpc.mockResolvedValue(challengeData);
    mocks.challengeStore.consumeChallengeRpc.mockResolvedValue(challengeData);
    mocks.verifyEmailCodeHash.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const { directEmailCodeVerifyHandler } = await import('../direct-auth');
    const request = {
      attempt_id: 'attempt_retry',
      code: '123456',
      code_verifier: codeVerifier,
      channel: 'browser',
    };

    const invalidResponse = await directEmailCodeVerifyHandler(
      enableEmailOtp(createContext(request)) as never
    );

    expect(invalidResponse.ok).toBe(false);
    expect(mocks.challengeStore.consumeChallengeRpc).not.toHaveBeenCalled();
    // A wrong code proves nothing: the account stays an unfinished sign-up's.
    expect(mocks.clearAccountRegistrationPending).not.toHaveBeenCalled();

    const validResponse = await directEmailCodeVerifyHandler(
      enableEmailOtp(createContext(request)) as never
    );

    expect(validResponse.status).toBe(200);
    expect(mocks.challengeStore.getChallengeRpc).toHaveBeenCalledTimes(2);
    expect(mocks.challengeStore.consumeChallengeRpc).toHaveBeenCalledTimes(1);
    expect(mocks.clearAccountRegistrationPending).toHaveBeenCalledTimes(1);
  });

  it('signs in though the unfinished sign-up mark cannot be cleared (the clean-up checks again)', async () => {
    mocks.clearAccountRegistrationPending.mockRejectedValueOnce(new Error('core unavailable'));
    const codeVerifier = 'email-code-clear-failure-verifier';
    const codeChallenge = await s256Challenge(codeVerifier);
    const challengeData = {
      challenge: 'hashed-email-code',
      userId: 'user_existing',
      email: 'user@example.com',
      metadata: {
        code_challenge: codeChallenge,
        client_id: 'web-client',
        channel: 'browser',
        scope: 'openid email',
        usage: 'signup',
        transaction_id: 'attempt_clear_failure',
        issued_at: Date.now() - 10_000,
      },
    };
    mocks.challengeStore.getChallengeRpc.mockResolvedValue(challengeData);
    mocks.challengeStore.consumeChallengeRpc.mockResolvedValue(challengeData);
    mocks.verifyEmailCodeHash.mockResolvedValueOnce(true);
    const { directEmailCodeVerifyHandler } = await import('../direct-auth');
    const response = await directEmailCodeVerifyHandler(
      enableEmailOtp(
        createContext({
          attempt_id: 'attempt_clear_failure',
          code: '123456',
          code_verifier: codeVerifier,
          channel: 'browser',
        })
      ) as never
    );
    expect(response.status).toBe(200);
    expect(mocks.clearAccountRegistrationPending).toHaveBeenCalledTimes(1);
  });

  describe('a code sent again within an email-code sign-up', () => {
    // A challenge store that keeps what is stored, so a sign-up's first send, its resend and the
    // check of the resent code run against the same records.
    let records: Map<string, Record<string, unknown>>;
    const profile = { 'field.custom.department': 'Research' };

    beforeEach(() => {
      records = new Map();
      for (const id of ['challenge_mine', 'challenge_other']) {
        records.set(id, {
          id,
          tenantId: 'tenant_test',
          type: 'login',
          challenge: id,
          expiresAt: Date.now() + 600_000,
        });
      }
      mocks.challengeStore.storeChallengeRpc.mockImplementation(
        async (request: Record<string, unknown> & { id: string; ttl: number }) => {
          records.set(request.id, {
            ...request,
            expiresAt: Date.now() + request.ttl * 1000,
            consumed: false,
          });
          return { success: true };
        }
      );
      mocks.challengeStore.getChallengeRpc.mockImplementation(
        async (id: string) => records.get(id) ?? null
      );
      mocks.challengeStore.consumeChallengeRpc.mockImplementation(
        async (request: { id: string; type?: string }) => {
          const record = records.get(request.id);
          if (!record || record.type !== request.type) throw new Error('Challenge not found');
          records.delete(request.id);
          return record;
        }
      );
      mocks.challengeStore.deleteChallengeRpc.mockImplementation(async (id: string) => {
        records.delete(id);
      });
      mocks.validateRegistrationFieldSubmissionFromEnv.mockResolvedValue({
        ok: true,
        values: profile,
      });
    });

    function send(
      body: Record<string, unknown>,
      overrides: Record<string, boolean | string> = {},
      headers: Record<string, string> = {}
    ): Promise<Response> {
      return import('../direct-auth').then(({ directEmailCodeSendHandler }) =>
        directEmailCodeSendHandler(
          enableEmailOtp(
            createContext(
              {
                client_id: 'web-client',
                email: 'new@example.com',
                code_challenge_method: 'S256',
                channel: 'browser',
                authorization_challenge_id: 'challenge_mine',
                ...body,
              },
              { ...webHeaders(), ...headers }
            ),
            {},
            overrides
          ) as never
        )
      );
    }

    async function signUp(overrides: Record<string, boolean | string> = {}) {
      const first = await send(
        {
          code_challenge: await s256Challenge('first-verifier'),
          display_name: 'New Person',
          custom_fields: profile,
        },
        overrides
      );
      expect(first.status).toBe(200);
      expect(mocks.userCore.createUser).toHaveBeenCalledTimes(1);
      // From now on the address has the (not yet verified) account its sign-up created.
      mocks.userPII.findByTenantAndEmail.mockResolvedValue({
        id: 'user_new',
        email: 'new@example.com',
      });
      mocks.userCore.findById.mockResolvedValue({
        id: 'user_new',
        is_active: true,
        email_verified: false,
        created_at: Date.now(),
      });
    }

    function storedCodes() {
      return [...records.values()].filter(
        (record) => record.type === 'direct_email_code'
      ) as Array<{
        id: string;
        userId: string;
        metadata: Record<string, unknown>;
      }>;
    }

    it('sends the resend of a sign-up where email code may sign up but not sign in', async () => {
      const loginOff = { 'authentication-methods.email_otp.login_enabled': false };
      await signUp(loginOff);
      mocks.emailNotifier.send.mockClear();

      // As the Login UIs send it again: same address, client and challenge, a new PKCE.
      const resent = await send(
        { code_challenge: await s256Challenge('second-verifier') },
        loginOff
      );

      expect(resent.status).toBe(200);
      const codes = storedCodes();
      expect(codes).toHaveLength(2);
      expect(codes[1].userId).toBe('user_new');
      expect(codes[1].metadata).toMatchObject({ usage: 'signup', custom_fields: profile });
      expect(mocks.emailNotifier.send).toHaveBeenCalledTimes(1);
      // Nothing is checked or created again for it.
      expect(mocks.userCore.createUser).toHaveBeenCalledTimes(1);
      expect(mocks.checkSignUpScreen).toHaveBeenCalledTimes(1);
    });

    it('gives the account the sign-up profile when the resent code is the one verified', async () => {
      await signUp();
      const resent = await send({ code_challenge: await s256Challenge('second-verifier') });
      const resentBody: { attempt_id: string } = await resent.json();
      const attemptId = resentBody.attempt_id;
      expect(records.has(`direct_email_code:${attemptId}`)).toBe(true);
      const { directEmailCodeVerifyHandler } = await import('../direct-auth');

      const verified = await directEmailCodeVerifyHandler(
        enableEmailOtp(
          createContext({
            attempt_id: attemptId,
            code: '123456',
            code_verifier: 'second-verifier',
            channel: 'browser',
          })
        ) as never
      );

      expect(verified.status).toBe(200);
      expect(mocks.persistRegistrationFieldValuesFromEnv).toHaveBeenCalledWith(
        expect.anything(),
        'tenant_test',
        'user_new',
        profile
      );
    });

    it('takes the profile the sign-up checked, not one a resend brings', async () => {
      await signUp();

      await send({
        code_challenge: await s256Challenge('second-verifier'),
        custom_fields: { 'field.custom.department': 'Elsewhere' },
      });

      expect(storedCodes()[1].metadata).toMatchObject({ usage: 'signup', custom_fields: profile });
      expect(mocks.validateRegistrationFieldSubmissionFromEnv).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['another authorization challenge', { authorization_challenge_id: 'challenge_other' }],
      ['another client', { client_id: 'other-client' }],
      ['another Flow interaction', { runtime_interaction_id: 'interaction_other' }],
    ])(
      'does not let a send from %s continue the sign-up',
      async (_label, other: Record<string, unknown>) => {
        mocks.getClient.mockResolvedValue({
          client_id: other.client_id ?? 'web-client',
          application_type: 'web',
          allowed_redirect_origins: ['https://app.example.com'],
        });
        const loginOff = { 'authentication-methods.email_otp.login_enabled': false };
        await signUp(loginOff);
        mocks.emailNotifier.send.mockClear();

        // Where email code may not sign in, a send that is not the sign-up's sends nothing.
        const blocked = await send(
          { code_challenge: await s256Challenge('intruder-verifier'), ...other },
          loginOff
        );
        expect(blocked.status).toBe(200);
        expect(storedCodes()).toHaveLength(1);
        expect(mocks.emailNotifier.send).not.toHaveBeenCalled();

        // Where it may, the send is a sign-in to the account, carrying nothing of the sign-up.
        const signIn = await send({
          code_challenge: await s256Challenge('intruder-verifier'),
          ...other,
        });
        expect(signIn.status).toBe(200);
        const codes = storedCodes();
        expect(codes).toHaveLength(2);
        expect(codes[1].metadata.usage).toBe('login');
        expect(codes[1].metadata).not.toHaveProperty('custom_fields');
      }
    );

    it('asks a resend for the human verification a code to an existing account needs', async () => {
      // A tenant that asks login (not sign-up) for a token; the client names the sign-up screen.
      const loginProof = {
        'authentication-methods.human_verification.provider':
          'human-verification-cloudflare-turnstile',
        'authentication-methods.human_verification.login_enabled': true,
      };
      const signupScreen = { 'X-Authrim-Human-Verification-Action': 'signup' };
      await send(
        { code_challenge: await s256Challenge('first-verifier'), custom_fields: profile },
        loginProof,
        signupScreen
      );
      expect(mocks.verifyHumanVerificationForAction).toHaveBeenLastCalledWith(
        expect.anything(),
        'signup',
        undefined,
        []
      );
      mocks.userPII.findByTenantAndEmail.mockResolvedValue({
        id: 'user_new',
        email: 'new@example.com',
      });
      mocks.userCore.findById.mockResolvedValue({
        id: 'user_new',
        is_active: true,
        email_verified: false,
        created_at: Date.now(),
      });

      // A token is asked for whenever the screen or any of the other uses asks for one.
      mocks.verifyHumanVerificationForAction.mockImplementation(
        async (
          c: { env: { SETTINGS?: { get: (key: string) => Promise<string | null> } } },
          action: string,
          responseToken: unknown,
          alsoRequiredFor: string[] = []
        ) => {
          const raw = await c.env.SETTINGS?.get(
            'settings:tenant:tenant_test:authentication-methods'
          );
          const settings = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
          const required =
            Boolean(settings['authentication-methods.human_verification.provider']) &&
            [action, ...alsoRequiredFor].some(
              (use) => settings[`authentication-methods.human_verification.${use}_enabled`] === true
            );
          if (!required || responseToken) return null;
          return Response.json({ error: 'human_verification_required' }, { status: 400 });
        }
      );
      mocks.emailNotifier.send.mockClear();

      await send(
        { code_challenge: await s256Challenge('second-verifier') },
        loginProof,
        signupScreen
      );

      // As before it was a sign-up: the screen's token, and the one a sign-in needs, so a resend
      // without a token sends nothing.
      expect(mocks.verifyHumanVerificationForAction).toHaveBeenLastCalledWith(
        expect.anything(),
        'signup',
        undefined,
        ['login']
      );
      expect(storedCodes()).toHaveLength(1);
      expect(mocks.emailNotifier.send).not.toHaveBeenCalled();

      // With one, it is sent, as the sign-up.
      await send(
        {
          code_challenge: await s256Challenge('third-verifier'),
          human_verification_response: 'token',
        },
        loginProof,
        signupScreen
      );
      expect(storedCodes()).toHaveLength(2);
      expect(storedCodes()[1].metadata.usage).toBe('signup');
      expect(mocks.emailNotifier.send).toHaveBeenCalledTimes(1);
    });

    it('signs in once the account is verified, whoever sends', async () => {
      await signUp();
      mocks.userCore.findById.mockResolvedValue({
        id: 'user_new',
        is_active: true,
        email_verified: true,
        created_at: Date.now(),
      });

      await send({ code_challenge: await s256Challenge('later-verifier') });

      const codes = storedCodes();
      expect(codes[1].metadata.usage).toBe('login');
      expect(codes[1].metadata).not.toHaveProperty('custom_fields');
    });

    it('signs in for a sign-up made with neither a challenge nor a Flow interaction', async () => {
      await send({
        code_challenge: await s256Challenge('first-verifier'),
        authorization_challenge_id: undefined,
        custom_fields: profile,
      });
      expect([...records.keys()].some((id) => id.startsWith('direct_email_signup:'))).toBe(false);
      mocks.userPII.findByTenantAndEmail.mockResolvedValue({
        id: 'user_new',
        email: 'new@example.com',
      });

      await send({
        code_challenge: await s256Challenge('second-verifier'),
        authorization_challenge_id: undefined,
      });

      expect(storedCodes()[1].metadata.usage).toBe('login');
    });

    it('records the checked profile of a resumed sign-up for its resend', async () => {
      const tenantExclusive = (context: ReturnType<typeof createContext>) => {
        context.get = vi.fn((key: string) => {
          if (key === 'tenantId') return 'tenant_test';
          if (key === 'tenantMetadataContext') {
            return { tenantId: 'tenant_test', route: { allocationScope: 'tenant_exclusive' } };
          }
          return undefined;
        }) as never;
        return context;
      };
      const sendExclusive = async (body: Record<string, unknown>) => {
        const { directEmailCodeSendHandler } = await import('../direct-auth');
        return directEmailCodeSendHandler(
          tenantExclusive(
            enableEmailOtp(
              createContext(
                {
                  client_id: 'web-client',
                  email: 'user@example.com',
                  code_challenge: await s256Challenge('first-verifier'),
                  code_challenge_method: 'S256',
                  channel: 'browser',
                  authorization_challenge_id: 'challenge_mine',
                  ...body,
                },
                webHeaders()
              )
            )
          ) as never
        );
      };
      mocks.resolveOtpAccountCoreDataContextByIdentifierFromHono.mockRejectedValueOnce(
        new Error('account_data_route_not_found')
      );
      mocks.provisionTenantD1EmailAccount.mockResolvedValueOnce({
        status: 'pending',
        response: Response.json({ status: 'provisioning' }, { status: 202 }),
      });
      const sent = { 'field.custom.department': 'as typed' };

      // The first send stops while the account is provisioned; nothing is kept for its resend yet.
      expect((await sendExclusive({ custom_fields: sent })).status).toBe(202);
      expect([...records.keys()].some((id) => id.startsWith('direct_email_signup:'))).toBe(false);

      // The same send again, once the account exists, with its attributes, checked again.
      const resumed = await sendExclusive({ custom_fields: sent });
      expect(resumed.status).toBe(200);
      expect(mocks.validateRegistrationFieldSubmissionFromEnv).toHaveBeenCalledTimes(2);
      expect(storedCodes()).toHaveLength(1);
      expect(storedCodes()[0].metadata).toMatchObject({ usage: 'signup', custom_fields: profile });

      // Its resend is the sign-up still, with the profile that check gave (not what it sends).
      await sendExclusive({
        code_challenge: await s256Challenge('second-verifier'),
        custom_fields: { 'field.custom.department': 'Elsewhere' },
      });
      expect(mocks.validateRegistrationFieldSubmissionFromEnv).toHaveBeenCalledTimes(2);
      expect(storedCodes()[1].metadata).toMatchObject({ usage: 'signup', custom_fields: profile });
    });
  });
});

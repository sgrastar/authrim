/**
 * Login UI Client Auto-Creation Module
 *
 * Creates an OAuth client for the Login UI during deployment.
 * The Login UI needs its own client_id for SDK integration and
 * OAuth callback handling.
 *
 * Flow:
 * 1. After workers are deployed, Admin API is available
 * 2. Request a short-lived setup machine Admin token when setup machine keys exist
 * 3. Check if Login UI client already exists
 * 4. Create client via POST /api/admin/clients with Bearer token
 * 5. Return client_id for inclusion in ui.env
 */

import { createHash } from 'node:crypto';

import {
  fetchWithTimeout,
  readResponseJsonWithLimit,
  readResponseTextWithLimit,
} from './http-limits.js';
import { buildBrowserClientMetadata } from './browser-client-metadata.js';
import {
  requestAdminMachineAccessToken,
  setupMachineKeyFilesExist,
} from './admin-machine-access.js';

// =============================================================================
// Types
// =============================================================================

export interface LoginUiClientConfig {
  /** API base URL (e.g., https://prod-ar-router.workers.dev) */
  apiBaseUrl: string;
  /**
   * Candidate API base URLs for tenant-scoped setup/admin calls.
   * The first reachable candidate that can issue a setup machine token and
   * serve Admin API requests is used for this provisioning operation.
   */
  apiBaseUrls?: string[];
  /** Canonical Login UI execution origin (e.g., https://auth.example.com) */
  loginUiUrl: string;
  /** Directory containing setup machine Admin Machine Access keys. */
  keysDir: string;
  /** Optional short-lived scoped Admin Machine Access token. */
  adminBearerToken?: string;
  /** Progress callback */
  onProgress?: (message: string) => void;
  /** Optional tenant ID for tenant-scoped admin APIs */
  tenantId?: string;
  /**
   * Distinguishes this attempt's create request from earlier ones. The server replays the stored
   * response for a repeated Idempotency-Key, including a failure, so a retry after a failed
   * attempt (for example once a misconfiguration is fixed) needs a fresh key.
   */
  idempotencyKeySalt?: string;
  /** Retry delay override for tests/debugging */
  retryDelayMs?: number;
  /** Retry count override for tests/debugging */
  maxRetries?: number;
  /**
   * How long to keep retrying while the runtime lookup registry is still propagating, counted
   * from the first such answer. A new environment can need a few minutes; the wait is on top of
   * `maxRetries`, which bounds every other temporary error. Override for tests/debugging.
   */
  propagationWaitMs?: number;
  /** Clock override for tests. */
  now?: () => number;
}

export interface LoginUiClientResult {
  /** Whether the operation succeeded */
  success: boolean;
  /** The client_id of the Login UI client */
  clientId?: string;
  /** Whether the client already existed */
  alreadyExists?: boolean;
  /** Error message if failed */
  error?: string;
}

export function shouldReportLoginUiClientWarning(error?: string | null): boolean {
  const normalized = String(error || '')
    .trim()
    .toLowerCase();
  return normalized.length > 0 && !normalized.includes('fetch failed');
}

const LOGIN_UI_CLIENT_MAX_RETRIES = 8;
const LOGIN_UI_CLIENT_RETRY_BASE_DELAY_MS = 2000;
const LOGIN_UI_CLIENT_PROPAGATION_WAIT_MS = 5 * 60 * 1000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableLoginUiClientError(error?: string | null): boolean {
  const normalized = String(error || '')
    .trim()
    .toLowerCase();

  if (!normalized) return false;
  // The release mutation fence is deterministic. Retrying it as router propagation wastes the
  // full readiness window and hides the real ordering/configuration error from the operator.
  if (
    normalized.includes('admin_mutation_paused_for_release') ||
    normalized.includes('control_plane_release_rollout_unavailable')
  ) {
    return false;
  }

  return (
    normalized.includes('fetch failed') ||
    normalized.includes('workers_dev_script_not_found') ||
    normalized.includes('error 1042') ||
    normalized.includes('no workers script was found') ||
    normalized.includes('timed out') ||
    normalized.includes('timeout') ||
    normalized.includes('temporarily unavailable') ||
    normalized.includes('bad gateway') ||
    normalized.includes('service unavailable') ||
    normalized.includes('gateway timeout') ||
    normalized.includes('lookup_registry_snapshot_unavailable') ||
    normalized.includes('lookup_registry_public_jwks_unavailable') ||
    normalized.includes('lookup_registry_generation_mismatch') ||
    normalized.includes('connection reset') ||
    normalized.includes('econnreset') ||
    normalized.includes('enotfound') ||
    normalized.includes('eai_again')
  );
}

/** The registry of a new environment is still being published: waiting is the whole remedy. */
function isLookupRegistryPropagationError(error: string): boolean {
  return error.toLowerCase().includes('lookup_registry_');
}

function describeLoginUiClientRetry(error: string): string {
  if (isLookupRegistryPropagationError(error)) {
    return 'Login UI client request is waiting for the runtime lookup registry to propagate';
  }
  return 'Login UI client request hit a temporary router readiness error';
}

interface AdminClientListResponse {
  clients: Array<{
    client_id: string;
    client_name: string;
    redirect_uris?: string[];
    grant_types: string[];
    is_trusted?: boolean;
    skip_consent?: boolean;
    description?: string | null;
    token_endpoint_auth_method?: string;
    require_pkce?: boolean;
    browser_public_client_mode?: string;
    browser_refresh_token_policy?: string;
  }>;
  pagination: {
    total: number;
  };
}

interface AdminClientCreateResponse {
  client: {
    client_id: string;
    client_name: string;
    client_secret?: string;
  };
}

function normalizeApiBaseUrl(url: string): string | null {
  const trimmed = url.trim();
  if (!trimmed) return null;

  try {
    return new URL(trimmed).origin;
  } catch {
    return trimmed.replace(/\/+$/, '');
  }
}

function buildApiBaseUrlCandidates(primary: string, candidates?: string[]): string[] {
  const seen = new Set<string>();
  // Purpose-aware tenant candidates must be attempted before a legacy/environment fallback.
  // The fallback remains available because this flow verifies token issuance and the Admin API
  // end to end before accepting a candidate.
  return [...(candidates ?? []), primary].reduce<string[]>((list, candidate) => {
    const normalized = normalizeApiBaseUrl(candidate);
    if (!normalized || seen.has(normalized)) {
      return list;
    }
    seen.add(normalized);
    list.push(normalized);
    return list;
  }, []);
}

// =============================================================================
// Constants
// =============================================================================

/** Client name used for the Login UI */
export const LOGIN_UI_CLIENT_NAME = 'Login UI';
export const LOGIN_UI_CLIENT_DESCRIPTION =
  'System-managed public OAuth client used by the built-in Authrim Login UI.';

function buildCreateIdempotencyKey(loginUiUrl: string, tenantId?: string, salt?: string): string {
  const digest = createHash('sha256')
    .update(
      JSON.stringify({
        operation: 'ensure-login-ui-client-v1',
        tenantId: tenantId?.trim() || 'default',
        loginUiOrigin: normalizeApiBaseUrl(loginUiUrl),
        ...(salt ? { salt } : {}),
      })
    )
    .digest('hex')
    .slice(0, 32);
  return `setup-login-ui-${digest}`;
}

// =============================================================================
// Implementation
// =============================================================================

/**
 * Build the redirect URIs for the Login UI client
 */
export function buildRedirectUris(loginUiUrl: string): string[] {
  // Remove trailing slash
  const baseUrl = loginUiUrl.replace(/\/$/, '');

  return [
    `${baseUrl}/callback`,
    `${baseUrl}/reauth/callback`,
    `${baseUrl}/device/callback`,
    `${baseUrl}/ciba/callback`,
  ];
}

/**
 * The body of both the create and the update request. ar-management registers the same client
 * for tenants made through the Admin API; a test pins the two together.
 */
export function buildLoginUiClientRequestBody(loginUiUrl: string) {
  return buildBrowserClientMetadata({
    clientName: LOGIN_UI_CLIENT_NAME,
    description: LOGIN_UI_CLIENT_DESCRIPTION,
    redirectUris: buildRedirectUris(loginUiUrl),
    sessionProfile: 'managed_browser_session',
  });
}

export async function resolveAdminBearerToken(options: {
  apiBaseUrl: string;
  keysDir: string;
  adminBearerToken?: string;
  tenantId?: string;
  onProgress?: (message: string) => void;
}): Promise<string> {
  if (options.adminBearerToken?.trim()) {
    return options.adminBearerToken.trim();
  }
  if (setupMachineKeyFilesExist(options.keysDir)) {
    options.onProgress?.('Requesting setup machine Admin token...');
    const token = await requestAdminMachineAccessToken({
      apiBaseUrl: options.apiBaseUrl,
      keysDir: options.keysDir,
      tenantId: options.tenantId,
    });
    return token.accessToken;
  }

  throw new Error(`Setup machine keys not found: ${options.keysDir}`);
}

interface ExistingClientInfo {
  clientId: string;
  needsMigration: boolean;
}

function sameStringSet(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value) => right.includes(value));
}

/**
 * Check if a Login UI client already exists.
 * Returns client_id and whether migration to public client is needed.
 */
async function findExistingClient(
  apiBaseUrl: string,
  adminSecret: string,
  loginUiUrl: string,
  tenantId?: string
): Promise<ExistingClientInfo | null> {
  const response = await fetchWithTimeout(
    `${apiBaseUrl}/api/admin/clients?search=${encodeURIComponent(LOGIN_UI_CLIENT_NAME)}&limit=10`,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${adminSecret}`,
        Accept: 'application/json',
        ...(tenantId ? { 'X-Tenant-Id': tenantId } : {}),
      },
    }
  );

  if (!response.ok) {
    const errorBody = await readResponseTextWithLimit(response).catch(() => 'Unknown error');
    throw new Error(`Failed to check Login UI client (${response.status}): ${errorBody}`);
  }

  const data = await readResponseJsonWithLimit<AdminClientListResponse>(response);
  const existing = data.clients?.find(
    (c) => c.client_name === LOGIN_UI_CLIENT_NAME && c.is_trusted === true
  );

  if (!existing) return null;

  return {
    clientId: existing.client_id,
    needsMigration:
      existing.token_endpoint_auth_method !== 'none' ||
      existing.require_pkce !== true ||
      existing.browser_refresh_token_policy !== 'disabled' ||
      existing.description !== LOGIN_UI_CLIENT_DESCRIPTION ||
      (Array.isArray(existing.redirect_uris) &&
        !sameStringSet(existing.redirect_uris, buildRedirectUris(loginUiUrl))),
  };
}

/**
 * Update an existing Login UI client to use public client configuration.
 * Migrates from client_secret_basic to none + require_pkce.
 */
async function updateClientToPublic(
  apiBaseUrl: string,
  adminSecret: string,
  clientId: string,
  loginUiUrl: string,
  tenantId?: string
): Promise<void> {
  const response = await fetchWithTimeout(`${apiBaseUrl}/api/admin/clients/${clientId}`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${adminSecret}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(tenantId ? { 'X-Tenant-Id': tenantId } : {}),
    },
    body: JSON.stringify(buildLoginUiClientRequestBody(loginUiUrl)),
  });

  if (!response.ok) {
    const errorBody = await readResponseTextWithLimit(response).catch(() => 'Unknown error');
    throw new Error(
      `Failed to update Login UI client to public client (${response.status}): ${errorBody}`
    );
  }
}

/**
 * Create a new Login UI client via Admin API
 */
async function createClient(
  apiBaseUrl: string,
  adminSecret: string,
  loginUiUrl: string,
  tenantId?: string,
  idempotencyKeySalt?: string
): Promise<string> {
  const response = await fetchWithTimeout(`${apiBaseUrl}/api/admin/clients`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${adminSecret}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'Idempotency-Key': buildCreateIdempotencyKey(loginUiUrl, tenantId, idempotencyKeySalt),
      ...(tenantId ? { 'X-Tenant-Id': tenantId } : {}),
    },
    body: JSON.stringify(buildLoginUiClientRequestBody(loginUiUrl)),
  });

  if (!response.ok) {
    const errorBody = await readResponseTextWithLimit(response).catch(() => 'Unknown error');
    throw new Error(`Failed to create Login UI client (${response.status}): ${errorBody}`);
  }

  const data = await readResponseJsonWithLimit<AdminClientCreateResponse>(response);
  return data.client.client_id;
}

/**
 * Ensure a Login UI OAuth client exists, creating one if necessary.
 *
 * This is idempotent: if a client named "Login UI" with is_trusted=true
 * already exists, its client_id is returned. Its public-client metadata and
 * callback origins are reconciled when the canonical Login UI origin changes.
 */
export async function ensureLoginUiClient(
  config: LoginUiClientConfig
): Promise<LoginUiClientResult> {
  const {
    apiBaseUrl,
    apiBaseUrls,
    loginUiUrl,
    keysDir,
    adminBearerToken: providedAdminBearerToken,
    onProgress,
    tenantId,
    idempotencyKeySalt,
    retryDelayMs = LOGIN_UI_CLIENT_RETRY_BASE_DELAY_MS,
    maxRetries = LOGIN_UI_CLIENT_MAX_RETRIES,
    propagationWaitMs = LOGIN_UI_CLIENT_PROPAGATION_WAIT_MS,
    now = Date.now,
  } = config;
  const apiCandidates = buildApiBaseUrlCandidates(apiBaseUrl, apiBaseUrls);

  try {
    const adminBearerTokens = new Map<string, string>();

    // Set at the first "registry is propagating" answer; attempts made while it runs do not
    // use up `maxRetries`.
    let propagationDeadlineAt: number | null = null;
    let propagationAnnounced = false;
    let attempt = 0;
    // Rounds that ended in another temporary error; only these count against `maxRetries`.
    let ordinaryFailures = 0;
    for (;;) {
      attempt += 1;
      let retryableError: string | null = null;
      // Kept apart from `retryableError`: a later API candidate's error must not hide it.
      let propagationError: string | null = null;
      let lastError: string | null = null;

      for (const candidateApiBaseUrl of apiCandidates) {
        try {
          let adminBearerToken = adminBearerTokens.get(candidateApiBaseUrl);
          if (!adminBearerToken) {
            adminBearerToken = await resolveAdminBearerToken({
              apiBaseUrl: candidateApiBaseUrl,
              keysDir,
              adminBearerToken: providedAdminBearerToken,
              tenantId,
              onProgress,
            });
            adminBearerTokens.set(candidateApiBaseUrl, adminBearerToken);
          }

          onProgress?.('Checking for existing Login UI client...');
          const existingClient = await findExistingClient(
            candidateApiBaseUrl,
            adminBearerToken,
            loginUiUrl,
            tenantId
          );

          if (existingClient) {
            if (existingClient.needsMigration) {
              onProgress?.(
                `Migrating Login UI client to public client: ${existingClient.clientId}`
              );
              await updateClientToPublic(
                candidateApiBaseUrl,
                adminBearerToken,
                existingClient.clientId,
                loginUiUrl,
                tenantId
              );
              onProgress?.(
                'Login UI client migrated to public client (token_endpoint_auth_method=none, require_pkce=true)'
              );
            } else {
              onProgress?.(`Login UI client already exists: ${existingClient.clientId}`);
            }
            return {
              success: true,
              clientId: existingClient.clientId,
              alreadyExists: true,
            };
          }

          onProgress?.('Creating Login UI OAuth client...');
          const clientId = await createClient(
            candidateApiBaseUrl,
            adminBearerToken,
            loginUiUrl,
            tenantId,
            idempotencyKeySalt
          );

          onProgress?.(`Login UI client created: ${clientId}`);
          return {
            success: true,
            clientId,
            alreadyExists: false,
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          lastError = apiCandidates.length > 1 ? `${candidateApiBaseUrl}: ${message}` : message;
          adminBearerTokens.delete(candidateApiBaseUrl);

          if (isRetryableLoginUiClientError(message)) {
            retryableError = lastError;
            if (isLookupRegistryPropagationError(message) && propagationWaitMs > 0) {
              propagationError ??= lastError;
              // The wait runs from the first such answer, not from the end of the round.
              propagationDeadlineAt ??= now() + propagationWaitMs;
            }
          }
        }
      }

      const retryReason = retryableError;
      if (retryReason === null) {
        return {
          success: false,
          error: lastError || 'Login UI client creation failed',
        };
      }

      const delayMs = Math.min(retryDelayMs * attempt, 10000);
      if (propagationError !== null && propagationDeadlineAt !== null) {
        const remainingMs = propagationDeadlineAt - now();
        if (remainingMs > 0) {
          if (!propagationAnnounced) {
            propagationAnnounced = true;
            onProgress?.(
              `Paused: the runtime lookup registry of this environment is still propagating, which is normal right after it is created. Setup keeps retrying on its own for up to ${Math.ceil(propagationWaitMs / 60000)} minute(s); nothing needs to be rerun.`
            );
          }
          const waitMs = Math.min(delayMs, remainingMs);
          onProgress?.(
            `${describeLoginUiClientRetry(propagationError)} (${Math.ceil(remainingMs / 1000)}s left). Retrying in ${Math.ceil(waitMs / 1000)}s...`
          );
          await sleep(waitMs);
          continue;
        }
        return {
          success: false,
          error: `${propagationError} (the runtime lookup registry did not finish propagating within ${Math.ceil(propagationWaitMs / 60000)} minute(s))`,
        };
      }

      ordinaryFailures += 1;
      if (ordinaryFailures >= maxRetries) {
        return {
          success: false,
          error: lastError || 'Login UI client creation failed',
        };
      }
      onProgress?.(
        `${describeLoginUiClientRetry(retryReason)}. Retrying in ${Math.ceil(delayMs / 1000)}s...`
      );
      await sleep(delayMs);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      success: false,
      error: message,
    };
  }
}

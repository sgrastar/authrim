/**
 * Account API token management as setup's cf profile.
 *
 * A cf OAuth session cannot put any API token permission group on a token it creates, so in cf
 * mode no token can manage tokens for setup. The bootstrap flows still run unchanged, but with
 * this authority: reads, creates and deletes run as the profile (`cfProfileTokenOps`), and the
 * bootstrap credential is a ticket that only names the run (`mintBootstrapTicket`). Calls made
 * with a token itself (verifying it, probing an issued child) still go over HTTP.
 *
 * cf failures map onto the HTTP authority's error codes, so the flows classify them the same way:
 * an HTTP status cf reports becomes `cloudflare_token_api_http_<status>`, and a failure without
 * one (timeout, unreadable output, cf exiting) is `cloudflare_token_api_response_lost`, which the
 * flows treat as an unknown outcome.
 */
import { CfCliError } from './cf-cli.js';
import { cfProfileTokenAccount, cfProfileTokenOps, type CfTokenOps } from './cf-session.js';
import {
  CLOUDFLARE_TOKEN_API_RETRY_DELAYS_MS,
  CloudflareTokenAuthorityHttpClient,
  CloudflareTokenBootstrapError,
  hasAccountBootstrapPolicy,
  isRetryableTokenApiStatus,
  MAX_TOKEN_INVENTORY_PAGES,
  MAX_TOKEN_INVENTORY_RECORDS,
  TOKEN_ID,
  TOKEN_INVENTORY_PAGE_SIZE,
  validatedTokenInventoryRecord,
  type CloudflareTokenApiOperation,
  type CloudflareTokenAuthority,
  type CloudflareTokenCapability,
  type CloudflareTokenOwnership,
  type CloudflareTokenPermissionGroup,
  type CloudflareTokenPolicy,
  type CloudflareTokenRecord,
  type ControlTokenResourceClass,
} from './cloudflare-control-token-bootstrap.js';

/** The HTTP status cf prints for an API error, such as `404 Not Found · HTTP /accounts/...`. */
const CF_HTTP_STATUS = /\b([1-5]\d{2}) [A-Za-z][A-Za-z -]*· HTTP\b/u;

function cfHttpStatus(error: CfCliError): number | null {
  const match = CF_HTTP_STATUS.exec(error.detail);
  return match ? Number(match[1]) : null;
}

/** A cf failure as the error the HTTP authority would have thrown. */
export function cfTokenApiError(
  error: unknown,
  operation: CloudflareTokenApiOperation
): CloudflareTokenBootstrapError {
  if (error instanceof CloudflareTokenBootstrapError) return error;
  if (error instanceof CfCliError) {
    const status = cfHttpStatus(error);
    if (status !== null) {
      return new CloudflareTokenBootstrapError(
        `cloudflare_token_api_http_${status}`,
        false,
        undefined,
        false,
        operation
      );
    }
  }
  // No HTTP status: a timeout, cf exiting, or a JSON `error` result, which cf also prints when a
  // successful response had an unreadable body. The request may have taken effect.
  return new CloudflareTokenBootstrapError('cloudflare_token_api_response_lost');
}

function retryable(error: CloudflareTokenBootstrapError): boolean {
  if (error.code === 'cloudflare_token_api_response_lost') return true;
  const match = /^cloudflare_token_api_http_(\d{3})$/u.exec(error.code);
  return match !== null && isRetryableTokenApiStatus(Number(match[1]));
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function invalidInventory(): never {
  throw new CloudflareTokenBootstrapError('cloudflare_token_inventory_invalid', true);
}

export class CfProfileTokenAuthority implements CloudflareTokenAuthority {
  readonly managesTokensAsProfile = true;
  private readonly accountId: string;
  private readonly http: CloudflareTokenAuthorityHttpClient;
  private readonly ops: CfTokenOps;
  private readonly retryDelaysMs: readonly number[];
  private readonly wait: (delayMs: number) => Promise<void>;

  constructor(input: {
    accountId: string;
    /** The run's bootstrap credential (a ticket, or a token-management token an operator gave). */
    bootstrapToken: string;
    fetcher?: typeof fetch;
    ops?: CfTokenOps;
    retryDelaysMs?: readonly number[];
    wait?: (delayMs: number) => Promise<void>;
  }) {
    this.accountId = input.accountId;
    this.http = new CloudflareTokenAuthorityHttpClient({
      accountId: input.accountId,
      ownership: 'account',
      bootstrapToken: input.bootstrapToken,
      fetcher: input.fetcher,
    });
    this.ops = input.ops ?? cfProfileTokenOps(input.accountId);
    this.retryDelaysMs = input.retryDelaysMs ?? CLOUDFLARE_TOKEN_API_RETRY_DELAYS_MS;
    this.wait = input.wait ?? ((delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)));
  }

  /** Runs a read, retrying a transient failure like the HTTP authority does. */
  private async read<T>(operation: CloudflareTokenApiOperation, run: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await run();
      } catch (cause) {
        const error = cfTokenApiError(cause, operation);
        const delay = this.retryDelaysMs[attempt];
        if (delay === undefined || !retryable(error)) throw error;
        await this.wait(delay);
      }
    }
  }

  verifySelf() {
    return this.http.verifySelf();
  }

  async getToken(tokenId: string): Promise<CloudflareTokenRecord | null> {
    if (!TOKEN_ID.test(tokenId)) throw new Error('cloudflare_token_id_invalid');
    try {
      const raw = await this.read('read_token', () => this.ops.get(tokenId));
      return validatedTokenInventoryRecord(raw);
    } catch (error) {
      if (
        error instanceof CloudflareTokenBootstrapError &&
        error.code === 'cloudflare_token_api_http_404'
      ) {
        return null;
      }
      throw error;
    }
  }

  async listTokens(): Promise<readonly CloudflareTokenRecord[]> {
    const tokens: CloudflareTokenRecord[] = [];
    const seen = new Set<string>();
    let expectedTotal: number | undefined;
    for (let page = 1; page <= MAX_TOKEN_INVENTORY_PAGES; page += 1) {
      const { result, resultInfo } = await this.read('list_tokens', () =>
        this.ops.listPage(page, TOKEN_INVENTORY_PAGE_SIZE)
      );
      const info = asRecord(resultInfo);
      if (!Array.isArray(result) || !info) return invalidInventory();
      const { count, page: responsePage, per_page: perPage, total_count: total } = info;
      if (
        responsePage !== page ||
        perPage !== TOKEN_INVENTORY_PAGE_SIZE ||
        count !== result.length ||
        typeof total !== 'number' ||
        !Number.isSafeInteger(total) ||
        total < 0
      ) {
        return invalidInventory();
      }
      if (total > MAX_TOKEN_INVENTORY_RECORDS) {
        throw new CloudflareTokenBootstrapError('cloudflare_token_inventory_too_large', true);
      }
      if (expectedTotal === undefined) expectedTotal = total;
      if (total !== expectedTotal) return invalidInventory();
      const remaining = total - tokens.length;
      if (remaining < 0 || result.length !== Math.min(TOKEN_INVENTORY_PAGE_SIZE, remaining)) {
        return invalidInventory();
      }
      for (const candidate of result) {
        const token = validatedTokenInventoryRecord(candidate);
        if (seen.has(token.id)) return invalidInventory();
        seen.add(token.id);
        tokens.push(token);
      }
      if (tokens.length === total) return tokens;
    }
    throw new CloudflareTokenBootstrapError('cloudflare_token_inventory_too_large', true);
  }

  async listPermissionGroups(
    scope: 'com.cloudflare.api.account' | 'com.cloudflare.api.user' = 'com.cloudflare.api.account'
  ): Promise<readonly CloudflareTokenPermissionGroup[]> {
    const raw = await this.read('list_permission_groups', () => this.ops.permissionGroups());
    if (!Array.isArray(raw)) {
      throw new CloudflareTokenBootstrapError(
        'cloudflare_token_api_rejected',
        false,
        undefined,
        false,
        'list_permission_groups'
      );
    }
    return raw.flatMap((entry) => {
      const group = asRecord(entry);
      if (typeof group?.id !== 'string' || typeof group.name !== 'string') return [];
      const scopes = Array.isArray(group.scopes)
        ? group.scopes.filter((value): value is string => typeof value === 'string')
        : [];
      return scopes.includes(scope) ? [{ id: group.id, name: group.name, scopes }] : [];
    });
  }

  async createToken(input: {
    name: string;
    policies: readonly CloudflareTokenPolicy[];
  }): Promise<CloudflareTokenRecord> {
    let raw: unknown;
    try {
      raw = await this.ops.create(input);
    } catch (error) {
      throw cfTokenApiError(error, 'create_token');
    }
    const record = asRecord(raw);
    // Created, but without a readable record: the outcome is unknown to the caller.
    if (!record || typeof record.id !== 'string' || typeof record.value !== 'string') {
      throw new CloudflareTokenBootstrapError('cloudflare_token_api_response_lost');
    }
    return record as unknown as CloudflareTokenRecord;
  }

  async deleteToken(tokenId: string): Promise<void> {
    if (!TOKEN_ID.test(tokenId)) throw new Error('cloudflare_token_id_invalid');
    try {
      await this.ops.remove(tokenId);
    } catch (error) {
      throw cfTokenApiError(error, 'delete_token');
    }
    // cf's exit status alone does not prove the deletion: confirm the token is gone.
    if ((await this.getToken(tokenId)) !== null) {
      throw new CloudflareTokenBootstrapError('cloudflare_token_api_response_lost');
    }
  }

  async classifyBootstrap(tokenId: string): Promise<'absent' | 'bootstrap' | 'foreign'> {
    const record = await this.getToken(tokenId);
    if (!record) return 'absent';
    return hasAccountBootstrapPolicy(record, this.accountId) ? 'bootstrap' : 'foreign';
  }

  verifyIssuedToken(token: string) {
    return this.http.verifyIssuedToken(token);
  }

  probeIssuedToken(
    token: string,
    resourceClass: ControlTokenResourceClass
  ): Promise<CloudflareTokenCapability> {
    return this.http.probeIssuedToken(token, resourceClass);
  }
}

/**
 * The token authority for a bootstrap credential: the cf profile while setup's cf session is in use
 * for this (account-owned) account, otherwise the HTTP authority that manages with the credential.
 */
export function createTokenAuthority(
  input: {
    accountId: string;
    ownership: CloudflareTokenOwnership;
    bootstrapToken: string;
    fetcher?: typeof fetch;
  },
  profileAccount: () => string | null = cfProfileTokenAccount
): CloudflareTokenAuthority {
  if (input.ownership === 'account' && profileAccount() === input.accountId) {
    return new CfProfileTokenAuthority({
      accountId: input.accountId,
      bootstrapToken: input.bootstrapToken,
      fetcher: input.fetcher,
    });
  }
  return new CloudflareTokenAuthorityHttpClient(input);
}

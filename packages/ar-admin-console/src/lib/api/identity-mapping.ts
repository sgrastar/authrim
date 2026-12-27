import { StepUpCancelledError, stepUpHeaders, withStepUp } from './admin-step-up';
import { tenantScope } from '#lib/auth/tenant-scope.svelte.js';
/**
 * Shared mapping response types and the authenticated Mapping Set facade client.
 * The existing overview stories use IdentityMappingStoryClient, a presentation-only service;
 * its draft/sample shapes are not HTTP payloads. Production facade contracts are in mapping-set.ts.
 */

/** The levels of the order, the app's first. */
export type MappingTier = 'client' | 'tenant_default' | 'platform_default';

/**
 * What one level says. `unset` falls to the next level; `none` is an explicit opt-out (an app's
 * `{mode:'none'}`, a tenant's `none`); `invalid` is a value that is not a choice (the selection
 * fails rather than fall through); `not_consulted`: decided above, not read.
 */
export type ChainState = 'unset' | 'set' | 'none' | 'invalid' | 'not_consulted';

/**
 * What the Admin database says of a set a level names (absent when it could not be read). It is
 * the set's record only: `active` does not prove the set can be used at runtime (it may have no
 * activation or compiled snapshot); that is what the explanation's `outcome` says.
 */
export interface SetFacts {
	setFound?: boolean;
	setName?: string;
	setOwner?: 'tenant' | 'platform';
	setLifecycleState?: string;
}

export interface ChainEntry extends SetFacts {
	tier: MappingTier;
	state: ChainState;
	setId?: string;
	/** For the two defaults: `kv` saved at the tenant itself, `platform` inherited. */
	source?: string;
}

export type NoneReason = 'client_opt_out' | 'tenant_opt_out' | 'no_default';

export type EffectiveSelection =
	| ({ kind: 'bound'; tier: MappingTier; setId: string; pinnedVersionId?: string } & SetFacts)
	| { kind: 'none'; reason: NoneReason }
	| { kind: 'failed'; code: string; tier?: MappingTier; reason?: string };

export interface ImplicitActivationWarning {
	code: 'implicit_activation_no_longer_applies';
	activations: Array<{ activationId: string; setId: string; setName?: string }>;
}

/** existing: GET /api/admin/identity-mapping/effective[?client_id=] */
export interface EffectiveMapping {
	tenantId: string;
	clientId: string | null;
	selection: EffectiveSelection;
	chain: ChainEntry[];
	warnings: ImplicitActivationWarning[];
	warnings_unavailable?: true;
}

/** existing: one row of GET /api/admin/identity-mapping/sets */
export interface MappingSetSummary {
	id: string;
	owner: 'tenant' | 'platform';
	field_mapping_key: string;
	display_name: string | null;
	description: string | null;
	enabled: boolean;
	active_version_id: string | null;
	version_label: string | null;
	content_version: string;
	/** Milliseconds since the epoch, as the repository keeps them. */
	created_at: number;
	updated_at: number;
}

export type ReferenceKind =
	| 'platform_default'
	| 'tenant_default'
	| 'client'
	| 'saml_provider'
	| 'credential_profile'
	| 'federation_trust_source'
	| 'scim'
	| 'mapping_set';

/** existing: GET /api/admin/identity-mapping/usage?set_id= */
export interface MappingSetUsage {
	setId: string;
	owner: 'tenant' | 'platform';
	usage: {
		count: number;
		countIsLowerBound: boolean;
		items: Array<{ kind: ReferenceKind; tenantId?: string; clientId?: string }>;
		itemsTruncated: boolean;
		otherTenants?: { referenceCount: number; tenantCount: number; scanned: boolean };
		scanComplete: boolean;
		unscanned: { count: number; items: Array<{ area: string; tenantId?: string; reason: string }> };
	};
	blocksChange: boolean | null;
}

// ---------------------------------------------------------------------------------------------
// Bulk apply (existing: POST /api/admin/settings/bulk-apply, category `identity-mapping`)
// ---------------------------------------------------------------------------------------------

export const OIDC_DEFAULT_SET_KEY = 'identity_mapping.oidc_default_set_id';
export const IDENTITY_MAPPING_CATEGORY = 'identity-mapping';

export interface BulkApplyRequest {
	mode: 'preview' | 'apply';
	tenant_ids: string[];
	changes: Array<{ category: string; set?: Record<string, unknown>; clear?: string[] }>;
	/** A tenant that already has its own value: leave it (`skip`, the default) or replace it. */
	on_existing_override?: 'skip' | 'overwrite';
	/** tenant ID → category → the version the preview returned. Required for `apply`. */
	expected?: Record<string, Record<string, string>>;
}

export type PreviewAction = 'would_apply' | 'would_clear' | 'would_skip' | 'would_reject';

export interface CurrentValue {
	overridden: boolean;
	own: unknown;
	effective: unknown;
	source: string;
}

export interface PreviewChange {
	category: string;
	key: string;
	current: CurrentValue | null;
	proposed: unknown;
	action: PreviewAction;
	/** `existing_override`, `already_set`, `not_overridden`, `validation_failed`… */
	reason?: string;
	validation: { ok: boolean | null; errors?: Array<{ code: string; detail_code?: string }> };
	version: string | null;
}

/** What the `identity-mapping` impact provider says of one tenant (plain counts and codes). */
export type IdentityMappingImpact =
	| {
			available: true;
			applies: boolean;
			apps_total?: number;
			apps_following_default?: number;
			apps_with_unusable_choice?: number;
			/** PROPOSED: apps that name a set of their own (クライアント指定), not changed. */
			apps_with_own_set?: number;
			/** PROPOSED: apps that opted out (`{mode:'none'}`), not changed. */
			apps_opted_out?: number;
			warnings?: ImplicitActivationWarning[];
			warnings_unavailable?: true;
	  }
	| { available: false; reason: string };

export interface BulkPreviewResult {
	tenant_id: string;
	status: 'ready' | 'nothing_to_do' | 'rejected' | 'failed';
	reason?: string;
	changes: PreviewChange[];
	impact: { 'identity-mapping'?: IdentityMappingImpact };
}

export type ChangeStatus = 'applied' | 'cleared' | 'skipped' | 'rejected' | 'conflict' | 'failed';

export interface AppliedChange {
	category: string;
	key: string;
	status: ChangeStatus;
	reason?: string;
	detail_code?: string;
	previous: unknown;
	new: unknown;
	version_before: string | null;
	version_after: string | null;
}

export interface BulkApplyResult {
	tenant_id: string;
	status: ChangeStatus;
	reason?: string;
	error?: { code: string };
	changes: AppliedChange[];
}

export interface BulkApplyResponse<R> {
	bulk_id?: string;
	mode: 'preview' | 'apply';
	on_existing_override: 'skip' | 'overwrite';
	limits: { max_tenants_per_request: number; max_keys_per_request: number };
	summary: { tenants: number; by_status: Record<string, number> };
	results: R[];
}

// ---------------------------------------------------------------------------------------------
// PROPOSED: GET /api/admin/platform/identity-mapping/tenants (MAP-01, MAP-07)
// Built in #593 (B1, not merged yet): the shape below is the one its handler returns.
// ---------------------------------------------------------------------------------------------

/** How the apps of one tenant choose. Counts only, with the same reading as the selection. */
export interface AppCounts {
	total: number;
	following_default: number;
	own_set: number;
	opted_out: number;
	unusable: number;
}

export interface PlatformTenantRow {
	tenant_id: string;
	display_name: string;
	/** The tenant's own state (deleted tenants are not listed). */
	lifecycle_state: string;
	/** The tenant level of the chain, for the tenant itself (no app); null when its settings
	 * could not be read (`effective` is then failed with `settings_unreadable`). */
	tenant_default: ChainEntry | null;
	/** What an app of this tenant that names no set gets, from the selection. */
	effective: EffectiveSelection;
	/** Null when the tenant's apps could not be counted (`apps_unavailable` says why). */
	apps: AppCounts | null;
	apps_unavailable?: string;
}

export interface PlatformTenantsOverview {
	platform_default: ChainEntry;
	/** One page, in tenant ID order. */
	tenants: PlatformTenantRow[];
	/** Pass back as `cursor` for the next page; null on the last one. */
	next_cursor: string | null;
	generated_at: string;
}

// ---------------------------------------------------------------------------------------------
// PROPOSED: POST /api/admin/identity-mapping/explain, GET/PUT …/test-users (MAP-04)
// Built in #595 (B2, not merged yet): the shapes below are the ones its handlers return.
// ---------------------------------------------------------------------------------------------

export type ExplainSurface = 'id_token' | 'userinfo';

/** Why a claim is not released. Fixed codes; never a value. */
export type ClaimDropReason =
	| 'value_missing'
	| 'value_empty'
	| 'scope_not_granted'
	| 'consent_missing'
	| 'not_in_set'
	| 'mapping_not_applied'
	| 'surface_not_listed'
	| 'issuance_stopped';

export interface ExplainedClaim {
	claim: string;
	/** The Authrim attribute the set fills it from; null for claims Authrim gives itself. */
	field: string | null;
	/** Every attribute it reads (several for a combined value; none for `sub` or a fixed value). */
	sources: string[];
	/** `standard`: released by Authrim whatever the set; `mapping`: from the set. */
	origin: 'standard' | 'mapping' | 'requested';
	/**
	 * Whether the user has a value (never the value itself). `not_evaluated`: the value is worked
	 * out at sign-in (transforms, several attributes) and the explanation did not run that.
	 */
	value: 'present' | 'missing' | 'empty' | 'not_read' | 'not_evaluated';
	/** The scope that releases it, and whether the app was granted it. */
	scope: string | null;
	scope_granted: boolean;
	consent: 'not_required' | 'granted' | 'missing';
	/** Null when it depends on a value worked out at sign-in (`not_evaluated`) and nothing else stops it. */
	released: boolean | null;
	reason?: ClaimDropReason;
}

export interface ClaimExplanation {
	tenantId: string;
	clientId: string;
	surface: ExplainSurface;
	subject: { kind: 'test_user'; user_id: string };
	/** The scopes the release ran with (the request's, else the app's registered ones). */
	scopes: string[];
	/** The test user's consent asked for: every optional item, or none. */
	consent: ExplainConsent;
	selection: EffectiveSelection;
	chain: ChainEntry[];
	warnings: ImplicitActivationWarning[];
	warnings_unavailable?: true;
	/**
	 * `stopped`: no token is issued — the selected set cannot be used (MAP-06), a value the
	 * profile requires is missing or refused (`claim` names it), or the release safety check.
	 */
	outcome:
		| { kind: 'issued' }
		| { kind: 'stopped'; code: string; tier?: MappingTier; claim?: string };
	claims: ExplainedClaim[];
}

export type ExplainConsent = 'all' | 'none';

export interface ExplainRequest {
	client_id: string;
	subject: { kind: 'test_user'; id: string };
	surface: ExplainSurface;
	/** Defaults to the app's registered scopes. */
	scopes?: string[];
	/** Defaults to `all`. */
	consent?: ExplainConsent;
	/** Claims to look at as well, beyond those the release builds. */
	claims?: string[];
}

export interface TestUser {
	user_id: string;
	/** A label for test users (made up, never a real person). */
	label: string;
	/** Made-up attribute values, keyed by canonical or tenant custom field. */
	attributes: Record<string, unknown>;
	updated_at: number;
}

export interface TestUsers {
	test_users: TestUser[];
	limits: { max_users: number; max_attributes: number };
}

// ---------------------------------------------------------------------------------------------
// PROPOSED: POST /api/admin/identity-mapping/sets/{id}/preview-change (MAP-05)
// ---------------------------------------------------------------------------------------------

export type ClaimChangeKind =
	| 'added'
	| 'removed'
	| 'renamed'
	| 'source_changed'
	| 'transform_changed'
	| 'type_changed'
	| 'validation_changed'
	| 'profile_field_added'
	| 'profile_field_removed'
	| 'profile_field_changed';

export interface ClaimChange {
	kind: ClaimChangeKind;
	claim: string;
	/** `renamed`: the claim name before. */
	previous_claim?: string;
	type_before?: string;
	type_after?: string;
}

export interface AppClaimChanges {
	tenant_id: string;
	client_id: string;
	name: string;
	/** Why this app uses the set (クライアント指定 / テナント既定 / プラットフォーム既定). */
	tier: MappingTier;
	/** Changes this app would see in its tokens, given the scopes it is granted. */
	changes: ClaimChange[];
	/** Changes to the set this app would not see, by the scope that holds them back. */
	held_back: Array<{ claim: string; scope: string; reason?: string }>;
}

export interface SampleClaimValue {
	claim: string;
	/** The side whose value the preview could not work out (it is decided at sign-in). */
	not_evaluated?: Array<'before' | 'after'>;
	/** A test user's value: made-up data, shown as is. Null when the claim is not sent. */
	before: string | null;
	after: string | null;
}

export interface SetChangePreview {
	setId: string;
	/** True when every place that uses the set was looked at (see usage). */
	usage_complete: boolean;
	apps: AppClaimChanges[];
	/**
	 * For a platform set, asked in the platform's context: how many apps of each tenant use it.
	 * The apps themselves are listed one tenant at a time.
	 */
	tenants?: Array<{ tenant_id: string; apps_using: number | null }>;
	sample: { user_id: string; claims: SampleClaimValue[] } | null;
}

/** Presentation fixture for the existing overview stories. HTTP saves use MappingSetContent. */
export interface StoryMappingDraft {
	/**
	 * Each claim, the attributes it reads and the transforms on the way (opaque here: the editor's
	 * own steps, kept as they are so an edit of a transform is a change too).
	 */
	mappings: Array<{ target: string; sources: string[]; steps?: unknown[] }>;
}

export interface StoryMappingContent {
	set: MappingSetSummary;
	mappings: StoryMappingDraft['mappings'];
	/** What a mapping may read (Authrim attributes) and fill (the claims the profile allows). */
	attributes: Array<{ key: string; type: string }>;
	claims: Array<{ key: string; type: string }>;
	/**
	 * How many places name the set, as the facade's GET returns it. A save of a set in use must
	 * send the count back (`confirm_impact`) and is refused (409, with the count it found) when it
	 * is not the count now. The GET does not look in other tenants, so for a platform set the
	 * count of the refusal is the one to confirm.
	 */
	references: { count: number; count_is_lower_bound: boolean; scan_complete: boolean } | null;
}

// ---------------------------------------------------------------------------------------------
// MAP-03: an app's choice (existing: PUT /api/admin/clients/{id} `identity_mapping`)
// ---------------------------------------------------------------------------------------------

export type ClientMappingChoice = { fieldMappingSetId: string } | { mode: 'none' } | null;

export interface AppSummary {
	client_id: string;
	name: string;
	identity_mapping: ClientMappingChoice;
}

// ---------------------------------------------------------------------------------------------
// PROPOSED: GET /api/admin/identity-mapping/history, POST …/history/{id}/restore (MAP-08)
// ---------------------------------------------------------------------------------------------

/** The value of one level before or after a change (a set, `none`, or not set). */
export interface LevelValue {
	state: 'unset' | 'set' | 'none';
	setId?: string;
	setName?: string;
}

export type NotRestorableReason = 'set_deleted' | 'set_inactive' | 'is_current';

export interface HistoryEntry {
	id: string;
	at: string;
	actor: { id: string; label: string };
	/** The level that changed: the tenant default, or one app's choice. */
	tier: 'tenant_default' | 'client';
	client_id?: string;
	client_name?: string;
	before: LevelValue;
	after: LevelValue;
	via: 'settings' | 'bulk_apply' | 'app' | 'restore';
	restorable: boolean;
	not_restorable_reason?: NotRestorableReason;
}

export interface RestorePreview {
	entry: HistoryEntry;
	/** The level now, and what restoring writes (the entry's `before`). */
	current: LevelValue;
	restores: LevelValue;
	/** Later changes to the same level that restoring also undoes. */
	later_changes: HistoryEntry[];
	/** What apps would see, as in MAP-05. */
	apps: AppClaimChanges[];
	/** Sent back with the restore: refused if the level changed since. */
	expected_version: string;
}

// ---------------------------------------------------------------------------------------------
// The client the pages take
// ---------------------------------------------------------------------------------------------

export interface IdentityMappingStoryClient {
	/** existing: GET /api/admin/identity-mapping/sets (in the tenant's context, or the platform's). */
	sets(tenantId: string): Promise<{ sets: MappingSetSummary[] }>;
	/** existing: GET /api/admin/identity-mapping/effective */
	effective(tenantId: string, clientId?: string): Promise<EffectiveMapping>;
	/** existing: GET /api/admin/identity-mapping/usage */
	usage(tenantId: string, setId: string): Promise<MappingSetUsage>;
	/** existing: POST /api/admin/settings/bulk-apply, preview */
	bulkPreview(request: BulkApplyRequest): Promise<BulkApplyResponse<BulkPreviewResult>>;
	/** existing: POST /api/admin/settings/bulk-apply, apply (with an Idempotency-Key) */
	bulkApply(
		request: BulkApplyRequest,
		idempotencyKey: string
	): Promise<BulkApplyResponse<BulkApplyResult>>;
	/** existing: GET /api/admin/clients (the fields the mapping pages read). */
	apps(tenantId: string): Promise<AppSummary[]>;
	/** existing: PUT /api/admin/clients/{id} with `identity_mapping`. */
	setAppChoice(tenantId: string, clientId: string, choice: ClientMappingChoice): Promise<void>;

	/** PROPOSED (#593): GET /api/admin/platform/identity-mapping/tenants?cursor=&limit= */
	tenantsOverview(page?: { cursor?: string; limit?: number }): Promise<PlatformTenantsOverview>;
	/** PROPOSED (#595): GET /api/admin/identity-mapping/test-users */
	testUsers(tenantId: string): Promise<TestUsers>;
	/** PROPOSED (#595): POST /api/admin/identity-mapping/explain */
	explain(tenantId: string, request: ExplainRequest): Promise<ClaimExplanation>;
	/** PROPOSED: POST /api/admin/identity-mapping/preview-effective (an app's choice, not saved). */
	previewChoice(
		tenantId: string,
		clientId: string,
		choice: ClientMappingChoice
	): Promise<EffectiveMapping>;
	/** PROPOSED: POST /api/admin/identity-mapping/sets/{id}/preview-change */
	previewSetChange(
		tenantId: string,
		setId: string,
		draft: StoryMappingDraft,
		sampleUserId?: string
	): Promise<SetChangePreview>;
	/**
	 * existing: GET /api/admin/identity-mapping/sets/{id}, with what its editor offers (the Authrim
	 * attributes and the claims of its destination profile). Simplified: the facade returns the
	 * whole content; the mock-up reads the mappings only.
	 */
	setContent(tenantId: string, setId: string): Promise<StoryMappingContent>;
	/**
	 * existing: PUT /api/admin/identity-mapping/sets/{id} (the facade's whole content; the mock-up
	 * sends the mappings only).
	 */
	saveSet(
		tenantId: string,
		setId: string,
		draft: StoryMappingDraft,
		confirmImpact: number | null
	): Promise<void>;
	/** PROPOSED: GET /api/admin/identity-mapping/history */
	history(tenantId: string): Promise<HistoryEntry[]>;
	/** PROPOSED: POST /api/admin/identity-mapping/history/{id}/restore with `preview: true` */
	previewRestore(tenantId: string, entryId: string): Promise<RestorePreview>;
	/** PROPOSED: POST /api/admin/identity-mapping/history/{id}/restore */
	restore(
		tenantId: string,
		entryId: string,
		expectedVersion: string,
		receipt?: string
	): Promise<HistoryEntry>;
}

// Public HTTP client. Storybook's presentation service above is not a wire contract.
export type {
	MappingSetContent,
	MappingSetRule,
	MappingSetDetail,
	MappingSetSaveRequest,
	MappingSetSaved,
	MappingSavePreview,
	MappingMutationOutcome,
	MappingWriteOptions,
	MappingCatalog,
	MappingDestinationProfile,
	MappingSetChangePreview,
	SAMLExplainRequest,
	SAMLExplanation
} from './mapping-set';
import type {
	MappingSetContent,
	MappingSetDetail,
	MappingSetSaveRequest,
	MappingSetSaved,
	MappingSavePreview,
	MappingMutationOutcome,
	MappingWriteOptions,
	MappingCatalog,
	MappingDestinationProfile,
	MappingSetChangePreview,
	SAMLExplainRequest,
	SAMLExplanation
} from './mapping-set';
import { API_BASE_URL, adminFetch } from './admin-request';
import { ApiError, errorFromResponse, isReleasePause } from './api-error';

export interface IdentityMappingClient {
	restoreLevel(tenantId: string, entryId: string, expectedVersion: string): Promise<void>;
	sets(tenantId: string): Promise<{ sets: MappingSetSummary[] }>;
	/** existing: GET /api/admin/identity-mapping/usage?set_id= — what names the set now. */
	usage(tenantId: string, setId: string): Promise<MappingSetUsage>;
	setContent(tenantId: string, setId: string): Promise<MappingSetDetail>;
	createSet(
		tenantId: string,
		request: MappingSetSaveRequest & { field_mapping_key: string },
		idempotencyKey: string
	): Promise<MappingMutationOutcome<MappingSetSaved>>;
	saveSet(
		tenantId: string,
		setId: string,
		request: MappingSetSaveRequest,
		options: MappingWriteOptions
	): Promise<MappingMutationOutcome<MappingSetSaved>>;
	deleteSet(
		tenantId: string,
		setId: string,
		options: MappingWriteOptions
	): Promise<MappingMutationOutcome<{ id: string; owner: 'tenant' | 'platform'; deleted: true }>>;
	previewSave(
		tenantId: string,
		request: MappingSetSaveRequest,
		target?: { setId: string; version: string }
	): Promise<MappingSavePreview>;
	previewSetChange(
		tenantId: string,
		setId: string,
		content: MappingSetContent,
		sampleUserId?: string
	): Promise<MappingSetChangePreview>;
	explain(tenantId: string, request: ExplainRequest): Promise<ClaimExplanation>;
	explainSaml(tenantId: string, request: SAMLExplainRequest): Promise<SAMLExplanation>;
	testUsers(tenantId: string): Promise<TestUsers>;
	replaceTestUsers(
		tenantId: string,
		users: { user_id?: string; label: string; attributes: Record<string, unknown> }[],
		idempotencyKey: string
	): Promise<MappingMutationOutcome<TestUsers>>;
	catalogs(tenantId: string): Promise<{ catalogs: MappingCatalog[] }>;
	destinationProfiles(
		tenantId: string
	): Promise<{ destinationProfiles: MappingDestinationProfile[] }>;
}
const mappingBase = `${API_BASE_URL}/api/admin/identity-mapping`;
const setPath = (id: string) => `${mappingBase}/sets/${encodeURIComponent(id)}`;
const isObject = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === 'object' && !Array.isArray(value);
/** A weak validator whose token is one quoted value: `W/"..."`. */
const WEAK_QUOTED = /^W\/"[^"]+"$/;
/**
 * The ETag of a facade response as a strong validator. Cloudflare turns the facade's strong ETag
 * into a weak one (`W/"..."`) when it compresses the response on the way, and the facade compares
 * the token alone, so a well-formed weak marker is dropped here rather than refused at save time.
 * Anything else is kept as it is, for `versionHeader` to refuse.
 */
function strongEtag(header: string | null): string | null {
	const value = header?.trim() ?? '';
	if (!value) return null;
	return WEAK_QUOTED.test(value) ? value.slice(2) : value;
}
function versionHeader(version: string): string {
	if (typeof version !== 'string' || /[\r\n,]/.test(version))
		throw new Error('A current ETag or content_version is required');
	const trimmed = version.trim();
	const token = WEAK_QUOTED.test(trimmed) ? trimmed.slice(2) : trimmed;
	if (
		!token ||
		token === '*' ||
		token === '"*"' ||
		token.startsWith('W/') ||
		(token.includes('"') && !/^"[^"]+"$/.test(token))
	)
		throw new Error('A current ETag or content_version is required');
	return token.startsWith('"') ? token : `"${token}"`;
}
function mutationKey(key: string): string {
	if (key.length < 8 || key.length > 128 || !key.trim())
		throw new Error('Idempotency-Key must contain 8 to 128 characters');
	return key;
}
async function readMappingJson<T>(response: Response): Promise<T> {
	if (!response.ok) throw await errorFromResponse(response);
	return response.json();
}
/** No application retry: adminFetch only replays an admitted placement-fence response with this same key. */
async function mutateMapping<T>(
	tenantId: string,
	url: string,
	method: string,
	body: unknown,
	key: string,
	version?: string,
	expected: 'save' | 'delete' | 'test_users' = 'save'
): Promise<MappingMutationOutcome<T>> {
	const headers = {
		'Idempotency-Key': mutationKey(key),
		...(version === undefined ? {} : { 'If-Match': versionHeader(version) })
	};
	let response: Response;
	try {
		response = await adminFetch(url, {
			tenantId,
			method,
			headers,
			...(body === undefined ? {} : { includeJsonContentType: true, body: JSON.stringify(body) })
		});
	} catch {
		return { kind: 'outcome_unknown', idempotencyKey: key, body: { error: 'transport_error' } };
	}
	if (response.ok) {
		try {
			const value: T = await response.json();
			const complete =
				isObject(value) &&
				!value.error &&
				(expected === 'save'
					? typeof value.id === 'string' &&
						typeof value.content_version === 'string' &&
						typeof value.snapshot_id === 'string' &&
						typeof value.version_id === 'string' &&
						typeof value.created === 'boolean'
					: expected === 'delete'
						? value.deleted === true
						: Array.isArray(value.test_users));
			if (!complete)
				return { kind: 'outcome_unknown', idempotencyKey: key, body: isObject(value) ? value : {} };
			return {
				kind: 'success',
				value:
					isObject(value) && 'content_version' in value
						? { ...value, etag: strongEtag(response.headers.get('ETag')) }
						: value
			};
		} catch {
			return {
				kind: 'outcome_unknown',
				idempotencyKey: key,
				body: { error: 'unreadable_response' }
			};
		}
	}
	const data: unknown = await response.json().catch(() => null);
	const details = isObject(data) ? data : {};
	if (details.error === 'outcome_unknown' || details.error === 'result_unknown')
		return { kind: 'outcome_unknown', idempotencyKey: key, body: details };
	if (details.error === 'impact_confirmation_required') {
		const refs = details.references;
		return {
			kind: 'impact_confirmation_required',
			references:
				isObject(refs) && typeof refs.count === 'number' ? { ...refs, count: refs.count } : null,
			body: details
		};
	}
	// Only the 409 is a refusal before anything ran. The 503 with the release code also comes
	// from the router when it could not reach the Admin API, where the change may have been
	// made: that one stays an unknown outcome, below.
	if (response.status === 409 && isReleasePause(response.status, details.error))
		return { kind: 'paused' };
	if (typeof details.stage_failed === 'string')
		return { kind: 'stage_failed', stage: details.stage_failed, body: details };
	if (response.status >= 500)
		return { kind: 'outcome_unknown', idempotencyKey: key, body: details };
	if (response.status === 409 || response.status === 412 || response.status === 428)
		return { kind: 'conflict', status: response.status, body: details };
	throw new ApiError(
		response.status,
		typeof details.error === 'string' ? details.error : '',
		typeof details.error_description === 'string' ? details.error_description : response.statusText,
		details
	);
}
/** The restore body and tenant stay fixed while the admin supplies evidence. */
export async function restoreIdentityMappingLevel(
	tenantId: string,
	entryId: string,
	expectedVersion: string
): Promise<void> {
	const body = JSON.stringify({ expected_version: expectedVersion });
	const key = crypto.randomUUID();
	const selectedTenant = tenantScope.tenantId;
	await withStepUp(
		async (receipt) => {
			if (tenantScope.tenantId !== selectedTenant) throw new StepUpCancelledError();
			const response = await adminFetch(
				`${API_BASE_URL}/api/admin/identity-mapping/history/${encodeURIComponent(entryId)}/restore`,
				{
					tenantId,
					method: 'POST',
					includeJsonContentType: true,
					body,
					headers: { 'X-Tenant-Id': tenantId, 'Idempotency-Key': key, ...stepUpHeaders(receipt) }
				}
			);
			if (!response.ok) throw await errorFromResponse(response);
		},
		undefined,
		{ tenantId }
	);
}

export function httpIdentityMapping(): IdentityMappingClient {
	const get = <T>(tenantId: string, url: string) =>
		adminFetch(url, { tenantId }).then(readMappingJson<T>);
	const post = <T>(
		tenantId: string,
		url: string,
		body: unknown,
		headers?: HeadersInit,
		method = 'POST'
	) =>
		adminFetch(url, {
			tenantId,
			method,
			headers,
			includeJsonContentType: true,
			body: JSON.stringify(body)
		}).then(readMappingJson<T>);
	return {
		restoreLevel: restoreIdentityMappingLevel,
		sets: (tenantId) => get(tenantId, `${mappingBase}/sets`),
		usage: (tenantId, setId) =>
			get(tenantId, `${mappingBase}/usage?set_id=${encodeURIComponent(setId)}`),
		async setContent(tenantId, setId) {
			const response = await adminFetch(setPath(setId), { tenantId });
			const detail = await readMappingJson<Omit<MappingSetDetail, 'etag'>>(response);
			return { ...detail, etag: strongEtag(response.headers.get('ETag')) };
		},
		createSet: (tenantId, request, key) =>
			mutateMapping(tenantId, `${mappingBase}/sets`, 'POST', request, key),
		saveSet: async (tenantId, setId, request, options) =>
			mutateMapping(
				tenantId,
				setPath(setId),
				'PUT',
				request,
				options.idempotencyKey,
				versionHeader(options.version)
			),
		deleteSet: async (tenantId, setId, options) =>
			mutateMapping(
				tenantId,
				setPath(setId),
				'DELETE',
				undefined,
				options.idempotencyKey,
				versionHeader(options.version),
				'delete'
			),
		previewSave: (tenantId, request, target) =>
			post(
				tenantId,
				`${target ? setPath(target.setId) : `${mappingBase}/sets`}?preview=true`,
				request,
				target ? { 'If-Match': versionHeader(target.version) } : undefined,
				target ? 'PUT' : 'POST'
			),
		previewSetChange: (tenantId, setId, content, sampleUserId) =>
			post(tenantId, `${setPath(setId)}/preview-change`, {
				content,
				...(sampleUserId ? { sample: { test_user_id: sampleUserId } } : {})
			}),
		explain: (tenantId, request) => post(tenantId, `${mappingBase}/explain`, request),
		explainSaml: (tenantId, request) => post(tenantId, `${mappingBase}/explain`, request),
		testUsers: (tenantId) => get(tenantId, `${mappingBase}/test-users`),
		replaceTestUsers: (tenantId, users, key) =>
			mutateMapping(
				tenantId,
				`${mappingBase}/test-users`,
				'PUT',
				{ test_users: users },
				key,
				undefined,
				'test_users'
			),
		catalogs: (tenantId) => get(tenantId, `${API_BASE_URL}/api/admin/identity-mapping/catalogs`),
		destinationProfiles: (tenantId) =>
			get(tenantId, `${API_BASE_URL}/api/admin/identity-mapping/destination-profiles`)
	};
}

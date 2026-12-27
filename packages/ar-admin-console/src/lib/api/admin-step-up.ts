/**
 * Step-up for operations the Admin API protects with L1 or L2.
 *
 * - L1 refuses with 403 `…fresh_auth_required`: the passkey is asked for again.
 * - L2 refuses with 403 `step_up_required`, a `step_up_id` and what is `missing` (`passkey`,
 *   `second_factor`). Each missing factor is verified in this session, the step-up is exchanged
 *   for a single-use receipt, and the operation is repeated once with the receipt in the
 *   `authrim-step-up-receipt` header.
 * - L3 (two-person approval) is L2 and one other admin's approval of this exact operation. After
 *   the checks the approval is asked for (`admin-step-up-approval.ts`); the receipt is issued once
 *   it is given. Coming back later needs nothing kept here: the same request, sent again, is
 *   refused with the request that is waiting or approved.
 *
 * Operations that never need step-up are unaffected: their errors pass through as they are.
 */
import {
	startAuthentication,
	type AuthenticationResponseJSON,
	type PublicKeyCredentialRequestOptionsJSON
} from '@simplewebauthn/browser';
import {
	isFreshAuthRequired,
	postJson,
	reauthenticateWithPasskey,
	withCeremonyTimeout
} from '#lib/api/admin-reauth.js';
import { adminFetch, API_BASE_URL } from '#lib/api/admin-request.js';
import {
	activeStepUpApprovalUi,
	httpApprovalCalls,
	isApprovalNotNeeded,
	seekStepUpApproval,
	stepUpApprovalStateFrom,
	type StepUpApprovalCalls,
	type StepUpApprovalState,
	type StepUpApprovalUi
} from '#lib/api/admin-step-up-approval.js';
import { ApiError } from '#lib/api/api-error.js';
import { httpKeyringFactor } from '#lib/api/keyring-factor.js';
import { secondFactorPrompt } from '#lib/keyring/second-factor-prompt.svelte.js';

export {
	cancelStepUpApproval,
	fetchStepUpApproval,
	requestStepUpApproval,
	setStepUpApprovalUi,
	type StepUpApproval,
	type StepUpApprovalForm,
	type StepUpApprovalState,
	type StepUpApprovalStatus,
	type StepUpApprovalUi
} from '#lib/api/admin-step-up-approval.js';

/** The request header that carries a receipt. */
export const STEP_UP_RECEIPT_HEADER = 'authrim-step-up-receipt';

export type StepUpFactor = 'passkey' | 'second_factor';

export interface StepUpRequired {
	stepUpId: string;
	missing: StepUpFactor[];
	/** The level the refusal names (`required_level`), when it names one. */
	level?: StepUpPromptLevel;
	/** Where the second admin's approval stands (L3 only). */
	approval?: StepUpApprovalState;
}

/** What a refusal asks for, when it is a step-up refusal. */
export function stepUpRequired(error: unknown): StepUpRequired | null {
	if (!(error instanceof ApiError) || error.status !== 403 || error.code !== 'step_up_required') {
		return null;
	}
	const stepUpId = error.body.step_up_id;
	if (typeof stepUpId !== 'string' || stepUpId.length === 0) return null;
	const missing = Array.isArray(error.body.missing)
		? error.body.missing.filter(
				(factor): factor is StepUpFactor => factor === 'passkey' || factor === 'second_factor'
			)
		: [];
	const level = error.body.required_level;
	if (level === 'L3') {
		return { stepUpId, missing, level, approval: stepUpApprovalStateFrom(error.body.approval) };
	}
	return level === 'L1' || level === 'L2' ? { stepUpId, missing, level } : { stepUpId, missing };
}

export type StepUpPromptLevel = 'L1' | 'L2' | 'L3';

/** What the admin is asked before a step-up: the operation's level and the checks it takes. */
export interface StepUpPromptRequest {
	level: StepUpPromptLevel;
	factors: StepUpFactor[];
	/** L3 only: the second admin has approved, and only the operator's own checks are left. */
	approved?: boolean;
	/** A prerequisite failed: show registration guidance instead of starting verification. */
	blocked?: 'second_factor_missing' | 'second_factor_unavailable';
}

/** Asks the admin whether to go on; resolves false when they decline. */
export type StepUpPrompt = (request: StepUpPromptRequest) => Promise<boolean>;

let activePrompt: StepUpPrompt | null = null;

/**
 * Register the dialog that asks before a step-up (the console mounts one). Returns the function
 * that unregisters it. Without one, a step-up runs without asking.
 */
export function setStepUpPrompt(prompt: StepUpPrompt): () => void {
	activePrompt = prompt;
	return () => {
		if (activePrompt === prompt) activePrompt = null;
	};
}

/**
 * The admin declined the step-up: neither the checks nor the operation ran. Named as a declined
 * WebAuthn ceremony is (`NotAllowedError`), so that the pages report it as they report one.
 */
export class StepUpCancelledError extends Error {
	constructor(readonly blocked?: StepUpPromptRequest['blocked']) {
		super('The step-up was cancelled');
		this.name = 'NotAllowedError';
	}
}

/** The kinds of second factor the admin has active; empty when they cannot be read. */
async function activeSecondFactorKinds(tenantId?: string): Promise<{
	kinds: Set<string>;
	dcApi: boolean;
	totpAllowed: boolean;
}> {
	try {
		const response = await adminFetch(`${API_BASE_URL}/api/admin/me/second-factors`, {
			credentials: 'include'
		});
		if (!response.ok) return { kinds: new Set(), dcApi: false, totpAllowed: false };
		const body = (await response.json()) as {
			second_factors?: Array<{ kind?: unknown; revoked_at?: unknown }>;
			keyring?: { dc_api?: unknown };
			totp?: { allowed?: unknown };
		};
		const kinds = new Set(
			(body.second_factors ?? []).flatMap((factor) =>
				factor.revoked_at == null && typeof factor.kind === 'string' ? [factor.kind] : []
			)
		);
		// The tenant the operation acts on decides whether an authenticator app
		// counts; the session tenant's answer is only the fallback when that cannot be read.
		// Only asked when the admin has an authenticator app, the one kind this decides.
		const selected = kinds.has('totp')
			? await requirementsFor(tenantId)
					.then((requirements) => requirements.allowed_second_factor_kinds)
					.catch(() => undefined)
			: undefined;
		return {
			kinds,
			dcApi: body.keyring?.dc_api === true,
			totpAllowed: Array.isArray(selected) ? selected.includes('totp') : body.totp?.allowed === true
		};
	} catch {
		return { kinds: new Set(), dcApi: false, totpAllowed: false };
	}
}

/**
 * Verify a second factor and record it on the session. With Keyring or an authenticator app
 * registered the admin chooses among what they have (Keyring, a security key, an authenticator
 * app); with only a security key that is asked for directly. An authenticator app counts only
 * where the tenant the operation acts on (`tenantId`, or the selected one) allows it.
 */
export async function verifySecondFactor(tenantId?: string): Promise<void> {
	const { kinds, dcApi, totpAllowed } = await activeSecondFactorKinds(tenantId);
	const hasKeyring = kinds.has('keyring_holder_key');
	const hasTotp = totpAllowed && kinds.has('totp');
	if (hasKeyring || hasTotp) {
		const answer = await secondFactorPrompt.ask({
			hasSecurityKey: kinds.has('webauthn_credential'),
			hasKeyring,
			hasTotp,
			client: httpKeyringFactor,
			dcApi,
			verifyTotp: verifyTotpCode
		});
		if (answer === 'keyring_verified' || answer === 'totp_verified') return;
	}
	await verifySecurityKey();
}

/** Verify a code from the admin's authenticator app and record it on the session. */
export async function verifyTotpCode(code: string): Promise<void> {
	await postJson('/api/admin/me/second-factors/totp/verify', { code });
}

/** Verify one of the admin's registered security keys and record it on the session. */
export async function verifySecurityKey(): Promise<void> {
	const { options, challenge_id } = await postJson<{
		options: PublicKeyCredentialRequestOptionsJSON;
		challenge_id: string;
	}>('/api/admin/me/reauth/second-factor/options', { rp_id: window.location.hostname });
	const credential: AuthenticationResponseJSON = await withCeremonyTimeout(
		startAuthentication({ optionsJSON: options })
	);
	await postJson('/api/admin/me/reauth/second-factor/verify', { challenge_id, credential });
}

/** Exchange a step-up for its single-use receipt, and the level it was issued for. */
export async function issueStepUpReceiptWithLevel(
	stepUpId: string
): Promise<{ receipt: string; level: StepUpPromptLevel | null }> {
	const { step_up_receipt, level } = await postJson<{
		step_up_receipt: string;
		expires_at: number;
		level?: unknown;
	}>('/api/admin/me/step-up/receipts', { step_up_id: stepUpId });
	return {
		receipt: step_up_receipt,
		level: level === 'L1' || level === 'L2' || level === 'L3' ? level : null
	};
}

/** Exchange a step-up for its single-use receipt. */
export async function issueStepUpReceipt(stepUpId: string): Promise<string> {
	return (await issueStepUpReceiptWithLevel(stepUpId)).receipt;
}

export interface StepUpSteps {
	reauthenticate: () => Promise<unknown>;
	/** `tenantId` is `StepUpOptions.tenantId`, passed only when the caller gives one. */
	verifySecondFactor: (tenantId?: string) => Promise<unknown>;
	issueReceipt: (stepUpId: string) => Promise<string>;
	/** Loads the tenant's requirements, for asking before the operation is sent. */
	requirements?: (tenantId?: string) => Promise<StepUpRequirements>;
	/** Asks the admin before the checks; omitted, the registered dialog (if any) asks. */
	prompt?: StepUpPrompt | null;
	/** The dialog of the L3 states; omitted, the registered one (if any). */
	approvalUi?: StepUpApprovalUi | null;
	/** The approval calls; omitted, the Admin API's. */
	approvals?: StepUpApprovalCalls;
}

const BROWSER_STEPS: StepUpSteps = {
	reauthenticate: reauthenticateWithPasskey,
	verifySecondFactor,
	issueReceipt: issueStepUpReceipt,
	requirements: requirementsFor
};

/**
 * The requirements of the tenant an operation acts on. A tenant whose own routes cannot be read
 * (its runtime is unavailable) can still be acted on from outside, e.g. deleted: the selected
 * tenant's answer is the hint then, and the operation's refusal still decides.
 */
function requirementsFor(tenantId?: string): Promise<StepUpRequirements> {
	if (!tenantId) return fetchStepUpRequirements();
	return fetchStepUpRequirements(tenantId).catch(() => fetchStepUpRequirements());
}

export interface StepUpOptions {
	/**
	 * The operation's name in the step-up catalog (e.g. `admin.passkey.add`). Given, the admin is
	 * asked and the checks are made before the operation is sent; the refusal still decides.
	 */
	operation?: string;
	/**
	 * False when running the operation again would not send the same request (a new idempotency key
	 * the API binds the approval to): the admin is then told to keep waiting here.
	 */
	resumable?: boolean;
	/**
	 * The tenant the operation acts on, when the caller names one: what it takes, the second
	 * factors that count and the approval (L3) are that tenant's. Default: the selected tenant.
	 */
	tenantId?: string;
}

/**
 * Run an operation, meeting a step-up refusal once. `operation` receives the receipt to send
 * (undefined on the first try). A second refusal is passed on as it is.
 *
 * Before any check the admin is asked (the operation's level and the checks it takes); declining
 * throws StepUpCancelledError and nothing runs. With `options.operation` the tenant's requirements
 * say beforehand what the operation will take; otherwise, or when they could not be loaded or
 * have gone stale, the refusal does.
 */
export async function withStepUp<T>(
	operation: (receipt?: string) => Promise<T>,
	steps: StepUpSteps = BROWSER_STEPS,
	options: StepUpOptions = {}
): Promise<T> {
	const prompt = steps.prompt === undefined ? activePrompt : steps.prompt;
	const tenant: [] | [string] = options.tenantId ? [options.tenantId] : [];
	const ask = async (request: StepUpPromptRequest, knownRequirements?: StepUpRequirements) => {
		if ((request.level === 'L2' || request.level === 'L3') && steps.requirements) {
			// The API of the operation's tenant checks active registration and its allowed factor kinds.
			// Check before asking for even the first passkey, so an impossible L2 stops here.
			const requirements =
				knownRequirements ?? (await steps.requirements(...tenant).catch(() => null));
			const registered = requirements?.second_factor_registered;
			if (registered !== true) {
				const blocked =
					registered === false ? 'second_factor_missing' : 'second_factor_unavailable';
				// Registration guidance is not an authentication ceremony. Release the operation's
				// pending state immediately while leaving the guidance available to the admin.
				void prompt?.({ ...request, blocked }).catch(() => undefined);
				throw new StepUpCancelledError(blocked);
			}
		}
		if (!prompt || request.factors.length === 0) return;
		if (!(await prompt(request))) throw new StepUpCancelledError();
	};
	const check = async (factors: StepUpFactor[]) => {
		if (factors.includes('passkey')) await steps.reauthenticate();
		if (factors.includes('second_factor')) await steps.verifySecondFactor(...tenant);
	};
	/** Ask for what a refusal is missing (nothing when the checks made beforehand still hold). */
	const meet = async (required: StepUpRequired) => {
		await ask({
			level: required.level ?? 'L2',
			factors: required.missing,
			...(required.approval?.status === 'approved' ? { approved: true } : {})
		});
		await check(required.missing);
	};

	if (options.operation && steps.requirements) {
		// Only a hint: when it cannot be loaded or read, the refusal decides as before.
		const loaded = await steps.requirements(...tenant).catch(() => null);
		const requirements =
			loaded &&
			typeof loaded.operations === 'object' &&
			loaded.operations !== null &&
			loaded.evidence
				? loaded
				: null;
		const level = requirements?.operations[options.operation]?.level;
		if (requirements && (level === 'L1' || level === 'L2' || level === 'L3')) {
			const factors = stepUpFactorsNeeded(requirements, options.operation);
			// Whether this admin needs a second one (L3) is the refusal's to say: beforehand only
			// their own checks are asked for, as for L2.
			await ask({ level: level === 'L3' ? 'L2' : level, factors }, requirements);
			await check(factors);
		}
	}

	/**
	 * Send the operation (without a receipt). A route can ask for a fresh sign-in first and for
	 * the step-up only after it: the fresh sign-in is met once, then the operation is sent again.
	 * Returns its value, or the step-up it was refused for (with the passkey dropped from what is
	 * missing when it was just confirmed).
	 */
	const attempt = async (): Promise<
		{ done: true; value: T } | { done: false; required: StepUpRequired }
	> => {
		try {
			return { done: true, value: await operation() };
		} catch (error) {
			if (!isFreshAuthRequired(error)) {
				const required = stepUpRequired(error);
				if (!required) throw error;
				return { done: false, required };
			}
		}
		await ask({ level: 'L1', factors: ['passkey'] });
		await steps.reauthenticate();
		try {
			return { done: true, value: await operation() };
		} catch (error) {
			const required = stepUpRequired(error);
			if (!required) throw error;
			return {
				done: false,
				required: {
					...required,
					missing: required.missing.filter((factor) => factor !== 'passkey')
				}
			};
		}
	};

	// A refusal after checks made beforehand means they went stale meanwhile: it is asked again,
	// for what the refusal names.
	const first = await attempt();
	if (first.done) return first.value;
	let required = first.required;
	await meet(required);

	/** Send the operation once more for a new step-up, and make the checks it asks for. */
	const renew = async (): Promise<{ value: T } | null> => {
		const renewed = await attempt();
		if (renewed.done) return { value: renewed.value };
		required = renewed.required;
		await meet(required);
		return null;
	};
	const approvalUi = steps.approvalUi === undefined ? activeStepUpApprovalUi() : steps.approvalUi;
	const memo = { note: '' };
	let restarts = 0;
	/** The API changed its mind about the approval: start over, but not without end. */
	const restart = async (error?: unknown) => {
		if (restarts++ >= MAX_APPROVAL_RESTARTS) throw error ?? new StepUpCancelledError();
		return renew();
	};

	// The admin may take a while to answer and verify: by then another check may have gone stale,
	// or the step-up itself may have expired (it lives a few minutes). Either is met once or twice
	// more; past that the refusal is passed on.
	let retries = 0;
	for (;;) {
		if (required.approval && required.approval.status !== 'approved') {
			if (!approvalUi) throw new StepUpCancelledError();
			const found = await seekStepUpApproval({
				stepUpId: required.stepUpId,
				approval: required.approval,
				operation: options.operation,
				keepOpen: options.resumable === false,
				ui: approvalUi,
				calls: steps.approvals ?? httpApprovalCalls(options.tenantId),
				memo,
				recheck: async (error) => {
					const missing = evidenceMissing(error);
					if (!missing) return false;
					await meet({ stepUpId: required.stepUpId, missing, level: required.level });
					return true;
				}
			});
			if (found === 'abort') throw new StepUpCancelledError();
			if (found === 'renew') {
				const done = await restart();
				if (done) return done.value;
				continue;
			}
			// Approved, maybe long after the checks: what went stale is asked for again below.
			required = { ...required, approval: { ...required.approval, status: 'approved' } };
			retries = 0;
		}
		let receipt: string;
		try {
			receipt = await steps.issueReceipt(required.stepUpId);
		} catch (error) {
			const code = error instanceof ApiError ? error.code : '';
			if (code === 'step_up_approval_stale') {
				await approvalUi?.tell('stale');
				throw new StepUpCancelledError();
			}
			if (code === 'step_up_approval_required' || isApprovalNotNeeded(error)) {
				if (isApprovalNotNeeded(error)) await approvalUi?.tell('not_needed');
				const done = await restart(error);
				if (done) return done.value;
				continue;
			}
			if (retries++ >= MAX_RECEIPT_RETRIES) throw error;
			const missing = evidenceMissing(error);
			if (missing) {
				// The step-up still stands: verify what went stale and ask for its receipt again.
				await meet({ ...required, missing });
				continue;
			}
			if (!isUnknownStepUp(error)) throw error;
			// The step-up is gone: the operation is sent once more for a new one (meeting a fresh
			// sign-in it may ask for first, as the first try does).
			const done = await renew();
			if (done) return done.value;
			continue;
		}
		return operation(receipt);
	}
}

const MAX_RECEIPT_RETRIES = 2;
const MAX_APPROVAL_RESTARTS = 2;

/** Whether a receipt was refused because its step-up is gone (expired, or not found). */
function isUnknownStepUp(error: unknown): boolean {
	return error instanceof ApiError && error.code === 'invalid_step_up';
}

/** The checks a receipt was refused for (`step_up_evidence_required`), or null. */
function evidenceMissing(error: unknown): StepUpFactor[] | null {
	if (!(error instanceof ApiError) || error.code !== 'step_up_evidence_required') return null;
	const missing = Array.isArray(error.body.missing)
		? error.body.missing.filter(
				(factor): factor is StepUpFactor => factor === 'passkey' || factor === 'second_factor'
			)
		: [];
	return missing.length > 0 ? missing : null;
}

/** Headers carrying a receipt, or none. */
export function stepUpHeaders(receipt?: string): Record<string, string> {
	return receipt ? { [STEP_UP_RECEIPT_HEADER]: receipt } : {};
}

export type StepUpLevel = 'L0' | 'L1' | 'L2' | 'L3';

export interface StepUpOperationRequirement {
	/** The level asked of a signed-in admin in the selected tenant. */
	level: StepUpLevel;
	/** The catalog floor (never L3), which a tenant may raise but not lower. */
	catalog_level: 'L0' | 'L1' | 'L2';
	always_enforced: boolean;
}

/** GET /api/admin/me/step-up/requirements. */
export interface StepUpRequirements {
	tenant_id: string;
	enforced: boolean;
	evidence_window_seconds: number;
	evidence: {
		/** Until when (ms) the session's passkey is fresh, or null. */
		passkey_fresh_until: number | null;
		/** Until when (ms) the session's security key is fresh, or null. */
		second_factor_fresh_until: number | null;
	};
	second_factor_registered: boolean;
	/** The kinds of second factor the selected tenant allows for L2 (`hardware`, `totp`). */
	allowed_second_factor_kinds?: string[];
	/** Keyed by operation name, e.g. `webhook.destination.update`. */
	operations: Record<string, StepUpOperationRequirement>;
}

/**
 * Which operations need L1, L2 or L3 in a tenant (`tenantId`, or the selected one), and how fresh
 * the session's factors are.
 * A hint for telling the admin beforehand: the operation's own refusal still decides.
 */
export async function fetchStepUpRequirements(tenantId?: string): Promise<StepUpRequirements> {
	const response = await adminFetch(`${API_BASE_URL}/api/admin/me/step-up/requirements`, {
		method: 'GET',
		tenantId
	});
	const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
	if (!response.ok) {
		const code = typeof payload.error === 'string' ? payload.error : '';
		const message =
			typeof payload.error_description === 'string'
				? payload.error_description
				: `Step-up requirements could not be loaded (${response.status})`;
		throw new ApiError(response.status, code, message, payload);
	}
	return payload as unknown as StepUpRequirements;
}

/**
 * What an operation would ask the admin for if run at `now`: nothing, the passkey, the security
 * key, or both. An operation the response does not list needs nothing beyond the session.
 */
export function stepUpFactorsNeeded(
	requirements: StepUpRequirements,
	operation: string,
	now: number = Date.now()
): StepUpFactor[] {
	const level = requirements.operations[operation]?.level ?? 'L0';
	if (level === 'L0') return [];
	const fresh = (until: number | null) => until !== null && until > now;
	const needed: StepUpFactor[] = [];
	if (!fresh(requirements.evidence.passkey_fresh_until)) needed.push('passkey');
	if (
		(level === 'L2' || level === 'L3') &&
		!fresh(requirements.evidence.second_factor_fresh_until)
	) {
		needed.push('second_factor');
	}
	return needed;
}

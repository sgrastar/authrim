/**
 * In-memory step-up security keys for Storybook and tests. Follows the Admin API's rules: one
 * active key must remain, a first key only inside the enrollment window, a recovery request waits
 * before it can be completed and is cancelled by the admin or another admin. The WebAuthn
 * ceremonies and step-up prompts are assumed to succeed.
 */
import { ApiError } from '../api-error';
import type {
	SecondFactor,
	SecondFactorRecovery,
	SecondFactorsClient,
	SecondFactorState,
	TenantRecoveryRequest
} from '../second-factors';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

export interface FakeSecondFactorsOptions {
	/** Milliseconds each call takes. */
	delay?: number;
	/** Fail every call with this status. */
	fail?: 403 | 404 | 500;
	keys?: Array<Partial<SecondFactor> & { label: string }>;
	/** Whether the first-enrollment window is still open (only matters with no active key). */
	firstEnrollmentOpen?: boolean;
	/** The tenant allows an authenticator app as a second factor. */
	totpAllowed?: boolean;
	/** The code the fake accepts when confirming an authenticator app (123456 by default). */
	totpCode?: string;
	/** The admin's own request: waiting, or ready to complete. */
	recovery?: 'waiting' | 'ready';
	/** Open requests of other admins in the tenant. */
	tenantRequests?: Array<{
		email: string;
		waitingHours?: number;
		kind?: 'webauthn_credential' | 'keyring_holder_key';
	}>;
	/** The admin is the only administrator: the status says recovery is not available. */
	soleAdmin?: boolean;
	/** Recovery cannot be filed (the only admin, or email not available). */
	recoveryRefused?: 'recovery_requires_last_resort' | 'recovery_notification_unavailable';
	/** When the admin's own request lapses, from `now` (7 days by default). */
	recoveryExpiresInMs?: number;
	/**
	 * The server's clock, when it should differ from the page's: an own request past its expiry
	 * on this clock is no longer listed.
	 */
	serverClock?: () => number;
	/** The first-enrollment window closes while the page is open: registering is refused. */
	windowClosesOnRegister?: boolean;
	now?: number;
}

let sequence = 0;
const nextId = (prefix: string) => `${prefix}-${++sequence}`;

export function createFakeSecondFactors(
	initial: FakeSecondFactorsOptions = {}
): SecondFactorsClient {
	let options = initial;
	const now = options.now ?? Date.now();
	let keys: SecondFactor[] = (options.keys ?? []).map((key, index) => ({
		id: key.id ?? `sf-${index + 1}`,
		kind: 'webauthn_credential',
		aaguid: null,
		created_at: now - (index + 3) * DAY,
		last_used_at: index === 0 ? now - 2 * HOUR : null,
		revoked_at: null,
		...key
	}));
	let recovery: SecondFactorRecovery | null = options.recovery
		? {
				id: 'rec-own',
				status: 'pending',
				label: 'New security key',
				aaguid: null,
				requested_at: now - (options.recovery === 'ready' ? 30 : 3) * HOUR,
				not_before: now + (options.recovery === 'ready' ? -6 : 21) * HOUR,
				expires_at: now + (options.recoveryExpiresInMs ?? 7 * DAY)
			}
		: null;
	let tenantRequests: TenantRecoveryRequest[] = (options.tenantRequests ?? []).map(
		(request, index) => ({
			id: `rec-${index + 1}`,
			status: 'pending',
			kind: request.kind ?? 'webauthn_credential',
			label: request.kind === 'keyring_holder_key' ? 'Keyring' : null,
			aaguid: null,
			requested_at: now - (request.waitingHours ?? 2) * HOUR,
			not_before: now + (24 - (request.waitingHours ?? 2)) * HOUR,
			expires_at: now + 8 * DAY,
			admin_user_id: `admin-${index + 2}`,
			admin_email: request.email
		})
	);

	const wait = () => new Promise((resolve) => setTimeout(resolve, options.delay ?? 300));
	const call = async <T>(run: () => T): Promise<T> => {
		await wait();
		if (options.fail)
			throw new ApiError(
				options.fail,
				options.fail === 404 ? 'not_found' : 'error',
				'Request failed'
			);
		return run();
	};
	const active = () => keys.filter((key) => key.revoked_at === null);
	let pendingTotpLabel: string | null = null;

	return {
		list: () =>
			call(
				(): SecondFactorState => ({
					second_factors: keys,
					active_count: active().length,
					minimum: 1,
					enrollment: {
						mode:
							active().length > 0
								? 'step_up'
								: options.firstEnrollmentOpen
									? 'first'
									: 'recovery_required',
						first_enrollment_ends_at: now + (options.firstEnrollmentOpen ? 5 : -2) * DAY
					},
					totp: { allowed: options.totpAllowed === true },
					recovery: options.soleAdmin
						? { available: false, reason: 'sole_admin' }
						: { available: true }
				})
			),

		startTotp: ({ label }) =>
			call(() => {
				if (options.totpAllowed !== true) {
					throw new ApiError(403, 'second_factor_kind_not_allowed', 'Not allowed');
				}
				if (active().some((key) => key.kind === 'totp')) {
					throw new ApiError(409, 'second_factor_kind_in_use', 'Already registered');
				}
				if (active().length === 0 && !options.firstEnrollmentOpen) {
					throw new ApiError(403, 'second_factor_recovery_required', 'Recovery required');
				}
				pendingTotpLabel = label ?? null;
				return {
					challengeId: nextId('totp'),
					otpauthUri:
						'otpauth://totp/Authrim%20Admin:admin%40example.com?secret=JBSWY3DPEHPK3PXP&issuer=Authrim%20Admin',
					secret: 'JBSWY3DPEHPK3PXP',
					expiresAt: Date.now() + 5 * 60 * 1000
				};
			}),

		confirmTotp: ({ code }) =>
			call(() => {
				if (code !== (options.totpCode ?? '123456')) {
					throw new ApiError(400, 'verification_failed', 'Code was not verified');
				}
				const key: SecondFactor = {
					id: nextId('sf'),
					kind: 'totp',
					label: pendingTotpLabel ?? 'Authenticator app',
					aaguid: null,
					created_at: Date.now(),
					last_used_at: Date.now(),
					revoked_at: null
				};
				keys = [key, ...keys];
				return key;
			}),

		register: ({ label, recovery: asRecovery }) =>
			call(() => {
				if (asRecovery) {
					if (options.recoveryRefused) {
						throw new ApiError(
							options.recoveryRefused === 'recovery_requires_last_resort' ? 403 : 503,
							options.recoveryRefused,
							'Refused'
						);
					}
					if (recovery) throw new ApiError(409, 'recovery_pending', 'Already open');
					recovery = {
						id: nextId('rec'),
						status: 'pending',
						label: label ?? null,
						aaguid: null,
						requested_at: Date.now(),
						not_before: Date.now() + DAY,
						expires_at: Date.now() + 8 * DAY
					};
					return { recovery };
				}
				if (active().length === 0 && options.windowClosesOnRegister) {
					options = { ...options, firstEnrollmentOpen: false };
				}
				if (active().length === 0 && !options.firstEnrollmentOpen) {
					throw new ApiError(403, 'second_factor_recovery_required', 'Recovery required');
				}
				const key: SecondFactor = {
					id: nextId('sf'),
					kind: 'webauthn_credential',
					label: label ?? null,
					aaguid: null,
					created_at: Date.now(),
					last_used_at: null,
					revoked_at: null
				};
				keys = [key, ...keys];
				return { second_factor: key };
			}),

		remove: (id) =>
			call(() => {
				if (!active().some((key) => key.id === id)) throw new ApiError(404, 'not_found', 'x');
				if (active().length <= 1) throw new ApiError(409, 'second_factor_minimum', 'x');
				keys = keys.map((key) => (key.id === id ? { ...key, revoked_at: Date.now() } : key));
			}),

		getRecovery: () =>
			call(() => {
				if (recovery && options.serverClock && options.serverClock() >= recovery.expires_at) {
					recovery = null;
				}
				return recovery;
			}),

		completeRecovery: () =>
			call(() => {
				if (!recovery) throw new ApiError(404, 'not_found', 'x');
				if (Date.now() < recovery.not_before) {
					throw new ApiError(409, 'recovery_waiting', 'x', { not_before: recovery.not_before });
				}
				const at = Date.now();
				keys = [
					{
						id: nextId('sf'),
						kind: 'webauthn_credential',
						label: recovery.label,
						aaguid: null,
						created_at: at,
						last_used_at: null,
						revoked_at: null
					},
					...keys.map((key) => (key.revoked_at === null ? { ...key, revoked_at: at } : key))
				];
				recovery = null;
			}),

		cancelRecovery: () =>
			call(() => {
				if (!recovery) throw new ApiError(404, 'not_found', 'x');
				recovery = null;
			}),

		listTenantRecoveries: () => call(() => tenantRequests),

		cancelTenantRecovery: (id) =>
			call(() => {
				if (!tenantRequests.some((request) => request.id === id)) {
					throw new ApiError(404, 'not_found', 'x');
				}
				tenantRequests = tenantRequests.filter((request) => request.id !== id);
			})
	};
}

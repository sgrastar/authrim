/**
 * In-memory credential issuance settings for Storybook and tests. Follows the Admin API's rules
 * that the page reacts to: a save carries the revision it was made against (409 when it is not
 * the current one), an unknown role id or key storage level is refused (400), and an unreadable
 * setting answers 503. `othersSaveFirst` makes the next save lose to someone else's.
 */
import { ApiError, ConflictError } from '../api-error';
import {
	DEFAULT_KEY_STORAGE,
	isKeyStorageLevel,
	type CredentialIssuanceClient,
	type EndUserIssuance,
	type IssuedWallet,
	type PreAuthorizedIssuance,
	type WalletRevocation
} from '../credential-issuance';

export interface FakeRole {
	id: string;
	name: string;
}

export interface FakeCredentialIssuanceOptions {
	endUser?: Partial<EndUserIssuance>;
	preAuthorized?: Partial<PreAuthorizedIssuance>;
	wallets?: IssuedWallet[];
	/** Roles of the tenant (the API refuses ids that are not among them). */
	roles?: FakeRole[];
	delay?: number;
	/** The wallet listing is stamped with this time (epoch ms; default now). */
	listedAt?: number;
	/** The next revocation is refused as expired (400), once. */
	expireBaseTime?: boolean;
	/** The next save of either setting is stored, but answers 500 `setting_saved_unreadable`. */
	savedUnreadable?: boolean;
	/** After such a save, reading fails (503) until the next read succeeds when `readableAgain`. */
	unreadableAfterSave?: boolean;
	/** The reload after an unreadable save works (default: it fails). */
	readableAgain?: boolean;
	/** The end-user setting cannot be read (503). */
	unreadable?: boolean;
	/** Just before the next save of either setting, someone else saves. */
	othersSaveFirst?: boolean;
	failOn?: Partial<Record<keyof CredentialIssuanceClient, 403 | 500>>;
}

export const SAMPLE_ROLES: FakeRole[] = [
	{ id: 'role-verified', name: 'Verified member' },
	{ id: 'role-staff', name: 'Staff' },
	{ id: 'role-partner', name: 'Partner' }
];

export const SAMPLE_WALLETS: IssuedWallet[] = [
	{ clientId: 'wallet.example.jp', credentialCount: 128 },
	{ clientId: 'wallet.example.com', credentialCount: 7 }
];

export type FakeCredentialIssuance = CredentialIssuanceClient & {
	endUser(): EndUserIssuance;
	preAuthorized(): PreAuthorizedIssuance;
	revocations(): WalletRevocation[];
};

export function fakeCredentialIssuance(
	options: FakeCredentialIssuanceOptions = {}
): FakeCredentialIssuance {
	const roles = options.roles ?? SAMPLE_ROLES;
	let endUser: EndUserIssuance = {
		revision: 0,
		enabled: false,
		allowedRoles: [],
		minimumKeyStorage: DEFAULT_KEY_STORAGE,
		updatedAt: null,
		updatedBy: null,
		...options.endUser
	};
	let preAuthorized: PreAuthorizedIssuance = {
		revision: 0,
		enabled: false,
		updatedAt: null,
		updatedBy: null,
		...options.preAuthorized
	};
	const wallets = (options.wallets ?? SAMPLE_WALLETS).map((wallet) => ({ ...wallet }));
	const revocations: WalletRevocation[] = [];
	let others = options.othersSaveFirst === true;

	async function enter(call: keyof CredentialIssuanceClient) {
		if (options.delay) await new Promise((resolve) => setTimeout(resolve, options.delay));
		const status = options.failOn?.[call];
		if (status) throw new ApiError(status, status === 403 ? 'forbidden' : 'error', `${status}`);
	}

	function someoneElseSaves() {
		if (!others) return;
		others = false;
		endUser = { ...endUser, revision: endUser.revision + 1 };
		preAuthorized = { ...preAuthorized, revision: preAuthorized.revision + 1 };
	}

	const now = () => Math.floor(Date.now() / 1000);
	const viewEndUser = (): EndUserIssuance => ({
		...endUser,
		allowedRoles: endUser.allowedRoles.map((role) => ({ ...role }))
	});

	return {
		endUser: viewEndUser,
		preAuthorized: () => ({ ...preAuthorized }),
		revocations: () => [...revocations],
		async getEndUser() {
			await enter('getEndUser');
			if (options.unreadable || (options.unreadableAfterSave && !options.readableAgain)) {
				throw new ApiError(503, 'service_unavailable', 'The setting is unreadable');
			}
			return viewEndUser();
		},
		async putEndUser(expectedRevision, input) {
			await enter('putEndUser');
			someoneElseSaves();
			if (!isKeyStorageLevel(input.minimumKeyStorage)) {
				throw new ApiError(400, 'invalid_request', 'minimum_key_storage is not valid');
			}
			const unknown = input.allowedRoleIds.find((id) => !roles.some((role) => role.id === id));
			if (unknown) throw new ApiError(400, 'invalid_request', 'Unknown role id');
			if (expectedRevision !== endUser.revision) {
				throw new ConflictError('The setting has changed', { error: 'conflict' });
			}
			endUser = {
				revision: endUser.revision + 1,
				enabled: input.enabled,
				allowedRoles: input.allowedRoleIds.map((id) => ({
					id,
					name: roles.find((role) => role.id === id)?.name ?? null
				})),
				minimumKeyStorage: input.minimumKeyStorage,
				updatedAt: now(),
				updatedBy: 'admin-1'
			};
			if (options.savedUnreadable) {
				options.savedUnreadable = false;
				options.unreadableAfterSave = true;
				throw new ApiError(500, 'setting_saved_unreadable', 'Saved; the setting is unreadable');
			}
			return viewEndUser();
		},
		async getPreAuthorized() {
			await enter('getPreAuthorized');
			if (options.unreadableAfterSave && !options.readableAgain) {
				throw new ApiError(503, 'service_unavailable', 'The setting is unreadable');
			}
			return { ...preAuthorized };
		},
		async putPreAuthorized(expectedRevision, enabled) {
			await enter('putPreAuthorized');
			someoneElseSaves();
			if (expectedRevision !== preAuthorized.revision) {
				throw new ConflictError('The setting has changed', { error: 'conflict' });
			}
			preAuthorized = {
				revision: preAuthorized.revision + 1,
				enabled,
				updatedAt: now(),
				updatedBy: 'admin-1'
			};
			if (options.savedUnreadable) {
				options.savedUnreadable = false;
				options.unreadableAfterSave = true;
				throw new ApiError(500, 'setting_saved_unreadable', 'Saved; the setting is unreadable');
			}
			return { ...preAuthorized };
		},
		async listWallets() {
			await enter('listWallets');
			return {
				asOf: new Date(options.listedAt ?? Date.now()).toISOString(),
				wallets: wallets.map((wallet) => ({ ...wallet }))
			};
		},
		async revokeByWallet(clientId, baseTime) {
			await enter('revokeByWallet');
			// The API refuses a base time older than 15 minutes (400, the message says it expired).
			const base = Date.parse(baseTime);
			if (!Number.isFinite(base) || Date.now() - base > 15 * 60_000 || options.expireBaseTime) {
				options.expireBaseTime = false;
				throw new ApiError(400, 'invalid_request', 'The base time has expired');
			}
			const wallet = wallets.find((candidate) => candidate.clientId === clientId);
			if (!wallet) throw new ApiError(400, 'invalid_request', 'Unknown wallet');
			const revocation: WalletRevocation = {
				operationId: `op-${revocations.length + 1}`,
				clientId,
				baseTime,
				credentialCount: wallet.credentialCount
			};
			revocations.push(revocation);
			// Revocation is asynchronous: the count stays until the worker has run.
			return revocation;
		}
	};
}

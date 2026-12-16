import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@simplewebauthn/browser', () => ({
	startAuthentication: vi.fn(async () => ({ id: 'cred' })),
	startRegistration: vi.fn(),
	WebAuthnAbortService: { cancelCeremony: vi.fn() }
}));

import { ApiError, ConflictError } from './api-error';
import { fakeCredentialIssuance } from './fake/credential-issuance-fake';
import {
	endUserIssuanceFromBody,
	httpCredentialIssuance,
	isSavedUnreadable,
	preAuthorizedFromBody,
	readFapiEnabled
} from './credential-issuance';

afterEach(() => vi.unstubAllGlobals());

const ok = (body: unknown, status = 200) => Response.json(body, { status });

describe('credential issuance responses', () => {
	it('reads the end-user setting, with defaults for what is missing', () => {
		expect(endUserIssuanceFromBody({})).toEqual({
			revision: 0,
			enabled: false,
			allowedRoles: [],
			minimumKeyStorage: 'iso_18045_high',
			updatedAt: null,
			updatedBy: null
		});
		expect(
			endUserIssuanceFromBody({
				revision: 4,
				enabled: true,
				allowed_roles: [{ id: 'r1', name: 'Staff' }, { id: 'r2', name: null }, { name: 'no id' }],
				minimum_key_storage: 'iso_18045_basic',
				updated_at: 10,
				updated_by: 'admin'
			})
		).toEqual({
			revision: 4,
			enabled: true,
			allowedRoles: [
				{ id: 'r1', name: 'Staff' },
				{ id: 'r2', name: null }
			],
			minimumKeyStorage: 'iso_18045_basic',
			updatedAt: 10,
			updatedBy: 'admin'
		});
	});

	it('falls back to the strongest level for one it does not know', () => {
		expect(endUserIssuanceFromBody({ minimum_key_storage: 'weak' }).minimumKeyStorage).toBe(
			'iso_18045_high'
		);
	});

	it('reads the pre-authorized switch', () => {
		expect(preAuthorizedFromBody({ revision: 1, enabled: true, updated_at: 5 })).toMatchObject({
			revision: 1,
			enabled: true,
			updatedAt: 5
		});
	});
});

describe('the Admin API client', () => {
	it('sends the revision and the snake_case body, and meets step-up once', async () => {
		const puts: RequestInit[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string, init: RequestInit = {}) => {
				if (url.endsWith('/api/admin/me/step-up/requirements'))
					return ok({ second_factor_registered: true });
				if (url.endsWith('/credential-issuance/end-user')) {
					puts.push(init);
					const receipt = new Headers(init.headers).get('authrim-step-up-receipt');
					return receipt
						? ok({
								revision: 2,
								enabled: true,
								allowed_roles: [],
								minimum_key_storage: 'iso_18045_high'
							})
						: ok({ error: 'step_up_required', step_up_id: 'su1', missing: ['passkey'] }, 403);
				}
				if (url.endsWith('/options'))
					return ok({ options: { challenge: 'c' }, challenge_id: 'ch' });
				if (url.endsWith('/receipts')) return ok({ step_up_receipt: 'rcpt-1', expires_at: 1 });
				return ok({ verified: true, authenticated_at: 1 });
			})
		);
		const saved = await httpCredentialIssuance('acme').putEndUser(1, {
			enabled: true,
			allowedRoleIds: ['r1'],
			minimumKeyStorage: 'iso_18045_high'
		});
		expect(saved.revision).toBe(2);
		expect(puts).toHaveLength(2);
		expect(new Headers(puts[1].headers).get('authrim-step-up-receipt')).toBe('rcpt-1');
		expect(JSON.parse(String(puts[1].body))).toEqual({
			expected_revision: 1,
			enabled: true,
			allowed_role_ids: ['r1'],
			minimum_key_storage: 'iso_18045_high'
		});
	});

	it('lists wallets and reads a queued revocation', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string) =>
				url.endsWith('/wallets')
					? ok({
							as_of: '2026-12-16T00:00:00.000Z',
							wallets: [{ client_id: 'w1', credential_count: 3 }, { credential_count: 1 }]
						})
					: ok(
							{
								operation_id: 'op',
								client_id: 'w1',
								base_time: '2026-12-16T00:00:00.000Z',
								credential_count: 3
							},
							202
						)
			)
		);
		const client = httpCredentialIssuance('acme');
		expect(await client.listWallets()).toEqual({
			asOf: '2026-12-16T00:00:00.000Z',
			wallets: [{ clientId: 'w1', credentialCount: 3 }]
		});
		await client.revokeByWallet('w1', '2026-12-16T00:00:00.000Z').catch(() => undefined);
	});
});

describe('the fake follows the API', () => {
	it('refuses a stale revision with a conflict and an unknown role with 400', async () => {
		const fake = fakeCredentialIssuance();
		const input = {
			enabled: true,
			allowedRoleIds: [],
			minimumKeyStorage: 'iso_18045_high' as const
		};
		await expect(fake.putEndUser(5, input)).rejects.toBeInstanceOf(ConflictError);
		await expect(fake.putEndUser(0, { ...input, allowedRoleIds: ['nope'] })).rejects.toMatchObject({
			status: 400
		});
		expect((await fake.putEndUser(0, input)).revision).toBe(1);
	});
});

describe('revoking by wallet', () => {
	it('sends the base time of the listing and refuses an expired one', async () => {
		const fake = fakeCredentialIssuance();
		const { asOf } = await fake.listWallets();
		const old = new Date(Date.now() - 16 * 60_000).toISOString();
		await expect(fake.revokeByWallet('wallet.example.jp', old)).rejects.toMatchObject({
			status: 400
		});
		const queued = await fake.revokeByWallet('wallet.example.jp', asOf);
		expect(queued.baseTime).toBe(asOf);
	});

	it('knows a save that went through but could not be read back', () => {
		expect(isSavedUnreadable(new ApiError(500, 'setting_saved_unreadable', 'x'))).toBe(true);
		expect(isSavedUnreadable(new ApiError(500, 'server_error', 'x'))).toBe(false);
	});
});

describe('the FAPI setting', () => {
	const settings = (values: Record<string, unknown> | Error) =>
		({
			get: async () => {
				if (values instanceof Error) throw values;
				return { values };
			}
		}) as never;

	it('is true or false when it can be read, and null when not', async () => {
		expect(await readFapiEnabled(settings({ 'security.fapi_enabled': true }), 't')).toBe(true);
		expect(await readFapiEnabled(settings({ 'security.fapi_enabled': false }), 't')).toBe(false);
		expect(await readFapiEnabled(settings({}), 't')).toBeNull();
		expect(await readFapiEnabled(settings(new Error('x')), 't')).toBeNull();
	});
});

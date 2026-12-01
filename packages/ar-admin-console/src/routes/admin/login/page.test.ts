import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { goto } from '$app/navigation';
import { adminAuthAPI, AuthError, type SessionStatus } from '#lib/api/admin-auth.js';
import { t } from '#lib/i18n/i18n.svelte.js';
import LoginPage from './+page.svelte';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('@simplewebauthn/browser', () => ({
	startAuthentication: vi.fn(async () => ({ id: 'credential', response: {} })),
	WebAuthnAbortService: { cancelCeremony: vi.fn() }
}));
vi.mock('#lib/auth/deleted-tenant.js', () => ({
	leaveForNoticeIfTenantDeleted: vi.fn(async () => false),
	rememberPasskeyUserOfAssertion: vi.fn()
}));
vi.mock('#lib/api/admin-auth.js', async (original) => ({
	...(await original<typeof import('#lib/api/admin-auth.js')>()),
	adminAuthAPI: {
		getSignInMethods: vi.fn(async () => ({ passkey: true, vc: false })),
		getLoginOptions: vi.fn(async () => ({ challengeId: 'challenge', options: {} })),
		verifyLogin: vi.fn(async () => ({ verified: true })),
		checkSession: vi.fn(),
		approveAgentLoginHandoff: vi.fn()
	}
}));

beforeEach(() => {
	vi.clearAllMocks();
	vi.stubGlobal(
		'matchMedia',
		vi.fn(() => ({
			matches: false,
			addEventListener: vi.fn(),
			removeEventListener: vi.fn()
		}))
	);
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

const activeSession: SessionStatus = {
	active: true,
	user_id: 'admin',
	tenant_id: 'demo-account',
	roles: ['ar_tenant_admin'],
	admin_scope: 'tenant',
	is_platform_admin: false,
	expires_at: Date.now() + 600_000,
	created_at: Date.now()
};

describe('Admin passkey login session confirmation', () => {
	it.each([null, { ...activeSession, active: false }])(
		'keeps the error visible when the session is %j',
		async (session) => {
			vi.mocked(adminAuthAPI.checkSession).mockResolvedValueOnce(session);
			const view = render(LoginPage);
			await fireEvent.click(view.getByRole('button', { name: t('login.passkey') }));
			expect(await view.findByText(t('login.error.failed'))).toBeVisible();
			expect(goto).not.toHaveBeenCalled();
			expect(adminAuthAPI.approveAgentLoginHandoff).not.toHaveBeenCalled();
			expect(view.getByRole('button', { name: t('login.passkey') })).toBeEnabled();
		}
	);

	it('waits for the cookie-backed session before entering the console', async () => {
		let confirm!: (value: SessionStatus | null) => void;
		vi.mocked(adminAuthAPI.checkSession).mockReturnValueOnce(
			new Promise((resolve) => {
				confirm = resolve;
			})
		);
		const view = render(LoginPage);
		await fireEvent.click(view.getByRole('button', { name: t('login.passkey') }));
		await waitFor(() => expect(adminAuthAPI.checkSession).toHaveBeenCalledOnce());
		expect(goto).not.toHaveBeenCalled();
		confirm(activeSession);
		await waitFor(() => expect(goto).toHaveBeenCalledWith('/admin'));
	});

	it('shows an authorization error without navigating', async () => {
		vi.mocked(adminAuthAPI.checkSession).mockRejectedValueOnce(
			new AuthError('forbidden', 'Denied')
		);
		const view = render(LoginPage);
		await fireEvent.click(view.getByRole('button', { name: t('login.passkey') }));
		expect(await view.findByText(t('login.error.forbidden'))).toBeVisible();
		expect(goto).not.toHaveBeenCalled();
	});
});

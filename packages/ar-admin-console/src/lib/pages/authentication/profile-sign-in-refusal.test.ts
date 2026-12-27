import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/svelte';
import { ApiError } from '#lib/api/api-error.js';
import { createFakeAuthenticationMethodProfiles } from '#lib/api/fake/authentication-method-profiles-fake.js';
import { fakeLayer } from '#lib/api/fake/profile-fake-core.js';
import { createFakeSessionProfiles } from '#lib/api/fake/session-profiles-fake.js';
import { t } from '#lib/i18n/i18n.svelte.js';
import { toast } from '#lib/ui/toast/toast.svelte.js';
import AuthenticationMethodProfilePage from './AuthenticationMethodProfilePage.svelte';
import SessionProfilePage from './SessionProfilePage.svelte';

vi.mock('$app/navigation', () => ({ beforeNavigate: vi.fn(), goto: vi.fn() }));
beforeEach(() => {
	HTMLDialogElement.prototype.showModal = function () {
		this.setAttribute('open', '');
	};
	HTMLDialogElement.prototype.close = function () {
		this.removeAttribute('open');
	};
	vi.stubGlobal(
		'ResizeObserver',
		class {
			observe = vi.fn();
			unobserve = vi.fn();
			disconnect = vi.fn();
		}
	);
	vi.stubGlobal(
		'matchMedia',
		vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
	);
});
afterEach(() => {
	cleanup();
	toast.dismissAll();
	vi.unstubAllGlobals();
});

const refused = (reason: string) =>
	new ApiError(400, 'invalid_request', 'aws_admin_settings_would_stop_sign_in', {
		error: 'invalid_request',
		error_description: 'aws_admin_settings_would_stop_sign_in',
		reason: reason
	});
const page = { tenantId: 'acme', id: 'default', canWrite: true, listHref: '/', oncreated: vi.fn() };
const shown = () => toast.items.map((item) => item.message);

describe('a Default whose save would stop sign-in', () => {
	it('says so, and that the passkey must stay on', async () => {
		const update = vi.fn().mockRejectedValue(refused('aws_passkey_method_disabled'));
		const view = render(AuthenticationMethodProfilePage, {
			...page,
			client: { ...createFakeAuthenticationMethodProfiles(), update },
			directoryStatusClient: { get: async () => 'unconfigured' as const }
		});
		const [passkey] = await view.findAllByRole('checkbox', {
			name: new RegExp(t('am.methods.passkey'))
		});
		await fireEvent.click(passkey);
		await fireEvent.click(await view.findByRole('button', { name: t('common.save') }));
		await waitFor(() => expect(shown()).toEqual([t('signInStop.passkeyOff')]));
		expect(update).toHaveBeenCalledOnce();
		// Nothing was saved: the edit is still on the page, unsaved.
		expect(passkey).not.toBeChecked();
		expect(view.getByRole('button', { name: t('common.save') })).toBeEnabled();
	});

	it.each(['default', 'platform-strict'])(
		'says what cannot be changed in this environment when saving %s',
		async (id) => {
			const code = 'aws_admin_human_verification_settings_unsupported';
			const save = vi.fn().mockRejectedValue(
				new ApiError(400, 'invalid_request', code, {
					error: 'invalid_request',
					error_description: code
				})
			);
			const fake = createFakeAuthenticationMethodProfiles();
			const [first] = await fake.list();
			const client =
				id === 'default'
					? { ...fake, update: save }
					: {
							...fake,
							// A profile of the platform: saving it makes the tenant's own copy.
							get: async () => ({ ...first, id, is_system: false, layer: fakeLayer() }),
							saveCopy: save
						};
			const view = render(AuthenticationMethodProfilePage, {
				...page,
				id,
				client,
				directoryStatusClient: { get: async () => 'unconfigured' as const }
			});
			const [passkey] = await view.findAllByRole('checkbox', {
				name: new RegExp(t('am.methods.passkey'))
			});
			await fireEvent.click(passkey);
			await fireEvent.click(await view.findByRole('button', { name: t('common.save') }));
			await waitFor(() => expect(shown()).toEqual([t('unsupportedChange.humanVerification')]));
			expect(save).toHaveBeenCalledOnce();
		}
	);

	it('keeps the general failure for any other error', async () => {
		const view = render(AuthenticationMethodProfilePage, {
			...page,
			client: {
				...createFakeAuthenticationMethodProfiles(),
				update: vi.fn().mockRejectedValue(new ApiError(400, 'invalid_request', 'Refused'))
			},
			directoryStatusClient: { get: async () => 'unconfigured' as const }
		});
		const [passkey] = await view.findAllByRole('checkbox', {
			name: new RegExp(t('am.methods.passkey'))
		});
		await fireEvent.click(passkey);
		await fireEvent.click(await view.findByRole('button', { name: t('common.save') }));
		await waitFor(() => expect(shown()).toEqual([t('am.page.saveFailed')]));
	});

	it("says so when going back to the platform's values is refused", async () => {
		const defaultLayer = fakeLayer({ overridden: true });
		const revert = vi.fn().mockRejectedValue(refused('aws_login_methods_unsupported'));
		const view = render(AuthenticationMethodProfilePage, {
			...page,
			client: { ...createFakeAuthenticationMethodProfiles([], { defaultLayer }), revert },
			directoryStatusClient: { get: async () => 'unconfigured' as const }
		});
		await fireEvent.click(await view.findByRole('button', { name: t('pl.revert') }));
		const dialog = await view.findByRole('dialog');
		await fireEvent.click(within(dialog).getByRole('button', { name: t('pl.revert') }));
		await waitFor(() => expect(shown()).toEqual([t('signInStop.unsupportedMethod')]));
		expect(revert).toHaveBeenCalledWith('default');
	});

	it('says so on the session profile page', async () => {
		const view = render(SessionProfilePage, {
			...page,
			client: {
				...createFakeSessionProfiles(),
				update: vi.fn().mockRejectedValue(refused('aws_admin_settings_guard_unavailable'))
			}
		});
		const [length] = await view.findAllByRole('textbox');
		await fireEvent.input(length, { target: { value: '3' } });
		await fireEvent.click(await view.findByRole('button', { name: t('common.save') }));
		await waitFor(() => expect(shown()).toEqual([t('signInStop.unchecked')]));
	});
});

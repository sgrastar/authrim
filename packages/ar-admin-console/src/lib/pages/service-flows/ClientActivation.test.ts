import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import type { ClientDetail } from '#lib/api/clients.js';
import { ApiError } from '#lib/api/api-error.js';
import { withStepUp } from '#lib/api/admin-step-up.js';
import { t } from '#lib/i18n/i18n.svelte.js';
import ClientActivation from './ClientActivation.svelte';
afterEach(cleanup);
it('ends the activation spinner while guidance for an unregistered second factor remains open', async () => {
	let close: ((answer: boolean) => void) | undefined;
	const prompt = vi.fn(
		() =>
			new Promise<boolean>((resolve) => {
				close = resolve;
			})
	);
	const operation = vi.fn<() => Promise<ClientDetail>>().mockRejectedValue(
		new ApiError(403, 'step_up_required', 'Additional verification required', {
			step_up_id: 'step',
			missing: ['second_factor'],
			required_level: 'L2'
		})
	);
	const reauthenticate = vi.fn(),
		verifySecondFactor = vi.fn(),
		issueReceipt = vi.fn();
	const update = () =>
		withStepUp(operation, {
			prompt,
			reauthenticate,
			verifySecondFactor,
			issueReceipt,
			requirements: async () => ({
				tenant_id: 'tenant',
				enforced: true,
				evidence_window_seconds: 300,
				evidence: { passkey_fresh_until: null, second_factor_fresh_until: null },
				second_factor_registered: false,
				operations: {}
			})
		});
	const onupdated = vi.fn();
	const view = render(ClientActivation, {
		client: {
			id: 'rp',
			name: 'RP',
			redirectUris: ['https://app.example/callback'],
			enabled: false,
			enableBlockers: [],
			applicationType: 'spa',
			authMethod: 'none',
			pkce: true,
			updatedAt: 1000
		},
		canEdit: true,
		update,
		onupdated,
		onreload: vi.fn()
	});
	const button = view.getByRole('button', { name: t('sf.live.enable') });
	await fireEvent.click(button);
	await waitFor(() => expect(view.getByText(t('stepUp.second_factor_missing.body'))).toBeVisible());
	expect(button).not.toHaveAttribute('aria-busy', 'true');
	expect(button).toBeEnabled();
	expect(verifySecondFactor).not.toHaveBeenCalled();
	expect(issueReceipt).not.toHaveBeenCalled();
	expect(onupdated).not.toHaveBeenCalled();
	close?.(true);
	expect(operation).toHaveBeenCalledOnce();
});

it('says why turning off the app the sign-in page uses was refused', async () => {
	const view = render(ClientActivation, {
		client: {
			id: 'login-ui',
			name: 'Login UI',
			redirectUris: [],
			enabled: true,
			enableBlockers: [],
			applicationType: 'web',
			authMethod: 'none',
			pkce: true,
			updatedAt: 1000
		},
		canEdit: true,
		update: vi.fn().mockRejectedValue(
			new ApiError(400, 'invalid_request', 'aws_admin_change_would_stop_sign_in', {
				error: 'invalid_request',
				error_description: 'aws_admin_change_would_stop_sign_in',
				reason: 'aws_login_client_unavailable'
			})
		),
		onupdated: vi.fn(),
		onreload: vi.fn()
	});
	await fireEvent.click(view.getByRole('button', { name: t('sf.live.disable') }));
	expect(await view.findByText(t('signInStop.appUnavailable'))).toBeVisible();
	expect(view.queryByText(t('sf.live.activationFailed'))).toBeNull();
});

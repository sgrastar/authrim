import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { ApiError } from '#lib/api/api-error.js';
import { createFakeSettings } from '#lib/api/fake/settings-fake.js';
import { t, type MessageKey } from '#lib/i18n/i18n.svelte.js';
import { toast } from '#lib/ui/toast/toast.svelte.js';
import SettingsPage from './SettingsPage.svelte';

vi.mock('$app/navigation', () => ({ beforeNavigate: vi.fn(), goto: vi.fn() }));
beforeEach(() => {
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

it.each<[string, string, string | undefined, MessageKey]>([
	[
		'that would stop sign-in',
		'aws_admin_settings_would_stop_sign_in',
		'aws_par_required_policy_unsupported',
		'signInStop.par'
	],
	[
		'this environment cannot carry out',
		'aws_admin_human_verification_settings_unsupported',
		undefined,
		'unsupportedChange.humanVerification'
	]
])('says why a save %s was refused, and keeps the edit', async (_name, code, reason, message) => {
	const patch = vi.fn().mockRejectedValue(
		new ApiError(400, 'invalid_request', code, {
			error: 'invalid_request',
			error_description: code,
			reason
		})
	);
	const view = render(SettingsPage, {
		props: {
			page: {
				id: 'tokens',
				nav: 'authentication/tokens',
				title: 'set.page.tokens',
				sections: [
					{
						id: 'par',
						title: 'set.page.tokens',
						settings: [{ key: 'security.par_required', depth: 'primary' }]
					}
				]
			},
			client: { ...createFakeSettings(), patch },
			target: { level: 'tenant', tenantId: 'acme' },
			access: { platform: true, roles: ['ar_super_admin'], permissions: ['*'] }
		}
	});
	const field = await view.findByRole('checkbox');
	await fireEvent.click(field);
	await fireEvent.click(await view.findByRole('button', { name: t('common.save') }));
	await waitFor(() => expect(toast.items.map((item) => item.message)).toEqual([t(message)]));
	expect(patch).toHaveBeenCalledOnce();
	expect(view.getByRole('checkbox')).toBeChecked();
});

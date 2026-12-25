import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { ApiError } from '#lib/api/api-error.js';
import { createFakeSettings } from '#lib/api/fake/settings-fake.js';
import { t } from '#lib/i18n/i18n.svelte.js';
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

it('says why a save that would stop sign-in was refused, and keeps the edit', async () => {
	const patch = vi.fn().mockRejectedValue(
		new ApiError(400, 'invalid_request', 'aws_admin_settings_would_stop_sign_in', {
			error: 'invalid_request',
			error_description: 'aws_admin_settings_would_stop_sign_in',
			reason: 'aws_par_required_policy_unsupported'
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
	await waitFor(() =>
		expect(toast.items.map((item) => item.message)).toEqual([t('signInStop.par')])
	);
	expect(patch).toHaveBeenCalledOnce();
	expect(view.getByRole('checkbox')).toBeChecked();
});

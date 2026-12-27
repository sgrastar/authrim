import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { ApiError } from '#lib/api/api-error.js';
import { t } from '#lib/i18n/i18n.svelte.js';
import ConnectionMapping from './ConnectionMapping.svelte';
import { connectionMappingFixture } from './connection-mapping.fixture';

vi.mock('$app/navigation', () => ({ beforeNavigate: vi.fn(), goto: vi.fn() }));
beforeEach(() => {
	vi.stubGlobal(
		'ResizeObserver',
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		}
	);
	vi.stubGlobal(
		'matchMedia',
		vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
	);
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

describe('in-place connection mapping actions', () => {
	it('saves a copy using the bottom-left Save button and reads it after remounting', async () => {
		const fixture = connectionMappingFixture();
		let view = render(ConnectionMapping, {
			resources: fixture.resources,
			section: 'mapping',
			guardNavigation: false
		});
		await fireEvent.click(await view.findByRole('button', { name: t('cm.createFrom') }));
		const save = view.getByRole('button', { name: t('common.save') });
		expect(save).toBeEnabled();
		await fireEvent.click(save);
		await view.findByText(t('cm.saved'));
		expect(fixture.events).toEqual(['save', 'bind']);
		expect((await fixture.resources.readBinding()).setId).toBe('set-created');
		view.unmount();
		view = render(ConnectionMapping, {
			resources: fixture.resources,
			section: 'mapping',
			guardNavigation: false
		});
		await waitFor(() =>
			expect(view.getByRole('combobox', { name: new RegExp(t('sf.row.mappingSet')) })).toHaveValue(
				'set-created'
			)
		);
		expect(view.getByRole('button', { name: t('common.save') })).toBeDisabled();
	});

	it('says why an app was refused a mapping that would stop sign-in, until it is tried again', async () => {
		const fixture = connectionMappingFixture();
		const { bind } = fixture.resources;
		fixture.resources.bind = vi.fn(bind).mockRejectedValueOnce(
			new ApiError(400, 'invalid_request', 'aws_admin_change_would_stop_sign_in', {
				error: 'invalid_request',
				error_description: 'aws_admin_change_would_stop_sign_in',
				reason: 'aws_tenant_identity_mapping_dependency_unavailable'
			})
		);
		const view = render(ConnectionMapping, {
			resources: fixture.resources,
			section: 'mapping',
			guardNavigation: false
		});
		await fireEvent.click(await view.findByRole('button', { name: t('cm.createFrom') }));
		await fireEvent.click(view.getByRole('button', { name: t('common.save') }));
		const alert = await view.findByText(t('signInStop.mapping'), { exact: false });
		expect(alert).toHaveTextContent(t('cm.bindingFailed'));
		await fireEvent.click(view.getByRole('button', { name: t('cm.retryBinding') }));
		await view.findByText(t('cm.saved'));
		expect(view.queryByText(t('signInStop.mapping'), { exact: false })).toBeNull();
	});

	it('uses the mapping schema for warnings after output claim names', async () => {
		const fixture = connectionMappingFixture();
		const view = render(ConnectionMapping, {
			resources: fixture.resources,
			section: 'output',
			guardNavigation: false
		});
		await fireEvent.click(await view.findByRole('button', { name: t('sf.dp.field.create') }));
		await fireEvent.click(view.getByRole('button', { name: /General settings/ }));
		await fireEvent.click(view.getByRole('button', { name: /Standard OIDC claims/ }));
		await fireEvent.click(view.getByRole('button', { name: t('sf.dp.template.use') }));
		const key = view.getByDisplayValue('middle_name');
		const warning = view.getByTitle(t('sf.dp.attributeMissing', { name: 'middle_name' }));
		expect(key.nextElementSibling).toBe(warning);
		expect(key).toHaveAccessibleDescription(t('sf.dp.attributeMissing', { name: 'middle_name' }));
		expect(view.queryByTitle(t('sf.dp.attributeMissing', { name: 'email' }))).toBeNull();
		expect(view.getByRole('button', { name: t('sf.dp.save') })).toBeEnabled();
		await fireEvent.input(key, { target: { value: 'email' } });
		expect(view.queryByTitle(t('sf.dp.attributeMissing', { name: 'middle_name' }))).toBeNull();
	});

	it('cancels a new copy and returns to the stored binding without writes', async () => {
		const fixture = connectionMappingFixture();
		const view = render(ConnectionMapping, {
			resources: fixture.resources,
			section: 'mapping',
			guardNavigation: false
		});
		await fireEvent.click(await view.findByRole('button', { name: t('cm.createFrom') }));
		await fireEvent.click(view.getByRole('button', { name: t('common.cancel') }));
		await waitFor(() =>
			expect(view.getByRole('combobox', { name: new RegExp(t('sf.row.mappingSet')) })).toHaveValue(
				'set-portal'
			)
		);
		expect(fixture.events).toEqual([]);
		expect(view.getByRole('button', { name: t('common.save') })).toBeDisabled();
	});
});

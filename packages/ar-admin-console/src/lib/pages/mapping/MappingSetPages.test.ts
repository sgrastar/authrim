import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { t } from '#lib/i18n/i18n.svelte.js';
import { connectionMappingFixture } from '#lib/pages/service-flows/connection-mapping.fixture.js';
import MappingSetList from './MappingSetList.svelte';
import MappingSetPage from './MappingSetPage.svelte';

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
const hrefOf = (id: string) => `/admin/access/mapping-sets/${id}`;

describe('mapping pages', () => {
	it('discards changes through the save bar without writing', async () => {
		const fixture = connectionMappingFixture();
		const view = render(MappingSetPage, {
			client: fixture.resources.client,
			tenantId: 'demo',
			id: 'set-portal',
			canWrite: true,
			listHref: hrefOf(''),
			oncreated: vi.fn()
		});
		const name = await view.findByRole('textbox', { name: new RegExp(`^${t('ms.col.name')}`) });
		await fireEvent.input(name, { target: { value: 'Unsaved title' } });
		expect(view.getByRole('region', { name: t('common.unsaved') })).toBeVisible();
		await fireEvent.click(view.getByRole('button', { name: t('common.discard') }));
		await waitFor(() =>
			expect(view.getByRole('textbox', { name: new RegExp(`^${t('ms.col.name')}`) })).toHaveValue(
				'Portal mapping'
			)
		);
		expect(view.queryByRole('region', { name: t('common.unsaved') })).toBeNull();
		expect(fixture.events).toEqual([]);
	});
	it('explains a classification refusal and retains editable values for another save', async () => {
		const fixture = connectionMappingFixture('shared', 'saml');
		const originalPreview = fixture.resources.client.previewSave;
		vi.spyOn(fixture.resources.client, 'previewSave').mockImplementationOnce(async (...args) => ({
			...(await originalPreview(...args)),
			preview: true,
			valid: false,
			stage_failed: 'validate',
			error: 'invalid_request',
			error_description:
				'sensitive mapping cannot lower classification from pii to internal: NameID'
		}));
		const view = render(MappingSetPage, {
			client: fixture.resources.client,
			tenantId: 'demo',
			id: 'set-portal',
			canWrite: true,
			listHref: hrefOf(''),
			oncreated: vi.fn()
		});
		const name = await view.findByRole('textbox', { name: new RegExp(`^${t('ms.col.name')}`) });
		await fireEvent.input(name, { target: { value: 'Retained draft' } });
		await fireEvent.click(view.getByRole('button', { name: t('common.save') }));
		await view.findByText(
			t('ms.saveRefused', {
				reason: t('ms.classificationMismatch', { from: 'pii', to: 'internal', field: 'NameID' })
			})
		);
		expect(name).toHaveValue('Retained draft');
		expect(name).not.toHaveAttribute('readonly');
		expect(fixture.events).toEqual([]);
		await fireEvent.click(view.getByRole('button', { name: t('common.save') }));
		await view.findByText(t('ms.saved'));
		expect(fixture.events).toEqual(['save']);
	});
	it('shows saved mappings, a create link and opens the selected detail', async () => {
		const fixture = connectionMappingFixture();
		const onopen = vi.fn();
		const view = render(MappingSetList, {
			client: fixture.resources.client,
			tenantId: 'demo',
			canWrite: true,
			hrefOf,
			onopen
		});
		expect(view.getByRole('link', { name: t('ms.create') })).toHaveAttribute('href', hrefOf('new'));
		await fireEvent.click(
			await view.findByRole('button', { name: t('ms.open', { name: 'Portal mapping' }) })
		);
		expect(onopen).toHaveBeenCalledWith('set-portal');
	});
	it('hides creation from readers', async () => {
		const fixture = connectionMappingFixture();
		const view = render(MappingSetList, {
			client: fixture.resources.client,
			tenantId: 'demo',
			canWrite: false,
			hrefOf,
			onopen: vi.fn()
		});
		await view.findByText('Portal mapping');
		expect(view.queryByRole('link', { name: t('ms.create') })).toBeNull();
	});
	it('saves an existing mapping and reloads its stored name', async () => {
		const fixture = connectionMappingFixture();
		const props = {
			client: fixture.resources.client,
			tenantId: 'demo',
			id: 'set-portal',
			canWrite: true,
			listHref: '/admin/access/mapping-sets',
			oncreated: vi.fn()
		};
		let view = render(MappingSetPage, props);
		await fireEvent.input(
			await view.findByRole('textbox', { name: new RegExp(`^${t('ms.col.name')}`) }),
			{
				target: { value: 'Updated from mapping page' }
			}
		);
		await fireEvent.click(view.getByRole('button', { name: t('common.save') }));
		await view.findByText(t('ms.saved'));
		expect(fixture.events).toEqual(['save']);
		view.unmount();
		view = render(MappingSetPage, props);
		await waitFor(() =>
			expect(view.getByRole('textbox', { name: new RegExp(`^${t('ms.col.name')}`) })).toHaveValue(
				'Updated from mapping page'
			)
		);
	});
	it('does not expose edit controls for an inherited platform mapping', async () => {
		const fixture = connectionMappingFixture();
		const read = fixture.resources.client.setContent;
		fixture.resources.client.setContent = async (...args) => ({
			...(await read(...args)),
			owner: 'platform'
		});
		const view = render(MappingSetPage, {
			client: fixture.resources.client,
			tenantId: 'demo',
			id: 'set-portal',
			canWrite: true,
			listHref: '/admin/access/mapping-sets',
			oncreated: vi.fn()
		});
		await view.findByText(t('ms.readonly'));
		expect(view.queryByRole('button', { name: t('common.save') })).toBeNull();
		expect(view.getByRole('textbox', { name: new RegExp(`^${t('ms.col.name')}`) })).toHaveAttribute(
			'readonly'
		);
	});
});

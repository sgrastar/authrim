import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { fakeTenants, sampleTenants } from '#lib/api/fake/tenants-fake.js';
import { t } from '#lib/i18n/i18n.svelte.js';
import TenantFlowPicker from './TenantFlowPicker.svelte';
afterEach(cleanup);

describe('choosing service flows for a new tenant', () => {
	it('keeps RP instance settings separate from the tenant default and never pre-fills a source callback', async () => {
		const client = fakeTenants();
		client.flowPresets = vi.fn(async () => [
			{
				id: 'tenant-login',
				displayName: 'Tenant login',
				kind: 'login',
				versionId: 't1',
				readOnly: false,
				isDefault: true
			},
			{
				id: 'rp-login',
				displayName: 'RP login',
				kind: 'login',
				versionId: 'r1',
				readOnly: true,
				isDefault: true,
				clientId: 'source-rp',
				clientName: 'Source app',
				authMethod: 'none'
			}
		]);
		const page = render(TenantFlowPicker, { client, tenants: sampleTenants() });
		await fireEvent.click(page.getByRole('radio', { name: t('tn.flows.copy') }));
		const choice = await page.findByRole('checkbox', { name: /Source app: RP login/ });
		expect(choice).not.toBeChecked();
		await fireEvent.click(choice);
		expect(page.getByRole('textbox', { name: t('tn.flows.rpName') })).toHaveValue('Source app');
		const callback = page.getByRole('textbox', { name: t('tn.flows.redirectUris') });
		expect(callback).toHaveValue('');
		await fireEvent.input(callback, { target: { value: 'https://new.example/callback' } });
		expect(callback).toHaveValue('https://new.example/callback');
		expect(
			page.getByRole('combobox', { name: t('tn.flows.default', { kind: 'login' }) })
		).toHaveValue('tenant-login');
		expect(
			page.getByRole('combobox', { name: t('tn.flows.default', { kind: 'Source app / login' }) })
		).toHaveValue('rp-login');
	});
	it('does not fetch or create flows until copying is selected; permits multiple choices and a default', async () => {
		const client = fakeTenants();
		client.flowPresets = vi.fn(async () => [
			{
				id: 'a',
				displayName: 'Login A',
				kind: 'login',
				versionId: 'v1',
				readOnly: false,
				isDefault: true
			},
			{
				id: 'b',
				displayName: 'Login B',
				kind: 'login',
				versionId: 'v2',
				readOnly: true,
				isDefault: false
			}
		]);
		const page = render(TenantFlowPicker, { client, tenants: sampleTenants() });
		expect(client.flowPresets).not.toHaveBeenCalled();
		await fireEvent.click(page.getByRole('radio', { name: t('tn.flows.copy') }));
		await waitFor(() => expect(page.getByRole('checkbox', { name: /Login A/ })).toBeChecked());
		await fireEvent.click(page.getByRole('checkbox', { name: /Login B/ }));
		const defaults = page.getByRole('combobox', { name: t('tn.flows.default', { kind: 'login' }) });
		expect(defaults.querySelectorAll('option')).toHaveLength(2);
		await fireEvent.change(defaults, { target: { value: 'b' } });
		expect(defaults).toHaveValue('b');
		await fireEvent.click(page.getByRole('checkbox', { name: /Login B/ }));
		expect(defaults).toHaveValue('a');
		await fireEvent.click(page.getByRole('radio', { name: t('tn.flows.none') }));
		expect(page.queryByRole('combobox')).toBeNull();
	});
	it('shows a retry when the source cannot be read', async () => {
		const client = fakeTenants({ failOn: { flowPresets: 500 } });
		const page = render(TenantFlowPicker, { client, tenants: sampleTenants() });
		await fireEvent.click(page.getByRole('radio', { name: t('tn.flows.copy') }));
		await waitFor(() => expect(page.getByText(t('tn.flows.failed'))).toBeVisible());
		expect(page.getByRole('button', { name: t('common.retry') })).toBeVisible();
	});
});

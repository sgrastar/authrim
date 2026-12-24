<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, fn, waitFor } from 'storybook/test';
	import { createFakeExternalProviders } from '#lib/api/fake/external-providers-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import AddSocialProviderDialog from './AddSocialProviderDialog.svelte';

	const onadded = fn();
	const { Story } = defineMeta({
		title: 'Pages/Authentication/Add social provider',
		component: AddSocialProviderDialog,
		tags: ['autodocs'],
		args: {
			open: true,
			client: createFakeExternalProviders(),
			taken: [],
			issuer: 'https://acme.auth.example.com',
			serviceFlowsHref: '/admin/applications/all',
			onadded,
			oncancel: fn()
		}
	});
	// A field's name may be followed by its required mark.
	const required = (name: string) => new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);
</script>

<Story
	name="Google"
	play={async ({ canvas, userEvent }) => {
		await expect(
			canvas.getByText('https://acme.auth.example.com/auth/external/google/callback')
		).toBeInTheDocument();
		await userEvent.click(canvas.getByRole('button', { name: t('soc.new.submit') }));
		await expect(onadded).not.toHaveBeenCalled();
		await userEvent.type(
			canvas.getByRole('textbox', { name: required(t('soc.f.clientId')) }),
			'client-1'
		);
		await userEvent.type(
			canvas.getByLabelText(required(t('soc.f.secret')), { selector: 'input' }),
			'demo-secret'
		);
		await userEvent.click(canvas.getByRole('button', { name: t('soc.new.submit') }));
		await waitFor(() => expect(onadded).toHaveBeenCalledWith({ id: 'new-1', name: 'Google' }));
	}}
/>

<!-- A provider of your own that speaks OpenID Connect is added in service flows. -->
<Story
	name="Other OpenID Connect"
	play={async ({ canvas, userEvent }) => {
		await userEvent.selectOptions(
			canvas.getByRole('combobox', { name: t('soc.f.template') }),
			'oidc'
		);
		await expect(canvas.getByRole('link', { name: t('soc.serviceFlows') })).toBeInTheDocument();
		await expect(canvas.getByRole('button', { name: t('soc.new.submit') })).toBeDisabled();
	}}
/>

<Story
	name="Apple"
	play={async ({ canvas, userEvent }) => {
		await userEvent.selectOptions(
			canvas.getByRole('combobox', { name: t('soc.f.template') }),
			'apple'
		);
		await expect(
			canvas.getByRole('textbox', { name: required(t('soc.f.privateKey')) })
		).toBeInTheDocument();
	}}
/>

<Story
	name="Other OAuth 2.0"
	play={async ({ canvas, userEvent }) => {
		await userEvent.selectOptions(
			canvas.getByRole('combobox', { name: t('soc.f.template') }),
			'oauth2'
		);
		await expect(
			canvas.getByRole('textbox', { name: required(t('soc.f.tokenEndpoint')) })
		).toBeInTheDocument();
	}}
/>

<Story name="No issuer" args={{ issuer: '' }} />

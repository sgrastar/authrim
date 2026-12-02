<script module lang="ts">
	import { defineMeta } from '@storybook/addon-svelte-csf';
	import { expect, fn, userEvent, within } from 'storybook/test';
	import AuthPageShell from '#lib/components/AuthPageShell.svelte';
	import LoginUIFrame from '#lib/storybook/LoginUIFrame.svelte';
	import { consentBase, consentItems, informationRelease, samlConsent } from './consent-fixtures';
	import ConsentView from './ConsentView.svelte';

	const { Story } = defineMeta({
		title: 'Screens/Consent',
		component: ConsentView,
		tags: ['autodocs'],
		args: {
			consentData: consentBase,
			onSwitchAccount: fn(),
			onAllow: fn(),
			onDeny: fn()
		},
		parameters: {
			layout: 'fullscreen',
			docs: {
				description: {
					component:
						'What an application is asking to access. Parts appear by tenant and client settings: trusted badge, delegated access warning, roles, consent items (required items block Allow until given), and the information shared with the app (one line per item: required rows are ticked and locked, optional ones start ticked and can be unticked; values appear only when the app shows them). The route (`src/routes/(main)/consent`) owns the requests.'
				}
			}
		}
	});
</script>

{#snippet page(args: Parameters<typeof ConsentView>[1])}
	<LoginUIFrame fit="page">
		<AuthPageShell wide><ConsentView {...args} /></AuthPageShell>
	</LoginUIFrame>
{/snippet}

<Story name="Loading" args={{ loading: true, consentData: null }}>
	{#snippet template(args)}{@render page(args)}{/snippet}
</Story>

<Story name="Failed to load" args={{ consentData: null, error: 'The request is not valid.' }}>
	{#snippet template(args)}{@render page(args)}{/snippet}
</Story>

<Story name="Default">
	{#snippet template(args)}{@render page(args)}{/snippet}
</Story>

<Story
	name="Trusted client"
	args={{ consentData: { ...consentBase, client: { ...consentBase.client, is_trusted: true } } }}
>
	{#snippet template(args)}{@render page(args)}{/snippet}
</Story>

<Story
	name="Delegated access"
	args={{
		consentData: {
			...consentBase,
			acting_as: {
				id: 'u2',
				name: 'Grace Hopper',
				email: 'grace@example.com',
				relationship_type: 'guardian',
				permission_level: 'full'
			},
			features: { ...consentBase.features, acting_as_enabled: true }
		}
	}}
>
	{#snippet template(args)}{@render page(args)}{/snippet}
</Story>

<Story
	name="Roles"
	args={{
		consentData: {
			...consentBase,
			roles: ['admin', 'billing'],
			features: { acting_as_enabled: false, show_roles: true }
		}
	}}
>
	{#snippet template(args)}{@render page(args)}{/snippet}
</Story>

<Story
	name="Consent items (blocking)"
	args={{
		consentData: { ...consentBase, consent_management_enabled: true, consent_items: consentItems },
		consentItemDecisions: { tos: 'denied', 'terms-update': 'denied', news: 'denied' }
	}}
>
	{#snippet template(args)}{@render page(args)}{/snippet}
</Story>

<Story
	name="Consent items (all given)"
	args={{
		consentData: { ...consentBase, consent_management_enabled: true, consent_items: consentItems },
		consentItemDecisions: { tos: 'granted', 'terms-update': 'granted', news: 'denied' }
	}}
>
	{#snippet template(args)}{@render page(args)}{/snippet}
</Story>

<Story
	name="Information release"
	args={{ consentData: { ...consentBase, information_release: informationRelease } }}
>
	{#snippet template(args)}{@render page(args)}{/snippet}
</Story>

<Story
	name="Information release (values hidden)"
	args={{
		consentData: {
			...consentBase,
			information_release: { ...informationRelease, show_values: false }
		}
	}}
>
	{#snippet template(args)}{@render page(args)}{/snippet}
</Story>

<Story name="SAML service provider" args={{ consentData: samlConsent }}>
	{#snippet template(args)}{@render page(args)}{/snippet}
</Story>

<Story
	name="Information release (toggle optional)"
	args={{ consentData: { ...consentBase, information_release: informationRelease } }}
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		// Language-independent: the required items come first, ticked and locked; then the optional
		// ones in the order given (phone, birthdate, ...), ticked and free to untick.
		const boxes = canvas.getAllByRole('checkbox') as HTMLInputElement[];
		const required = boxes.filter((box) => box.disabled);
		const [phone, birthdate] = boxes.filter((box) => !box.disabled);
		await expect(required).toHaveLength(2);
		for (const box of required) await expect(box).toBeChecked();
		await expect(phone).toBeChecked();
		await expect(birthdate).toBeChecked();
		await userEvent.click(phone);
		await expect(phone).not.toBeChecked();
		await expect(birthdate).toBeChecked();
		await userEvent.click(phone);
		await expect(phone).toBeChecked();
	}}
>
	{#snippet template(args)}{@render page(args)}{/snippet}
</Story>

<Story name="Allowing" args={{ allowLoading: true }}>
	{#snippet template(args)}{@render page(args)}{/snippet}
</Story>

<Story
	name="Allow and deny"
	play={async ({ canvasElement, args }) => {
		const canvas = within(canvasElement);
		const buttons = canvas.getAllByRole('button');
		await userEvent.click(buttons.at(-1)!);
		await expect(args.onAllow).toHaveBeenCalledOnce();
		await userEvent.click(buttons.at(-2)!);
		await expect(args.onDeny).toHaveBeenCalledOnce();
	}}
>
	{#snippet template(args)}{@render page(args)}{/snippet}
</Story>

<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, fn, userEvent, within } from 'storybook/test';
	import AuthPageShell from '#lib/components/AuthPageShell.svelte';
	import LoginUIFrame from '#lib/storybook/LoginUIFrame.svelte';
	import {
		credentialConsent,
		credentialConsentPartial,
		credentialRefusal
	} from './consent-fixtures';
	import CredentialConsentView from './CredentialConsentView.svelte';

	const { Story } = defineMeta({
		title: 'Screens/Credential consent',
		component: CredentialConsentView,
		tags: ['autodocs'],
		args: {
			consentData: credentialConsent,
			onAllow: fn(),
			onDeny: fn()
		},
		parameters: {
			layout: 'fullscreen',
			docs: {
				description: {
					component:
						"A wallet asking for the user's identity credential: who issues it, which wallet keeps it, and each detail that would be put in it, with its value. An email address is only included once it is verified, and a detail the account does not have says it is not included. When the account cannot be issued the credential (or the details changed while the screen was open) there is nothing to approve and one button back to the wallet. The route (`src/routes/(main)/consent`) owns the requests; the lite Login UI draws the same content (`src/routes/__lite/consent`)."
				}
			}
		}
	});
</script>

{#snippet page(args: Parameters<typeof CredentialConsentView>[1])}
	<LoginUIFrame fit="page">
		<AuthPageShell wide><CredentialConsentView {...args} /></AuthPageShell>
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

<Story name="Some details not included" args={{ consentData: credentialConsentPartial }}>
	{#snippet template(args)}{@render page(args)}{/snippet}
</Story>

<Story name="Nothing to issue" args={{ consentData: credentialRefusal('no_claims') }}>
	{#snippet template(args)}{@render page(args)}{/snippet}
</Story>

<Story name="Not eligible" args={{ consentData: credentialRefusal('not_eligible') }}>
	{#snippet template(args)}{@render page(args)}{/snippet}
</Story>

<Story name="Details changed" args={{ consentData: credentialRefusal('claims_changed') }}>
	{#snippet template(args)}{@render page(args)}{/snippet}
</Story>

<Story name="Unavailable" args={{ consentData: credentialRefusal('unavailable') }}>
	{#snippet template(args)}{@render page(args)}{/snippet}
</Story>

<Story
	name="Temporary failure (retry)"
	args={{ error: 'The service is temporarily unavailable. Try again in a moment.' }}
>
	{#snippet template(args)}{@render page(args)}{/snippet}
</Story>

<Story
	name="Expired (start again from the wallet)"
	args={{ blocked: true, error: 'The sign-in request has expired. Start again from the app.' }}
>
	{#snippet template(args)}{@render page(args)}{/snippet}
</Story>

<Story name="Issuing" args={{ allowLoading: true }}>
	{#snippet template(args)}{@render page(args)}{/snippet}
</Story>

<Story
	name="Allow and deny"
	play={async ({ canvasElement, args }) => {
		const canvas = within(canvasElement);
		await expect(canvas.getByText('Lovelace')).toBeTruthy();
		const buttons = canvas.getAllByRole('button');
		await userEvent.click(buttons.at(-1)!);
		await expect(args.onAllow).toHaveBeenCalledOnce();
		await userEvent.click(buttons.at(-2)!);
		await expect(args.onDeny).toHaveBeenCalledOnce();
	}}
>
	{#snippet template(args)}{@render page(args)}{/snippet}
</Story>

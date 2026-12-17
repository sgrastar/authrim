<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { get } from 'svelte/store';
	import { expect, fn } from 'storybook/test';
	import { LL } from '$i18n/i18n-svelte';
	import LoginUIFrame from '#lib/storybook/LoginUIFrame.svelte';
	import PasskeyEnrolmentView from './PasskeyEnrolmentView.svelte';

	const { Story } = defineMeta({
		title: 'Screens/Passkey enrolment',
		component: PasskeyEnrolmentView,
		tags: ['autodocs'],
		args: { state: 'checking', waiting: true, onRegister: fn(), onRetry: fn(), onCheckAgain: fn() },
		parameters: {
			layout: 'fullscreen',
			docs: {
				description: {
					component:
						"The page an administrator's one-time link opens (`/enroll/passkey#u=<user>&t=<token>`), where the person registers a passkey. The route reads the secret from the address fragment, removes it from the address, and drives this view through its states; one story per state."
				}
			}
		}
	});
</script>

{#snippet page(args: Parameters<typeof PasskeyEnrolmentView>[1])}
	<LoginUIFrame fit="page"><PasskeyEnrolmentView {...args} /></LoginUIFrame>
{/snippet}

<Story name="Checking" args={{ state: 'checking' }}>
	{#snippet template(args)}{@render page(args)}{/snippet}
</Story>

<Story
	name="Ready"
	args={{ state: 'ready' }}
	play={async ({ canvas, userEvent, args }) => {
		await userEvent.click(canvas.getByRole('button', { name: get(LL).enrol_register() }));
		await expect(args.onRegister).toHaveBeenCalledTimes(1);
	}}
>
	{#snippet template(args)}{@render page(args)}{/snippet}
</Story>

<Story
	name="Registering"
	args={{ state: 'registering' }}
	play={async ({ canvas }) => {
		await expect(canvas.getByRole('button', { name: get(LL).enrol_register() })).toBeDisabled();
	}}
>
	{#snippet template(args)}{@render page(args)}{/snippet}
</Story>

<Story
	name="Done"
	args={{ state: 'done' }}
	play={async ({ canvas }) => {
		await expect(canvas.getByRole('link', { name: get(LL).enrol_signIn() })).toHaveAttribute(
			'href',
			'/login'
		);
	}}
>
	{#snippet template(args)}{@render page(args)}{/snippet}
</Story>

<Story name="Finishing" args={{ state: 'finishing' }}>
	{#snippet template(args)}{@render page(args)}{/snippet}
</Story>

<Story
	name="Finishing, stopped asking"
	args={{ state: 'finishing', waiting: false }}
	play={async ({ canvas, userEvent, args }) => {
		await userEvent.click(canvas.getByRole('button', { name: get(LL).enrol_checkAgain() }));
		await expect(args.onCheckAgain).toHaveBeenCalledTimes(1);
	}}
>
	{#snippet template(args)}{@render page(args)}{/snippet}
</Story>

<Story name="Link already used" args={{ state: 'used' }}>
	{#snippet template(args)}{@render page(args)}{/snippet}
</Story>

<Story name="Link expired" args={{ state: 'expired' }}>
	{#snippet template(args)}{@render page(args)}{/snippet}
</Story>

<Story name="Link withdrawn" args={{ state: 'revoked' }}>
	{#snippet template(args)}{@render page(args)}{/snippet}
</Story>

<Story name="Link invalid" args={{ state: 'invalid' }}>
	{#snippet template(args)}{@render page(args)}{/snippet}
</Story>

<Story name="Already has a passkey" args={{ state: 'already_has_passkey' }}>
	{#snippet template(args)}{@render page(args)}{/snippet}
</Story>

<Story name="Account unavailable" args={{ state: 'account_unavailable' }}>
	{#snippet template(args)}{@render page(args)}{/snippet}
</Story>

<Story name="Browser unsupported" args={{ state: 'unsupported' }}>
	{#snippet template(args)}{@render page(args)}{/snippet}
</Story>

<Story
	name="Cancelled"
	args={{ state: 'cancelled' }}
	play={async ({ canvas, userEvent, args }) => {
		await userEvent.click(canvas.getByRole('button', { name: get(LL).enrol_tryAgain() }));
		await expect(args.onRetry).toHaveBeenCalledTimes(1);
	}}
>
	{#snippet template(args)}{@render page(args)}{/snippet}
</Story>

<Story
	name="Too many attempts"
	args={{ state: 'rate_limited' }}
	play={async ({ canvas, userEvent, args }) => {
		await userEvent.click(canvas.getByRole('button', { name: get(LL).enrol_tryAgain() }));
		await expect(args.onRetry).toHaveBeenCalledTimes(1);
	}}
>
	{#snippet template(args)}{@render page(args)}{/snippet}
</Story>

<Story
	name="Error"
	exportName="ErrorState"
	args={{ state: 'error' }}
	play={async ({ canvas, userEvent, args }) => {
		await userEvent.click(canvas.getByRole('button', { name: get(LL).enrol_tryAgain() }));
		await expect(args.onRetry).toHaveBeenCalledTimes(1);
	}}
>
	{#snippet template(args)}{@render page(args)}{/snippet}
</Story>

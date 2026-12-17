<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, fn, userEvent } from 'storybook/test';
	import { createFakePasskeyLinks } from '#lib/api/fake/passkey-links-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import PasskeyLinkDialog from './PasskeyLinkDialog.svelte';

	const { Story } = defineMeta({
		component: PasskeyLinkDialog,
		tags: ['autodocs'],
		parameters: {
			docs: {
				description: {
					component:
						'Issues a **passkey registration link** for one user (`POST /api/admin/users/:id/passkey-enrolment-links`, after a step-up). The link is single use and is not sent anywhere: the administrator copies it and hands it over. It is returned once, so it is shown once, in a read-only field with **Show** and **Copy**, and closing the dialog drops it. A user who already has a passkey needs **Allow registering an additional passkey** and a reason of 1 to 500 characters; without the tick, issuing is disabled and the dialog says why. The API refusals each have their own message.'
				}
			}
		}
	});

	const args = {
		client: createFakePasskeyLinks(),
		userId: 'usr_1',
		open: true,
		hasPasskey: false,
		onclose: fn(),
		onissued: fn()
	};
	const submit = (canvas: { getByRole: (role: string, options: object) => HTMLElement }) =>
		userEvent.click(canvas.getByRole('button', { name: t('usr.pl.issue.submit') }));
</script>

<!-- A user without a passkey: the explanation and the button, nothing to fill in. -->
<Story
	name="Form"
	{args}
	play={async ({ canvas }) => {
		await canvas.findByRole('heading', { name: t('usr.pl.issue.title') });
		await expect(canvas.getByRole('button', { name: t('usr.pl.issue.submit') })).toBeEnabled();
		expect(canvas.queryByRole('checkbox')).toBeNull();
	}}
/>

<!-- The user already has a passkey: issuing waits for the tick. -->
<Story
	name="User already has a passkey"
	args={{ ...args, hasPasskey: true, client: createFakePasskeyLinks({ hasPasskey: true }) }}
	play={async ({ canvas }) => {
		await canvas.findByText(t('usr.pl.has'));
		await expect(canvas.getByRole('button', { name: t('usr.pl.issue.submit') })).toBeDisabled();
	}}
/>

<!-- The tick asks for a reason. -->
<Story
	name="Additional passkey needs a reason"
	args={{ ...args, hasPasskey: true, client: createFakePasskeyLinks({ hasPasskey: true }) }}
	play={async ({ canvas }) => {
		await userEvent.click(await canvas.findByRole('checkbox', { name: t('usr.pl.additional') }));
		await expect(canvas.getByLabelText(t('usr.pl.reason'))).toBeVisible();
		await submit(canvas);
		await canvas.findByText(t('usr.pl.reason.required'));
	}}
/>

<Story
	name="Submitting"
	args={{ ...args, client: createFakePasskeyLinks({ hang: true }) }}
	play={async ({ canvas }) => {
		await submit(canvas);
		await expect(await canvas.findByRole('button', { name: t('common.cancel') })).toBeDisabled();
	}}
/>

<!-- The link is shown once; closing the dialog drops it. -->
<Story
	name="Link issued"
	{args}
	play={async ({ canvas }) => {
		await submit(canvas);
		await canvas.findByText(t('usr.pl.link'));
		await expect(canvas.getByRole('button', { name: t('copy.copy') })).toBeVisible();
		await canvas.findByText(t('usr.pl.link.hint'));
		await expect(canvas.getByRole('button', { name: t('usr.pl.done.close') })).toBeVisible();
	}}
/>

<Story
	name="Refused: already has a passkey"
	args={{ ...args, client: createFakePasskeyLinks({ issueRefusal: 'user_already_has_passkey' }) }}
	play={async ({ canvas }) => {
		await submit(canvas);
		await canvas.findByText(t('usr.pl.err.hasPasskey'));
	}}
/>

<Story
	name="Refused: account not active"
	args={{ ...args, client: createFakePasskeyLinks({ issueRefusal: 'account_not_active' }) }}
	play={async ({ canvas }) => {
		await submit(canvas);
		await canvas.findByText(t('usr.pl.err.notActive'));
	}}
/>

<Story
	name="Refused: account busy"
	args={{ ...args, client: createFakePasskeyLinks({ issueRefusal: 'account_busy' }) }}
	play={async ({ canvas }) => {
		await submit(canvas);
		await canvas.findByText(t('usr.pl.err.busy'));
	}}
/>

<Story
	name="Refused: previous link still being applied"
	args={{
		...args,
		client: createFakePasskeyLinks({ issueRefusal: 'enrolment_publication_pending' })
	}}
	play={async ({ canvas }) => {
		await submit(canvas);
		await canvas.findByText(t('usr.pl.err.pending'));
	}}
/>

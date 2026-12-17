<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, userEvent, within } from 'storybook/test';
	import type { PasskeyEnrolmentLinkState } from '#lib/api/admin-user-passkey-links.js';
	import { LINK_NOW, createFakePasskeyLinks } from '#lib/api/fake/passkey-links-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { waitForSettledToasts } from '#lib/ui/stories/toast-settled.js';
	import Toaster from '#lib/ui/toast/Toaster.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import UserPasskeyLinkCard from './UserPasskeyLinkCard.svelte';

	const { Story } = defineMeta({
		component: UserPasskeyLinkCard,
		tags: ['autodocs'],
		parameters: {
			docs: {
				description: {
					component:
						'The **Passkey registration link** card on the sign-in tab of a user: where the latest link stands (none, waiting to be used with its end time, used, revoked or expired), **Issue passkey registration link** and, while a link is waiting, **Revoke link** with a confirmation. Both ask for a step-up first. The page leaves the card out for an admin who may not write users or lacks a tenant administrator’s role.'
				}
			}
		}
	});

	const FAR = Date.UTC(2099, 0, 1);
	const link = (
		status: PasskeyEnrolmentLinkState['status'],
		expiresAt = FAR
	): PasskeyEnrolmentLinkState => ({
		status,
		issuedAt: LINK_NOW,
		expiresAt,
		issuedBy: 'admin',
		allowAdditional: false
	});
	const base = { userId: 'usr_1', hasPasskey: false };
	const waiting = { ...base, client: createFakePasskeyLinks({ current: link('issued') }) };
</script>

<Story
	name="No link"
	args={{ ...base, client: createFakePasskeyLinks() }}
	play={async ({ canvas }) => {
		await canvas.findByText(t('usr.pl.s.none'));
		await expect(canvas.getByRole('button', { name: t('usr.pl.issue') })).toBeEnabled();
		expect(canvas.queryByRole('button', { name: t('usr.pl.revoke') })).toBeNull();
	}}
/>

<Story
	name="Waiting to be used"
	args={waiting}
	play={async ({ canvas }) => {
		await canvas.findByText(t('usr.pl.s.issued'));
		await canvas.findByText(t('usr.pl.validUntil'));
		await expect(canvas.getByRole('button', { name: t('usr.pl.revoke') })).toBeVisible();
	}}
/>

<Story
	name="Used"
	args={{ ...base, client: createFakePasskeyLinks({ current: link('consumed') }) }}
	play={async ({ canvas }) => {
		await canvas.findByText(t('usr.pl.s.consumed'));
		expect(canvas.queryByRole('button', { name: t('usr.pl.revoke') })).toBeNull();
	}}
/>

<Story
	name="Revoked"
	args={{ ...base, client: createFakePasskeyLinks({ current: link('revoked') }) }}
	play={async ({ canvas }) => {
		await canvas.findByText(t('usr.pl.s.revoked'));
	}}
/>

<Story
	name="Expired"
	args={{ ...base, client: createFakePasskeyLinks({ current: link('expired', LINK_NOW) }) }}
	play={async ({ canvas }) => {
		await canvas.findByText(t('usr.pl.s.expired'));
		await canvas.findByText(t('usr.pl.expiredAt'));
	}}
/>

<Story
	name="Could not be loaded"
	args={{ ...base, client: createFakePasskeyLinks({ failRead: true }) }}
	play={async ({ canvas }) => {
		await canvas.findByText(t('usr.pl.loadFailed'));
		await expect(canvas.getByRole('button', { name: t('common.retry') })).toBeEnabled();
	}}
/>

<Story
	name="Issue dialog"
	args={{ ...base, client: createFakePasskeyLinks() }}
	play={async ({ canvas }) => {
		await userEvent.click(await canvas.findByRole('button', { name: t('usr.pl.issue') }));
		await canvas.findByRole('heading', { name: t('usr.pl.issue.title') });
	}}
/>

<Story
	name="Revoke confirmation"
	args={waiting}
	play={async ({ canvas }) => {
		await userEvent.click(await canvas.findByRole('button', { name: t('usr.pl.revoke') }));
		await canvas.findByRole('heading', { name: t('usr.pl.revoke.title') });
		await canvas.findByText(t('usr.pl.revoke.body'));
	}}
/>

<Story
	name="Revoke refused"
	args={{
		...base,
		client: createFakePasskeyLinks({
			current: link('issued'),
			revokeRefusal: 'enrolment_link_used'
		})
	}}
	play={async ({ canvas, canvasElement }) => {
		toast.dismissAll();
		await userEvent.click(await canvas.findByRole('button', { name: t('usr.pl.revoke') }));
		const dialog = await canvas.findByRole('dialog');
		const buttons = dialog.querySelectorAll('button');
		await userEvent.click(buttons[buttons.length - 1] as HTMLElement);
		await expect(
			await within(canvasElement.ownerDocument.body).findByText(t('usr.pl.err.used'))
		).toBeVisible();
		await waitForSettledToasts();
	}}
>
	{#snippet template(storyArgs)}
		<UserPasskeyLinkCard {...storyArgs} />
		<Toaster />
	{/snippet}
</Story>

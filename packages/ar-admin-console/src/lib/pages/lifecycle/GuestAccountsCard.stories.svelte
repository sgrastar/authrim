<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, userEvent } from 'storybook/test';
	import { fakeAccountLifecycle } from '#lib/api/fake/account-lifecycle-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import GuestAccountsCard from './GuestAccountsCard.svelte';

	const userHref = (userId: string) => `/admin/users/all/${userId}`;

	const { Story } = defineMeta({
		title: 'Pages/Users/Account lifecycle/Guest accounts card',
		component: GuestAccountsCard,
		tags: ['autodocs'],
		args: { userHref }
	});
</script>

<Story
	name="Loaded"
	args={{ client: fakeAccountLifecycle() }}
	play={async ({ canvas }) => {
		await expect(await canvas.findByRole('link', { name: 'guest_01a9' })).toHaveAttribute(
			'href',
			'/admin/users/all/guest_01a9'
		);
		// A deleted account has no user page to open.
		await expect(canvas.queryByRole('link', { name: 'guest_06e2' })).toBeNull();
		await expect(canvas.getByText(t('lc.retrying'))).toBeVisible();
	}}
/>

<Story
	name="Page by page"
	args={{ client: fakeAccountLifecycle(), pageSize: 4 }}
	play={async ({ canvas }) => {
		await canvas.findByText(t('lc.guests.countMore', { n: 4 }));
		await userEvent.click(canvas.getByRole('button', { name: t('lc.guests.more') }));
		await canvas.findByText(t('lc.guests.count', { n: 6 }));
	}}
/>

<Story
	name="Empty"
	args={{ client: fakeAccountLifecycle({ guests: [] }) }}
	play={async ({ canvas }) => {
		await canvas.findByText(t('lc.guests.empty'));
	}}
/>

<Story
	name="Load failed"
	args={{ client: fakeAccountLifecycle({ failOn: { listGuests: 503 } }) }}
	play={async ({ canvas }) => {
		await canvas.findByRole('button', { name: t('load.retry') });
	}}
/>

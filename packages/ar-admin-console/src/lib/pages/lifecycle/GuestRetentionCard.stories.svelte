<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, fn, screen, userEvent, within } from 'storybook/test';
	import { fakeAccountLifecycle } from '#lib/api/fake/account-lifecycle-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import GuestRetentionCard from './GuestRetentionCard.svelte';

	const userHref = (userId: string) => `/admin/users/all/${userId}`;

	const { Story } = defineMeta({
		title: 'Pages/Users/Account lifecycle/Guest retention card',
		component: GuestRetentionCard,
		tags: ['autodocs'],
		args: { userHref, canApply: true, onapplied: fn() }
	});
</script>

<Story
	name="Preview and apply"
	args={{ client: fakeAccountLifecycle() }}
	play={async ({ canvas, args }) => {
		// Nothing can be applied before it has been previewed.
		await expect(canvas.queryByRole('button', { name: t('lc.retention.apply') })).toBeNull();
		await userEvent.click(canvas.getByRole('button', { name: t('lc.retention.preview') }));
		await userEvent.click(await canvas.findByRole('button', { name: t('lc.retention.apply') }));
		const dialog = await screen.findByRole('alertdialog').catch(() => screen.getByRole('dialog'));
		await expect(dialog).toHaveTextContent(t('lc.confirm.deleteNowBody', { n: 1, due: 1 }));
		await userEvent.click(within(dialog).getByRole('button', { name: t('lc.retention.apply') }));
		await canvas.findByText(t('lc.retention.done', { applied: 1, unchanged: 1, skipped: 0 }));
		await expect(args.onapplied).toHaveBeenCalled();
	}}
/>

<Story
	name="Automatic deletion off"
	args={{
		client: fakeAccountLifecycle({ days: null })
	}}
	play={async ({ canvas }) => {
		await userEvent.click(canvas.getByRole('button', { name: t('lc.retention.preview') }));
		await canvas.findByText(t('lc.retention.off'));
		await userEvent.click(canvas.getByRole('button', { name: t('lc.retention.apply') }));
		await screen.findByText(t('lc.confirm.keepBody', { n: 1 }));
		await userEvent.click(screen.getByRole('button', { name: t('common.cancel') }));
	}}
/>

<Story
	name="Read only"
	args={{ client: fakeAccountLifecycle(), canApply: false }}
	play={async ({ canvas }) => {
		await userEvent.click(canvas.getByRole('button', { name: t('lc.retention.preview') }));
		await canvas.findByText(t('lc.retention.cannotApply'));
		await expect(canvas.queryByRole('button', { name: t('lc.retention.apply') })).toBeNull();
	}}
/>

<Story
	name="Unsaved settings"
	args={{ client: fakeAccountLifecycle(), unsaved: true }}
	play={async ({ canvas }) => {
		await expect(canvas.getByRole('button', { name: t('lc.retention.preview') })).toBeDisabled();
		await expect(canvas.getByText(t('lc.retention.unsaved'))).toBeVisible();
	}}
/>

<Story
	name="No guests"
	args={{ client: fakeAccountLifecycle({ guests: [] }) }}
	play={async ({ canvas }) => {
		await userEvent.click(canvas.getByRole('button', { name: t('lc.retention.preview') }));
		await canvas.findByText(t('lc.retention.none'));
	}}
/>

<Story
	name="Preview out of date"
	args={{ client: fakeAccountLifecycle({ failOn: { applyRetention: 409 } }) }}
	play={async ({ canvas }) => {
		await userEvent.click(canvas.getByRole('button', { name: t('lc.retention.preview') }));
		await userEvent.click(await canvas.findByRole('button', { name: t('lc.retention.apply') }));
		const confirm = await screen.findByRole('button', {
			name: t('common.cancel')
		});
		await userEvent.click(
			within(confirm.closest('dialog')!).getByRole('button', { name: t('lc.retention.apply') })
		);
		await canvas.findByText(t('lc.retention.expired'));
		await expect(canvas.queryByRole('button', { name: t('lc.retention.apply') })).toBeNull();
	}}
/>

<Story
	name="Preview failed"
	args={{ client: fakeAccountLifecycle({ failOn: { previewRetention: 503 } }) }}
	play={async ({ canvas }) => {
		await userEvent.click(canvas.getByRole('button', { name: t('lc.retention.preview') }));
		await canvas.findByText(t('lc.retention.previewFailed'));
	}}
/>

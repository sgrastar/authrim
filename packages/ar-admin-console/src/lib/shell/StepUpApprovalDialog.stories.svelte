<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, fn, screen, userEvent, within } from 'storybook/test';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import StepUpApprovalDialog from './StepUpApprovalDialog.svelte';

	const { Story } = defineMeta({
		component: StepUpApprovalDialog,
		tags: ['autodocs'],
		args: { onsubmit: fn(), ondismiss: fn(), onwithdraw: fn() }
	});

	const waiting = {
		kind: 'waiting' as const,
		operation: 'client.trust.activate',
		expiresAt: Date.UTC(2099, 0, 1),
		unread: false,
		withdrawing: false,
		withdrawFailed: false
	};
	const ended = (
		outcome: 'denied' | 'expired' | 'cancelled' | 'used',
		approver: string | null
	) => ({
		kind: 'ended' as const,
		outcome,
		operation: 'client.trust.activate',
		approver
	});
	const dialog = async () => within(await screen.findByRole('dialog'));
</script>

<Story
	name="Ask, with a note"
	args={{ view: { kind: 'ask', operation: 'tenant.backup.export', note: '' } }}
	play={async ({ args }) => {
		const box = await dialog();
		await userEvent.type(box.getByLabelText(/Note|メモ/), 'Monthly backup');
		await userEvent.click(box.getByRole('button', { name: t('stepUp.approval.ask.submit') }));
		await expect(args.onsubmit).toHaveBeenCalledWith('Monthly backup');
	}}
/>

<Story
	name="Waiting"
	args={{ view: waiting }}
	play={async ({ args }) => {
		const box = await dialog();
		await userEvent.click(box.getByRole('button', { name: t('stepUp.approval.withdraw') }));
		await expect(args.onwithdraw).toHaveBeenCalled();
		await userEvent.click(box.getByRole('button', { name: t('stepUp.approval.waiting.leave') }));
		await expect(args.ondismiss).toHaveBeenCalled();
	}}
/>

<!-- The operation cannot be sent the same way again: closing gives the approval up. -->
<Story
	name="Waiting, keep the window open"
	args={{ view: { ...waiting, keepOpen: true } }}
	play={async ({ args }) => {
		const box = await dialog();
		await expect(box.getByText(t('stepUp.approval.waiting.body.keepOpen'))).toBeVisible();
		await expect(
			box.queryByRole('button', { name: t('stepUp.approval.waiting.leave') })
		).toBeNull();
		await expect(box.getByRole('button', { name: t('stepUp.approval.withdraw') })).toBeVisible();
		await userEvent.click(box.getByRole('button', { name: t('common.close') }));
		await expect(args.ondismiss).toHaveBeenCalled();
	}}
/>

<Story name="Waiting, not readable" args={{ view: { ...waiting, unread: true } }} />
<Story name="Cancelling failed" args={{ view: { ...waiting, withdrawFailed: true } }} />

<Story name="Rejected" args={{ view: ended('denied', 'ken.ito@example.com') }} />
<Story name="Expired" args={{ view: ended('expired', null) }} />
<Story name="Cancelled" args={{ view: ended('cancelled', null) }} />
<Story name="Already used" args={{ view: ended('used', null) }} />

<Story name="Approval no longer usable" args={{ view: { kind: 'notice', notice: 'stale' } }} />
<Story name="Too many requests" args={{ view: { kind: 'notice', notice: 'limit' } }} />
<Story name="No approval needed now" args={{ view: { kind: 'notice', notice: 'not_needed' } }} />

<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect } from 'storybook/test';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import StepUpFacts from './StepUpFacts.svelte';

	const detail = {
		operation: 'client.trust.activate',
		operator: { id: 'adm_3', email: 'sam@example.com' },
		display: { client_id: 'portal', client_name: 'Customer portal' },
		canApprove: true,
		formIfApproved: 'escalation' as const,
		refusalReason: null
	};

	const { Story } = defineMeta({
		component: StepUpFacts,
		args: { detail, note: 'The new portal goes live today', showForm: true }
	});
</script>

<Story
	name="For an approver"
	play={async ({ canvas }) => {
		await expect(canvas.getByText(t('apv.stepUp.form.escalation'))).toBeVisible();
		await expect(canvas.getByText('Customer portal')).toBeVisible();
	}}
/>

<!-- What a change of the step-up settings does, as the server sums it up. -->
<Story
	name="Settings change"
	args={{
		detail: {
			...detail,
			operation: 'admin_step_up.policy.relax',
			display: {
				scope: 'tenant',
				overrides_lowered: 'client.trust.activate: L3→L2',
				overrides: 'client.trust.activate: L2; tenant.delete: L3',
				include_top_rank: false,
				approver_rank: 'peers_allowed'
			}
		},
		note: null
	}}
	play={async ({ canvas }) => {
		await expect(canvas.getByText(t('apv.stepUp.display.overrides_lowered'))).toBeVisible();
		await expect(canvas.getByText('client.trust.activate: L3→L2')).toBeVisible();
		await expect(canvas.getByText(t('apv.stepUp.display.approver_rank'))).toBeVisible();
	}}
/>

<!-- An operation without a summary of its own: the server names what it acts on. -->
<Story
	name="Target only"
	args={{
		detail: {
			...detail,
			operation: 'tenant.delete',
			display: { target: 'tenant-a' }
		}
	}}
	play={async ({ canvas }) => {
		await expect(canvas.getByText(t('apv.stepUp.display.target'))).toBeVisible();
		await expect(canvas.getByText('tenant-a')).toBeVisible();
	}}
/>

<!-- A summary the console has no name for keeps the API's, and so does an unknown operation. -->
<Story
	name="Unknown facts"
	args={{
		detail: {
			...detail,
			operation: 'webhook.destination.update',
			operator: { id: 'adm_3', email: null },
			display: { event_count: 3, signed: true },
			formIfApproved: 'peer'
		},
		note: null,
		showForm: false
	}}
/>

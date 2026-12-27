<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect } from 'storybook/test';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import StepUpOutcome from './StepUpOutcome.svelte';

	const at = Date.UTC(2026, 11, 20, 9);

	const { Story } = defineMeta({
		component: StepUpOutcome,
		args: {
			status: 'approved',
			decidedBy: 'Ken Ito',
			decidedAt: at,
			form: 'escalation',
			usedAt: null,
			useBefore: at + 15 * 60_000
		}
	});
</script>

<Story
	name="Approved by a higher role"
	play={async ({ canvas }) => {
		await expect(canvas.getByText(t('apv.stepUp.useBefore'))).toBeVisible();
	}}
/>
<Story
	name="Used"
	args={{ form: 'peer', usedAt: at + 60_000 }}
	play={async ({ canvas }) => {
		await expect(canvas.getByText(t('apv.stepUp.used'))).toBeVisible();
		await expect(canvas.getByText(t('apv.stepUp.form.peer'))).toBeVisible();
		await expect(canvas.queryByText(t('apv.stepUp.useBefore'))).toBeNull();
	}}
/>
<Story name="Rejected" args={{ status: 'denied', form: null }} />
<Story name="Expired" args={{ status: 'expired', decidedBy: null, decidedAt: null, form: null }} />
<Story
	name="Cancelled"
	args={{ status: 'cancelled', decidedBy: null, decidedAt: null, form: null }}
/>

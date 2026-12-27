<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, fn, userEvent } from 'storybook/test';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import StepUpLevelsField from './StepUpLevelsField.svelte';

	const { Story } = defineMeta({
		component: StepUpLevelsField,
		args: { value: {}, onvalue: fn() }
	});
</script>

<Story
	name="Nothing raised"
	play={async ({ canvas, args }) => {
		await userEvent.selectOptions(
			canvas.getByLabelText(t('set.level.add')),
			'client.secret.rotate'
		);
		await expect(args.onvalue).toHaveBeenCalledWith({ 'client.secret.rotate': 'L2' });
	}}
/>

<Story
	name="Raised operations"
	args={{ value: { 'client.trust.activate': 'L3', 'admin_step_up.approval.decide': 'L2' } }}
	play={async ({ canvas, args }) => {
		const name = t('stepUp.op.admin_step_up.approval.decide');
		const own = canvas.getByLabelText(t('set.level.for', { name }));
		// Approving is never itself two-person approval.
		await expect(own).not.toHaveTextContent(t('set.level.L3'));
		await userEvent.click(canvas.getByRole('button', { name: t('set.level.remove', { name }) }));
		await expect(args.onvalue).toHaveBeenCalledWith({ 'client.trust.activate': 'L3' });
	}}
/>

<Story
	name="Refused"
	args={{ value: { 'client.trust.activate': 'L3' }, error: 'Unknown operation' }}
/>
<Story name="Disabled" args={{ value: { 'client.trust.activate': 'L3' }, disabled: true }} />

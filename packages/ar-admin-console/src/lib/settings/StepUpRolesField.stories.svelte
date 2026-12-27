<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, fn, userEvent } from 'storybook/test';
	import { fakeAdminTeam } from '#lib/api/fake/admin-team-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import StepUpRolesField from './StepUpRolesField.svelte';

	const source = (signal?: AbortSignal) => fakeAdminTeam().listRoles(signal);

	const { Story } = defineMeta({
		component: StepUpRolesField,
		args: { label: 'Roles that need two-person approval', value: ['*'], onvalue: fn(), source }
	});
</script>

<Story
	name="All roles"
	play={async ({ canvas, args }) => {
		await userEvent.click(canvas.getByRole('radio', { name: t('set.roles.chosen') }));
		await expect(args.onvalue).toHaveBeenCalledWith([]);
	}}
/>
<Story name="Chosen roles" args={{ value: ['ar_tenant_admin', 'former_role'] }} />
<Story
	name="None chosen"
	args={{ value: [] }}
	play={async ({ canvas }) => {
		await expect(canvas.getByText(t('set.roles.none'))).toBeVisible();
	}}
/>
<Story
	name="Roles not readable"
	args={{ value: [], source: () => Promise.reject(new Error('offline')) }}
	play={async ({ canvas }) => {
		await expect(await canvas.findByText(t('set.roles.unread'))).toBeVisible();
	}}
/>
<Story name="Disabled" args={{ value: ['ar_tenant_admin'], disabled: true }} />

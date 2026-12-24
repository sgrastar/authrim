<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, fn } from 'storybook/test';
	import { persona } from '#lib/access/personas.js';
	import { fakeAdminRoles } from '#lib/api/fake/admin-roles-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import RoleListPage from '#lib/pages/team/RoleListPage.svelte';
	import RolePage from '#lib/pages/team/RolePage.svelte';
	import { platformRolesAccess } from './platform-admin-model';
	import { platformAssignments } from './platform-admin-samples';

	const { Story } = defineMeta({
		component: RoleListPage,
		tags: ['autodocs'],
		parameters: {
			layout: 'fullscreen',
			docs: {
				description: {
					component:
						'Platform → Administrators → Administrator roles (`/admin/platform/admins/roles`): the roles that can be given for every tenant. They are the same records as Settings → Administrator roles shows with the default tenant selected: the built-in roles, shared and read only, and that tenant’s custom ones, the only custom roles a global assignment can carry.'
				}
			}
		}
	});

	const who = persona('platform').access;
	const access = platformRolesAccess(who);
	const caller = { rank: 100, permissions: ['*'] };
	const onopen = fn();
	const oncreated = fn();
	const ondeleted = fn();
	const onopenadmin = fn();
</script>

<Story
	name="List"
	play={async ({ canvas, userEvent }) => {
		await canvas.findByText(t('pa.roles.desc'));
		await userEvent.click(
			await canvas.findByRole('button', { name: t('tr.list.open', { name: 'Billing reader' }) })
		);
		await expect(onopen).toHaveBeenCalledWith('role_custom_billing');
		await expect(canvas.getByText(t('pa.kind.custom'))).toBeInTheDocument();
	}}
>
	{#snippet template()}
		<RoleListPage client={fakeAdminRoles({ caller })} {access} newHref="#new" {onopen} platform />
	{/snippet}
</Story>

<Story
	name="Cannot load"
	play={async ({ canvas }) => {
		await canvas.findByRole('button', { name: t('common.retry') });
	}}
>
	{#snippet template()}
		<RoleListPage
			client={fakeAdminRoles({ failOn: { list: 500 } })}
			{access}
			newHref="#new"
			{onopen}
			platform
		/>
	{/snippet}
</Story>

<!-- Read only; a holder for one tenant is one of the default tenant. -->
<Story
	name="A built-in role"
	play={async ({ canvas }) => {
		await canvas.findByText(t('tr.d.systemNote'));
		await expect(canvas.queryByRole('button', { name: t('tr.d.save') })).toBeNull();
		await expect(canvas.getByText(t('pa.scope.home'))).toBeInTheDocument();
	}}
>
	{#snippet template()}
		<RolePage
			client={fakeAdminRoles({ caller, assignments: platformAssignments() })}
			roleId="role_ar_viewer"
			{access}
			{who}
			listHref="#roles"
			{oncreated}
			{ondeleted}
			{onopenadmin}
			platform
		/>
	{/snippet}
</Story>

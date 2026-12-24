<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect } from 'storybook/test';
	import { fakeAdminTeam } from '#lib/api/fake/admin-team-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import PlatformHome from './PlatformHome.svelte';

	const { Story } = defineMeta({
		component: PlatformHome,
		tags: ['autodocs'],
		parameters: { layout: 'fullscreen' }
	});
</script>

<!-- The page gets the default tenant, whichever tenant the console has selected. -->
<Story
	name="Default tenant found"
	play={async ({ canvas }) => {
		await canvas.findByText('acme');
	}}
>
	{#snippet template()}
		<PlatformHome client={fakeAdminTeam()} allowed title={t('nav.pa.users')}>
			{#snippet children(home)}<p>{home.defaultTenantId}</p>{/snippet}
		</PlatformHome>
	{/snippet}
</Story>

<Story
	name="Cannot read it"
	play={async ({ canvas }) => {
		await canvas.findByText(t('pa.home.failed'));
		await expect(canvas.getByRole('button', { name: t('common.retry') })).toBeInTheDocument();
	}}
>
	{#snippet template()}
		<PlatformHome
			client={fakeAdminTeam({ failOn: { crossTenantAdmins: 500 } })}
			allowed
			title={t('nav.pa.users')}
		>
			{#snippet children(home)}<p>{home.defaultTenantId}</p>{/snippet}
		</PlatformHome>
	{/snippet}
</Story>

<Story
	name="Not a platform administrator"
	play={async ({ canvas }) => {
		await canvas.findByText(t('access.none.title'));
		await expect(canvas.queryByText('acme')).toBeNull();
	}}
>
	{#snippet template()}
		<PlatformHome client={fakeAdminTeam()} allowed={false} title={t('nav.pa.users')}>
			{#snippet children(home)}<p>{home.defaultTenantId}</p>{/snippet}
		</PlatformHome>
	{/snippet}
</Story>

<!-- A roles reader without the permission to view administrators: the default tenant cannot be
     confirmed, so the roles are not shown and the missing permission is named. -->
<Story
	name="Roles reader without admin users permission"
	play={async ({ canvas }) => {
		await canvas.findByText(t('pa.roles.needsUsersRead'));
		await expect(canvas.queryByText('acme')).toBeNull();
		await expect(canvas.queryByRole('button')).toBeNull();
	}}
>
	{#snippet template()}
		<PlatformHome
			client={fakeAdminTeam({ failOn: { crossTenantAdmins: 403 } })}
			allowed
			title={t('nav.pa.roles')}
			refusedNote={t('pa.roles.needsUsersRead')}
		>
			{#snippet children(home)}<p>{home.defaultTenantId}</p>{/snippet}
		</PlatformHome>
	{/snippet}
</Story>

<script lang="ts">
	import { untrack } from 'svelte';
	import type { TeamAccess } from '#lib/access/access.js';
	import type { AdminTeamClient, CrossTenantAdmin } from '#lib/api/admin-team.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import AdminList from '#lib/pages/team/AdminList.svelte';
	import InvitationList from '#lib/pages/team/InvitationList.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import DataTable from '#lib/ui/patterns/DataTable.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import Tabs from '#lib/ui/patterns/Tabs.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import Link from '#lib/ui/primitives/Link.svelte';
	import Page from '#lib/ui/templates/Page.svelte';

	/**
	 * Platform → Administrators → Administrator users: those who hold a role for every tenant,
	 * and the invitations to become one. The older ones who belong to another tenant than the
	 * default are named below, to be changed in that tenant.
	 */
	interface Props {
		/** `platformAdminTeam` of the default tenant. */
		team: AdminTeamClient;
		access: TeamAccess;
		elsewhere: readonly CrossTenantAdmin[];
		inviteHref: string;
		onopen: (adminId: string) => void;
		tenantHref: (tenantId: string) => string;
		initialTab?: 'admins' | 'invitations';
	}

	let {
		team,
		access,
		elsewhere,
		inviteHref,
		onopen,
		tenantHref,
		initialTab = 'admins'
	}: Props = $props();

	let tab = $state<string>(untrack(() => initialTab));
	const tabs = $derived([
		{ id: 'admins', label: t('tm.tab.admins') },
		{ id: 'invitations', label: t('tm.tab.invitations') }
	]);
	const columns = $derived([
		{ key: 'email', label: t('tm.d.email') },
		{ key: 'tenant', label: t('pa.elsewhere.tenant'), width: '40%' }
	]);
</script>

<Page>
	<PageHeader title={t('nav.pa.users')}>
		{#snippet actions()}
			{#if access.inviteForm}
				<Button variant="primary" icon="userPlus" href={inviteHref}>{t('tm.invite')}</Button>
			{/if}
		{/snippet}
	</PageHeader>

	<Tabs label={t('nav.pa.users')} items={tabs} bind:value={tab}>
		{#snippet panel(id)}
			{#if id === 'invitations'}
				<InvitationList client={team} {access} />
			{:else}
				<AdminList client={team} {access} platform onopen={(admin) => onopen(admin.id)} />
				{#if elsewhere.length > 0}
					<Card title={t('pa.elsewhere.title')} description={t('pa.elsewhere.desc')} flush>
						<DataTable
							caption={t('pa.elsewhere.title')}
							{columns}
							rows={elsewhere}
							rowKey={(row) => row.id}
						>
							{#snippet cell(row, column)}
								{#if column.key === 'email'}
									{row.email}
								{:else}
									<Link href={tenantHref(row.tenant_id)}>{row.tenant_id}</Link>
								{/if}
							{/snippet}
						</DataTable>
					</Card>
				{/if}
			{/if}
		{/snippet}
	</Tabs>
</Page>

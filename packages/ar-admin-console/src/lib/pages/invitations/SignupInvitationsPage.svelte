<script lang="ts">
	import { untrack } from 'svelte';
	import { authzAccess, isCapabilityDisabled, type AdminAccess } from '#lib/access/access.js';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import { ApiError, isUnexposedRouteError } from '#lib/api/api-error.js';
	import type { EndUserGroupsClient } from '#lib/api/end-user-groups.js';
	import type { EndUserRole, EndUserRolesClient } from '#lib/api/end-user-roles.js';
	import type { TenantInvitation, TenantInvitationsClient } from '#lib/api/tenant-invitations.js';
	import { t, type MessageKey } from '#lib/i18n/i18n.svelte.js';
	import { roleLabel } from '#lib/pages/authz/role-model.js';
	import Card from '#lib/ui/patterns/Card.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import FilterBar from '#lib/ui/patterns/FilterBar.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import Pagination from '#lib/ui/patterns/Pagination.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import Select from '#lib/ui/primitives/Select.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import CreateInvitationDialog from './CreateInvitationDialog.svelte';
	import InvitationCancelDialog from './InvitationCancelDialog.svelte';
	import InvitationTable from './InvitationTable.svelte';
	import {
		INVITATION_FILTERS,
		matchesFilter,
		signupInvitationAccess,
		type InvitationFilter
	} from './invitation-model';

	/**
	 * Users → Invitations: the links that let people sign up to the open tenant as end users,
	 * each for one address or for whoever has it, possibly giving a role or a group. Make one,
	 * or cancel an open one. Reading needs `admin:users:read`; making and cancelling need
	 * `admin:users:write` and `admin:roles:write`.
	 */
	interface Props {
		client: TenantInvitationsClient;
		roles: Pick<EndUserRolesClient, 'list'>;
		groups: Pick<EndUserGroupsClient, 'list' | 'get'>;
		tenantId: string;
		/** Who is looking; the signed-in admin unless given (Storybook). */
		access?: AdminAccess;
	}

	let { client, roles, groups, tenantId, access }: Props = $props();
	const who = $derived(access ?? adminAccess.current);
	const can = $derived(signupInvitationAccess(who));

	let invitations = $state<TenantInvitation[]>([]);
	/** The API has more than it lists. */
	let cut = $state(false);
	let filter = $state<InvitationFilter>('open');
	let phase = $state<'loading' | 'ready' | 'forbidden' | 'unavailable' | 'failed'>('loading');
	let page = $state(1);
	let pageSize = $state(50);
	let pending = $state<TenantInvitation | null>(null);
	let creating = $state(false);
	/** A new dialog for each invitation. */
	let session = $state(0);
	let request = 0;

	let roleList = $state<EndUserRole[] | null>(null);
	let groupNames = $state<Record<string, string>>({});

	async function load() {
		const mine = ++request;
		phase = 'loading';
		try {
			const list = await client.list(tenantId, filter !== 'open');
			if (mine !== request) return;
			invitations = list.invitations;
			cut = list.total > list.invitations.length;
			phase = 'ready';
			nameGroups();
		} catch (error) {
			if (mine !== request) return;
			phase =
				error instanceof ApiError && error.status === 403
					? 'forbidden'
					: isUnexposedRouteError(error)
						? 'unavailable'
						: 'failed';
		}
	}

	/** Names are a help, not a need: where they cannot be read the id stays. */
	function nameGroups() {
		if (!can.groups) return;
		const wanted = new Set(
			invitations.flatMap((item) =>
				item.groupId && !groupNames[item.groupId] ? [item.groupId] : []
			)
		);
		for (const id of wanted) {
			groups.get(id).then(
				(group) => (groupNames = { ...groupNames, [id]: group.display_name }),
				() => undefined
			);
		}
	}

	$effect(() => {
		if (!can.read) return;
		untrack(() => {
			void load();
			if (can.roles) {
				roles.list().then(
					(list) => (roleList = list),
					() => (roleList = [])
				);
			}
		});
	});

	const roleName = (item: TenantInvitation) => {
		if (!item.roleId) return null;
		const role = roleList?.find((entry) => entry.id === item.roleId);
		return role ? roleLabel(role) : item.roleId;
	};
	const groupName = (item: TenantInvitation) =>
		item.groupId ? (groupNames[item.groupId] ?? item.groupId) : null;

	const FILTER_LABEL: Record<InvitationFilter, MessageKey> = {
		open: 'pi.state.open',
		used: 'pi.state.used',
		expired: 'pi.state.expired',
		all: 'inv.filter.all'
	};
	const found = $derived(invitations.filter((item) => matchesFilter(item, filter)));
	const current = $derived(Math.min(page, Math.max(1, Math.ceil(found.length / pageSize))));
	const shown = $derived(found.slice((current - 1) * pageSize, current * pageSize));

	function choose(value: InvitationFilter) {
		filter = value;
		page = 1;
		void load();
	}

	function startCreate() {
		session += 1;
		creating = true;
	}
</script>

<Page>
	<PageHeader title={t('nav.users.invitations')}>
		{#snippet actions()}
			{#if can.manage}
				<Button variant="primary" icon="plus" onclick={startCreate}>{t('inv.create')}</Button>
			{/if}
		{/snippet}
	</PageHeader>

	{#if !can.read || phase === 'forbidden'}
		<EmptyState icon="lock" title={t('access.none.title')} />
	{:else if phase === 'unavailable'}
		<EmptyState icon="mail" title={t('pi.unavailable')} />
	{:else}
		<FilterBar
			results={phase === 'ready' ? found.length : undefined}
			active={filter !== 'open'}
			onclear={() => choose('open')}
		>
			<Select
				label={t('pi.col.state')}
				hideLabel
				size="sm"
				options={INVITATION_FILTERS.map((value) => ({ value, label: t(FILTER_LABEL[value]) }))}
				value={filter}
				onchange={(value) => choose(value as InvitationFilter)}
			/>
		</FilterBar>

		<Card
			title={t('pi.title')}
			description={phase === 'ready' && cut ? `${t('inv.desc')} ${t('inv.cut')}` : t('inv.desc')}
			flush
			footer={phase === 'ready' && found.length > pageSize ? pager : undefined}
		>
			{#if phase === 'loading'}
				<LoadingState label={t('common.loading')} />
			{:else if phase === 'failed'}
				<EmptyState icon="warningCircle" title={t('pi.loadFailed')}>
					{#snippet action()}
						<Button size="sm" onclick={load}>{t('common.retry')}</Button>
					{/snippet}
				</EmptyState>
			{:else}
				<InvitationTable
					rows={shown}
					caption={t('pi.title')}
					canCancel={can.manage}
					{roleName}
					{groupName}
					emptyTitle={t(filter === 'all' ? 'pi.empty' : 'inv.noMatch')}
					oncancel={(invitation) => (pending = invitation)}
				/>
			{/if}
		</Card>
	{/if}
</Page>

{#snippet pager()}
	<Pagination
		page={current}
		{pageSize}
		total={found.length}
		pageSizes={[50, 100]}
		onchange={(nextPage, nextSize) => {
			page = nextSize === pageSize ? nextPage : 1;
			pageSize = nextSize;
		}}
	/>
{/snippet}

<InvitationCancelDialog
	{client}
	invitation={pending}
	body={t('inv.cancel.body')}
	oncancelled={load}
	onclose={() => (pending = null)}
/>

{#if creating}
	{#key session}
		<CreateInvitationDialog
			{client}
			{tenantId}
			roles={can.roles ? roleList : undefined}
			ceiling={authzAccess(who).grantCeiling}
			groups={can.groups ? groups : undefined}
			mailOff={isCapabilityDisabled(who, 'admin_sent_email')}
			oncreated={() => void load()}
			onclose={() => (creating = false)}
		/>
	{/key}
{/if}

<script lang="ts">
	import { untrack } from 'svelte';
	import type { TenantsAccess } from '#lib/access/access.js';
	import { ApiError, isUnexposedRouteError } from '#lib/api/api-error.js';
	import type { TenantInvitation, TenantInvitationsClient } from '#lib/api/tenant-invitations.js';
	import type { Tenant, TenantsClient } from '#lib/api/tenants.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import InvitationCancelDialog from '#lib/pages/invitations/InvitationCancelDialog.svelte';
	import InvitationTable from '#lib/pages/invitations/InvitationTable.svelte';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import FilterBar from '#lib/ui/patterns/FilterBar.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import Pagination from '#lib/ui/patterns/Pagination.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import Checkbox from '#lib/ui/primitives/Checkbox.svelte';
	import Select from '#lib/ui/primitives/Select.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import { ALL_TENANTS_LIMIT, hasInvitations } from './tenant-invitation-model';

	/**
	 * Platform → Tenants → Tenant invitations: the links that let people sign up to a tenant,
	 * across the tenants. The API lists one tenant at a time, so each is asked; a tenant that does
	 * not answer is named and the others are shown. With very many tenants, one is chosen.
	 */
	interface Props {
		client: TenantInvitationsClient;
		tenants: Pick<TenantsClient, 'list'>;
		/** The roles (id and name) an invitation of the tenant can carry. */
		rolesOf: (
			tenantId: string
		) => Promise<readonly { id: string; name: string; display_name: string | null }[]>;
		access: TenantsAccess;
		tenantHref: (tenantId: string) => string;
	}

	let { client, tenants, rolesOf, access, tenantHref }: Props = $props();

	/** The tenants whose invitations can be read; null until known. */
	let directory = $state<Tenant[] | null>(null);
	/** '' is every tenant. */
	let chosen = $state('');
	let includeExpired = $state(false);
	let invitations = $state<TenantInvitation[]>([]);
	/** Some tenant has more than the API lists. */
	let cut = $state(false);
	let unread = $state<string[]>([]);
	let phase = $state<'loading' | 'ready' | 'forbidden' | 'unavailable' | 'failed'>('loading');
	let page = $state(1);
	let pageSize = $state(50);
	let pending = $state<TenantInvitation | null>(null);
	let request = 0;

	/** Role names per tenant, read once for a tenant that has an invitation with a role. */
	let roleNames = $state<Record<string, Record<string, string>>>({});

	const phaseOf = (error: unknown) =>
		error instanceof ApiError && error.status === 403
			? 'forbidden'
			: isUnexposedRouteError(error)
				? 'unavailable'
				: 'failed';
	const nameOf = (tenantId: string) =>
		directory?.find((tenant) => tenant.id === tenantId)?.name ?? tenantId;
	const canListAll = $derived((directory?.length ?? 0) <= ALL_TENANTS_LIMIT);

	async function load() {
		const mine = ++request;
		phase = 'loading';
		try {
			if (!directory) {
				const list = (await tenants.list()).tenants.filter(hasInvitations);
				if (mine !== request) return;
				directory = list;
				if (list.length > ALL_TENANTS_LIMIT && !chosen) chosen = list[0].id;
			}
			const ids = chosen ? [chosen] : directory.map((tenant) => tenant.id);
			const results = await Promise.allSettled(ids.map((id) => client.list(id, includeExpired)));
			if (mine !== request) return;
			const failures = results.flatMap((result) =>
				result.status === 'rejected' ? [result.reason as unknown] : []
			);
			if (failures.length > 0 && failures.length === ids.length) throw failures[0];
			const lists = results.flatMap((result) =>
				result.status === 'fulfilled' ? [result.value] : []
			);
			unread = ids.filter((_, index) => results[index].status === 'rejected');
			cut = lists.some((list) => list.total > list.invitations.length);
			invitations = lists
				.flatMap((list) => list.invitations)
				.sort((a, b) => b.createdAt - a.createdAt);
			page = Math.min(page, Math.max(1, Math.ceil(invitations.length / pageSize)));
			phase = 'ready';
			nameRoles();
		} catch (error) {
			if (mine === request) phase = phaseOf(error);
		}
	}

	/** Names are a help, not a need: where they cannot be read the role's id stays. */
	function nameRoles() {
		const wanted = new Set(
			invitations.filter((item) => item.roleId && !roleNames[item.tenantId]).map((i) => i.tenantId)
		);
		for (const tenantId of wanted) {
			rolesOf(tenantId).then(
				(roles) => {
					const names = roles.map((role) => [role.id, role.display_name ?? role.name]);
					roleNames = { ...roleNames, [tenantId]: Object.fromEntries(names) };
				},
				() => undefined
			);
		}
	}

	$effect(() => {
		if (access.read) untrack(() => void load());
	});

	function choose(apply: () => void) {
		apply();
		page = 1;
		void load();
	}

	const tenantOptions = $derived([
		...(canListAll ? [{ value: '', label: t('pi.tenant.all') }] : []),
		...(directory ?? []).map((tenant) => ({
			value: tenant.id,
			label: tenant.name === tenant.id ? tenant.id : `${tenant.name} (${tenant.id})`
		}))
	]);
	const shown = $derived(invitations.slice((page - 1) * pageSize, page * pageSize));
</script>

<Page>
	<PageHeader title={t('nav.pt.invitations')} />

	{#if !access.read || phase === 'forbidden'}
		<EmptyState icon="lock" title={t('access.none.title')} />
	{:else if phase === 'unavailable'}
		<EmptyState icon="mail" title={t('pi.unavailable')} />
	{:else}
		<FilterBar
			results={phase === 'ready' ? invitations.length : undefined}
			active={canListAll && chosen !== ''}
			onclear={() => choose(() => (chosen = ''))}
		>
			<Select
				label={t('pi.col.tenant')}
				hideLabel
				size="sm"
				options={tenantOptions}
				value={chosen}
				onchange={(value) => choose(() => (chosen = value))}
			/>
			<Checkbox
				size="sm"
				checked={includeExpired}
				onchange={(event) => {
					const { checked } = event.currentTarget;
					choose(() => (includeExpired = checked));
				}}
			>
				{t('pi.showExpired')}
			</Checkbox>
		</FilterBar>

		{#if phase === 'ready' && unread.length > 0}
			<Callout tone="warning">
				{t('pi.unread', { tenants: unread.map(nameOf).join(', ') })}
			</Callout>
		{/if}

		<Card
			title={t('pi.title')}
			description={phase === 'ready' && cut ? `${t('pi.desc')} ${t('pi.cut')}` : t('pi.desc')}
			flush
			footer={phase === 'ready' && invitations.length > pageSize ? pager : undefined}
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
					canCancel={access.manage}
					roleName={(row) =>
						row.roleId ? (roleNames[row.tenantId]?.[row.roleId] ?? row.roleId) : null}
					groupName={(row) => row.groupId}
					tenant={{ name: nameOf, href: tenantHref }}
					emptyTitle={t('pi.empty')}
					oncancel={(row) => (pending = row)}
				/>
			{/if}
		</Card>
	{/if}
</Page>

{#snippet pager()}
	<Pagination
		{page}
		{pageSize}
		total={invitations.length}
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
	body={t('pi.cancel.body', { tenant: pending ? nameOf(pending.tenantId) : '' })}
	oncancelled={load}
	onclose={() => (pending = null)}
/>

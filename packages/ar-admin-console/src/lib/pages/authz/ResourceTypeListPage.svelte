<script lang="ts">
	import { untrack } from 'svelte';
	import type { AuthzAccess } from '#lib/access/access.js';
	import type { AdminUsersClient } from '#lib/api/admin-users.js';
	import type { CheckResourcesClient, ResourceType } from '#lib/api/check-resources.js';
	import type { EndUserGroupsClient } from '#lib/api/end-user-groups.js';
	import type { EndUserRebacClient } from '#lib/api/end-user-rebac.js';
	import type { EndUserRolesClient } from '#lib/api/end-user-roles.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import DataTable from '#lib/ui/patterns/DataTable.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import Tabs from '#lib/ui/patterns/Tabs.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import DateTime from '#lib/ui/time/DateTime.svelte';
	import { ResourceCursorList } from './resource-list.svelte';
	import { isResourceName, type ResourcesTab } from './resource-model';
	import ResourcePermissionsCard from './ResourcePermissionsCard.svelte';
	import ResourceRegisteredCard from './ResourceRegisteredCard.svelte';
	import ResourceTypeCreateDialog from './ResourceTypeCreateDialog.svelte';

	/**
	 * Access → Protected resources: what applications ask the Check API about. Three areas: the
	 * resource types (which relation allows each action), the resources the applications' servers
	 * registered, and the permissions given on single resources. A type opens its page, which
	 * holds all three for that type. Trying a decision is the Access check page's job.
	 */
	interface Props {
		client: CheckResourcesClient;
		users: Pick<AdminUsersClient, 'list'>;
		groups: Pick<EndUserGroupsClient, 'list' | 'get'>;
		roles: Pick<EndUserRolesClient, 'list'>;
		/** The object types the relationships already use, offered for a new resource type. */
		rebac: Pick<EndUserRebacClient, 'objectTypes'>;
		access: AuthzAccess;
		accessCheckHref: string;
		onopen: (resourceType: string) => void;
		tab?: ResourcesTab;
		ontabchange?: (tab: ResourcesTab) => void;
		pageSize?: number;
	}

	let {
		client,
		users,
		groups,
		roles,
		rebac,
		access,
		accessCheckHref,
		onopen,
		tab = 'types',
		ontabchange,
		pageSize = 50
	}: Props = $props();

	let current = $state<string>(untrack(() => tab));
	let creating = $state(false);
	let objectTypes = $state<string[]>([]);

	const types = new ResourceCursorList<ResourceType>((cursor) =>
		client.listTypes({ cursor, limit: pageSize })
	);

	$effect(() => {
		if (!access.rolesRead) return;
		untrack(() => {
			void types.load();
			rebac
				.objectTypes()
				.then((found) => (objectTypes = found.map((entry) => entry.name).filter(isResourceName)))
				// Without the list the type is typed in.
				.catch(() => undefined);
		});
	});

	const typeNames = $derived(types.items.map((entry) => entry.resource_type));
	const suggested = $derived(objectTypes.filter((name) => !typeNames.includes(name)));

	const SHOWN_ACTIONS = 6;
	const columns = $derived([
		{ key: 'type', label: t('res.col.type'), width: '26%' },
		{ key: 'actions', label: t('res.type.col.actions') },
		{ key: 'updated', label: t('res.col.updated'), width: '20%' }
	]);
	const tabs = $derived([
		{ id: 'types', label: t('res.tab.types') },
		{ id: 'resources', label: t('res.tab.resources') },
		{ id: 'permissions', label: t('res.tab.permissions') }
	]);
</script>

<Page>
	<PageHeader title={t('nav.access.protectedResources')}>
		{#snippet actions()}
			{#if access.check}
				<Button href={accessCheckHref}>{t('nav.access.accessCheck')}</Button>
			{/if}
		{/snippet}
	</PageHeader>

	{#if !access.rolesRead}
		<EmptyState icon="lock" title={t('res.noAccess')} />
	{:else}
		<Tabs
			label={t('nav.access.protectedResources')}
			items={tabs}
			bind:value={current}
			onchange={(id) => ontabchange?.(id as ResourcesTab)}
		>
			{#snippet panel(id)}
				<div class="panel">
					{#if id === 'types'}
						<Card title={t('res.tab.types')} info={t('res.type.info')} flush>
							{#snippet actions()}
								{#if access.rebacWrite}
									<Button size="sm" variant="primary" icon="plus" onclick={() => (creating = true)}>
										{t('res.type.create')}
									</Button>
								{/if}
							{/snippet}
							{#if types.phase === 'loading'}
								<LoadingState label={t('common.loading')} />
							{:else if types.phase === 'forbidden'}
								<EmptyState icon="lock" title={t('res.noAccess')} />
							{:else if types.phase === 'failed'}
								<EmptyState icon="warningCircle" title={t('res.type.loadFailed')}>
									{#snippet action()}
										<Button size="sm" onclick={types.load}>{t('common.retry')}</Button>
									{/snippet}
								</EmptyState>
							{:else}
								<DataTable
									caption={t('res.tab.types')}
									{columns}
									rows={types.items}
									rowKey={(row) => row.resource_type}
									onrowopen={(row) => onopen(row.resource_type)}
									rowOpenLabel={(row) => t('res.type.open', { name: row.resource_type })}
								>
									{#snippet cell(row, column)}
										{#if column.key === 'type'}
											<code>{row.resource_type}</code>
										{:else if column.key === 'actions'}
											{@const actions = Object.keys(row.relations)}
											<span class="actions">
												{#each actions.slice(0, SHOWN_ACTIONS) as action (action)}
													<Badge>{action}</Badge>
												{:else}
													<span class="muted">{t('res.type.noActions')}</span>
												{/each}
												{#if actions.length > SHOWN_ACTIONS}
													<span class="muted">
														{t('res.type.moreActions', { n: actions.length - SHOWN_ACTIONS })}
													</span>
												{/if}
											</span>
										{:else if row.updated_at !== null}
											<DateTime value={row.updated_at} />
										{/if}
									{/snippet}
									{#snippet empty()}
										<EmptyState
											icon="stack"
											title={t('res.type.empty')}
											description={t('res.type.emptyBody')}
										/>
									{/snippet}
								</DataTable>
								{#if types.moreFailed}
									<Callout tone="danger" live>{t('res.moreFailed')}</Callout>
								{/if}
								{#if types.next}
									<div class="more">
										<Button size="sm" loading={types.loadingMore} onclick={types.more}
											>{t('res.more')}</Button
										>
									</div>
								{/if}
							{/if}
						</Card>
					{:else if id === 'resources'}
						<ResourceRegisteredCard {client} {groups} {roles} {access} />
					{:else}
						<ResourcePermissionsCard {client} {users} {groups} {roles} {access} types={typeNames} />
					{/if}
				</div>
			{/snippet}
		</Tabs>
	{/if}
</Page>

<ResourceTypeCreateDialog
	{client}
	open={creating}
	types={suggested}
	oncancel={() => (creating = false)}
	oncreated={(resourceType) => {
		creating = false;
		onopen(resourceType);
	}}
/>

<style>
	.panel {
		display: grid;
		gap: var(--space-related);
		padding-top: var(--space-related);
	}

	.actions {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 4px;
	}

	.more {
		padding: var(--box-head-pad-y) var(--box-pad);
	}

	.muted {
		color: var(--text-muted);
	}
</style>

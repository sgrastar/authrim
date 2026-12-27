<script lang="ts">
	import { untrack } from 'svelte';
	import type {
		AdminRelationshipsClient,
		AdminRelationshipType
	} from '#lib/api/admin-relationships.js';
	import { ApiError } from '#lib/api/api-error.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import Tabs from '#lib/ui/patterns/Tabs.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import {
		type AdminRelationshipsAccess,
		type RelationshipPageTab
	} from './admin-relationships-model';
	import { adminName, adminSearch, type AdminLookup } from './admin-search';
	import RelationshipsTab from './RelationshipsTab.svelte';
	import TypesTab from './TypesTab.svelte';

	/**
	 * Platform → Administrators → Admin relationships: which administrator is related to which
	 * other administrator or thing they manage, and the types such a relationship can have.
	 * Separate from the end users' relationships.
	 */
	interface Props {
		client: AdminRelationshipsClient;
		/** For names and the administrator picker; unused without `access.admins`. */
		admins: AdminLookup;
		access: AdminRelationshipsAccess;
		/** The area shown first (the page remembers it in its address). */
		tab?: RelationshipPageTab;
		ontabchange?: (tab: RelationshipPageTab) => void;
	}

	let { client, admins, access, tab = 'relationships', ontabchange }: Props = $props();

	let current = $state<string>(untrack(() => tab));
	let types = $state<AdminRelationshipType[]>([]);
	let phase = $state<'loading' | 'ready' | 'forbidden' | 'failed'>('loading');
	let names = $state<ReadonlyMap<string, string>>(new Map());

	async function loadTypes() {
		try {
			types = await client.listTypes();
			phase = 'ready';
		} catch (failure) {
			phase = failure instanceof ApiError && failure.status === 403 ? 'forbidden' : 'failed';
		}
	}

	$effect(() => {
		untrack(() => {
			if (!access.read) return;
			void loadTypes();
			if (!access.admins) return;
			// Only the first 100: an administrator beyond them is shown by ID, as without the right.
			admins
				.listAdmins({ page: 1, limit: 100 })
				.then((found) => (names = new Map(found.admins.map((a) => [a.id, adminName(a)]))))
				.catch(() => {});
		});
	});

	const searchAdmins = $derived(
		adminSearch(admins, {
			typedAsId: t('arl.picker.typedId'),
			searchRefused: t('arl.picker.searchRefused'),
			canSearch: access.admins
		})
	);
	const tabs = $derived([
		{ id: 'relationships', label: t('arl.tab.relationships') },
		{ id: 'definitions', label: t('arl.tab.types') }
	]);
</script>

<Page>
	<PageHeader title={t('nav.pa.relationships')} />

	{#if !access.read}
		<EmptyState icon="lock" title={t('arl.noAccess')} />
	{:else}
		<Callout icon="info">{t('arl.notEnforced')}</Callout>
		{#if !access.write}
			<Callout icon="lock">{t('arl.readOnly')}</Callout>
		{/if}
		<Tabs
			label={t('nav.pa.relationships')}
			items={tabs}
			bind:value={current}
			onchange={(id) => ontabchange?.(id as RelationshipPageTab)}
		>
			{#snippet panel(id)}
				<div class="panel">
					{#if id === 'relationships'}
						<RelationshipsTab {client} {access} {types} {names} {searchAdmins} />
					{:else}
						<TypesTab {client} {access} {types} {phase} onreload={loadTypes} />
					{/if}
				</div>
			{/snippet}
		</Tabs>
	{/if}
</Page>

<style>
	.panel {
		display: grid;
		gap: var(--space-related);
		padding-top: var(--space-related);
	}
</style>

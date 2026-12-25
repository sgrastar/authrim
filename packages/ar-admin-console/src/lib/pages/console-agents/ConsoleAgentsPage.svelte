<script lang="ts">
	import { tick, untrack } from 'svelte';
	import type { ConsoleAgentsClient } from '#lib/api/console-agents.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import Tabs from '#lib/ui/patterns/Tabs.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import LeaveConfirm from '#lib/ui/save/LeaveConfirm.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import type { AdminLookup } from './admin-names';
	import AgentSettingsTab from './AgentSettingsTab.svelte';
	import type { ConsoleAgentsAccess, ConsoleAgentsTab } from './console-agents-model';
	import GrantsTab from './GrantsTab.svelte';

	/**
	 * Platform → Administrators → Console agents: the AI agents that use the Admin API on an
	 * administrator's behalf, and the settings that apply to all of them. Each tab is there only
	 * for an administrator who may read it.
	 */
	interface Props {
		client: ConsoleAgentsClient;
		/** For the names of administrators; unused without `access.admins`. */
		admins: AdminLookup;
		access: ConsoleAgentsAccess;
		/** The tab shown first (the route remembers it in the address). */
		tab?: ConsoleAgentsTab;
		ontabchange?: (tab: ConsoleAgentsTab) => void;
		onopen: (grantId: string) => void;
		elevationsHref: string;
	}

	let {
		client,
		admins,
		access,
		tab = 'grants',
		ontabchange,
		onopen,
		elevationsHref
	}: Props = $props();

	const tabs = $derived([
		...(access.read ? [{ id: 'grants', label: t('cag.tab.grants') }] : []),
		...(access.settingsRead ? [{ id: 'settings', label: t('cag.tab.settings') }] : [])
	]);
	let current = $state<string>(untrack(() => tab));
	$effect(() => {
		if (tabs.length > 0 && !tabs.some((item) => item.id === current)) current = tabs[0].id;
	});

	// Unsaved settings ask before the other tab replaces them.
	let dirty = $state(false);
	let saving = $state(false);
	let leavingTo = $state<string | null>(null);

	function beforeChange(next: string): boolean {
		if (saving) return false;
		if (!dirty) return true;
		leavingTo = next;
		return false;
	}

	async function leave() {
		if (leavingTo === null) return;
		const next = leavingTo as ConsoleAgentsTab;
		leavingTo = null;
		dirty = false;
		current = next;
		// The form (and its own leave check) is gone before the address changes.
		await tick();
		ontabchange?.(next);
	}
</script>

<Page>
	<PageHeader title={t('nav.pa.agents')}>
		{#snippet actions()}
			{#if access.elevations}
				<Button href={elevationsHref}>{t('nav.pv.elevations')}</Button>
			{/if}
		{/snippet}
	</PageHeader>

	{#if tabs.length === 0}
		<EmptyState icon="lock" title={t('access.none.title')} />
	{:else}
		<Tabs
			label={t('nav.pa.agents')}
			items={tabs}
			bind:value={current}
			disabled={saving}
			onbeforechange={beforeChange}
			onchange={(id) => ontabchange?.(id as ConsoleAgentsTab)}
		>
			{#snippet panel(id)}
				<div class="panel">
					{#if id === 'settings'}
						<AgentSettingsTab
							{client}
							writable={access.settingsWrite}
							onstate={(state) => {
								dirty = state.dirty;
								saving = state.saving;
							}}
						/>
					{:else}
						<GrantsTab {client} {admins} {access} {onopen} />
					{/if}
				</div>
			{/snippet}
		</Tabs>
	{/if}
</Page>

<LeaveConfirm
	open={leavingTo !== null}
	onleave={() => void leave()}
	onstay={() => (leavingTo = null)}
/>

<style>
	.panel {
		display: grid;
		gap: var(--space-related);
		padding-top: var(--space-related);
	}
</style>

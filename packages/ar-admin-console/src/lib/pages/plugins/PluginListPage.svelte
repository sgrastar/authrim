<script lang="ts">
	import { untrack } from 'svelte';
	import { settingsLevel, type AdminAccess } from '#lib/access/access.js';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import { ApiError } from '#lib/api/api-error.js';
	import type { PluginsClient, PluginSummary } from '#lib/api/plugins.js';
	import type { SettingsClient } from '#lib/api/settings.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { PLUGINS } from '#lib/settings/placement.js';
	import SettingsPage from '#lib/settings/SettingsPage.svelte';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import CellText from '#lib/ui/patterns/CellText.svelte';
	import DataTable from '#lib/ui/patterns/DataTable.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import InlineGroup from '#lib/ui/patterns/InlineGroup.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import {
		capabilityLabel,
		descriptionOf,
		pluginAccess,
		STATE_BADGE,
		stateOf
	} from './plugin-model';

	/**
	 * Integrations → Plugins: what the open tenant can use, built in or added by the platform's
	 * operator, and whether it is on. A plugin opens its page, where it is configured and turned on
	 * or off. Below the list, the tenant's switch for the code of external plugins (`PLUGINS`).
	 */
	interface Props {
		client: PluginsClient;
		settings: SettingsClient;
		tenantId: string;
		onopen: (id: string) => void;
		/** Who is looking; the signed-in admin unless given (Storybook). */
		access?: AdminAccess;
	}

	let { client, settings, tenantId, onopen, access }: Props = $props();
	const who = $derived(access ?? adminAccess.current);
	const may = $derived(pluginAccess(who));

	let plugins = $state<PluginSummary[]>([]);
	let phase = $state<'loading' | 'ready' | 'forbidden' | 'failed'>('loading');

	async function load(quiet = false) {
		if (!quiet) phase = 'loading';
		try {
			plugins = await client.list();
			phase = 'ready';
		} catch (failure) {
			phase = failure instanceof ApiError && failure.status === 403 ? 'forbidden' : 'failed';
		}
	}

	$effect(() => {
		if (may.read) untrack(() => void load());
	});

	// Whether external plugins may run is part of each row: read the list again after a save.
	let saving = false;
	function settingsState(state: { saving: boolean }) {
		if (saving && !state.saving) void load(true);
		saving = state.saving;
	}

	const columns = $derived([
		{ key: 'plugin', label: t('pl.col.plugin') },
		{ key: 'kind', label: t('pl.col.kind'), width: '14%' },
		{ key: 'provides', label: t('pl.col.provides'), width: '24%' },
		{ key: 'state', label: t('pl.col.state'), width: '18%' }
	]);
</script>

<Page>
	<PageHeader title={t('nav.int.plugins')} />
	{#if !may.read || phase === 'forbidden'}
		<EmptyState icon="lock" title={t('access.none.title')} description={t('access.none.body')} />
	{:else}
		<Card title={t('pl.list.title')} info={t('pl.list.info')} flush>
			{#if phase === 'loading'}
				<LoadingState label={t('common.loading')} />
			{:else if phase === 'failed'}
				<EmptyState icon="warningCircle" title={t('pl.list.failed')}>
					{#snippet action()}
						<Button size="sm" onclick={() => load()}>{t('common.retry')}</Button>
					{/snippet}
				</EmptyState>
			{:else}
				<DataTable
					caption={t('pl.list.title')}
					{columns}
					rows={plugins}
					rowKey={(row) => row.id}
					onrowopen={(row) => onopen(row.id)}
					rowOpenLabel={(row) => t('pl.open', { name: row.name })}
				>
					{#snippet cell(row, column)}
						{#if column.key === 'plugin'}
							<CellText title={row.name} description={descriptionOf(row, t)} />
						{:else if column.key === 'kind'}
							{t(row.kind === 'builtin' ? 'pl.kind.builtin' : 'pl.kind.external')}
						{:else if column.key === 'provides'}
							{[...new Set(row.capabilities.map((name) => capabilityLabel(name, t)))].join(' / ')}
						{:else}
							{@const badge = STATE_BADGE[stateOf(row)]}
							<InlineGroup>
								<Badge tone={badge.tone}>{t(badge.label)}</Badge>
								{#if row.health && row.health.status !== 'healthy'}
									<Badge tone={row.health.status === 'unhealthy' ? 'danger' : 'warning'}
										>{t(`pl.health.${row.health.status}`)}</Badge
									>
								{/if}
							</InlineGroup>
						{/if}
					{/snippet}
					{#snippet empty()}
						<EmptyState icon="plug" title={t('pl.list.empty')} />
					{/snippet}
				</DataTable>
			{/if}
		</Card>

		{#if may.externalOff}
			<Callout icon="lock" title={t('pl.external.title')}>{t('pl.external.off')}</Callout>
		{:else if settingsLevel(who, 'plugin', 'tenant') !== 'none'}
			<SettingsPage
				page={PLUGINS}
				client={settings}
				target={{ level: 'tenant', tenantId }}
				{access}
				framed={false}
				onstate={settingsState}
			/>
		{/if}
	{/if}
</Page>

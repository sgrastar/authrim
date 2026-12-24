<script lang="ts">
	import { onMount } from 'svelte';
	import {
		CACHE_ITEMS,
		CACHE_MODES,
		type CacheItem,
		type CacheMode,
		type CacheModeClient,
		type CacheModeState
	} from '#lib/api/cache-mode.js';
	import { i18n, t } from '#lib/i18n/i18n.svelte.js';
	import { formatDuration } from '#lib/settings/setting-format.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import CellText from '#lib/ui/patterns/CellText.svelte';
	import ConfirmDialog from '#lib/ui/patterns/ConfirmDialog.svelte';
	import DataTable from '#lib/ui/patterns/DataTable.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import LoadFailed from './LoadFailed.svelte';
	import { loadFailure, type LoadFailure } from './load-state';

	/**
	 * The platform's cache mode: which one applies, how long each mode keeps what, and a change of
	 * mode, confirmed first. It takes effect on the whole deployment at once, so it is not part of
	 * a page's Save.
	 */
	interface Props {
		client: CacheModeClient;
	}

	let { client }: Props = $props();

	let data = $state<CacheModeState>();
	let failure = $state<LoadFailure>();
	let asking = $state<CacheMode | null>(null);
	let changing = $state(false);

	async function load(): Promise<void> {
		failure = undefined;
		try {
			data = await client.get();
		} catch (error) {
			failure = loadFailure(error);
		}
	}
	onMount(load);

	async function change(): Promise<void> {
		const mode = asking;
		if (!mode) return;
		changing = true;
		try {
			await client.set(mode);
			toast.success(t(`rt.cache.changed.${mode}`));
			await load();
		} catch (error) {
			toast.error(error instanceof Error && error.message ? error.message : t('common.saveFailed'));
		} finally {
			changing = false;
			asking = null;
		}
	}

	const other = $derived<CacheMode>(data?.effective === 'maintenance' ? 'fixed' : 'maintenance');

	const columns = $derived([
		{ key: 'item', label: t('rt.cache.col.item'), width: '50%' },
		...CACHE_MODES.map((mode) => ({ key: mode, label: t(`rt.cache.mode.${mode}`), width: '25%' }))
	]);

	function duration(mode: string, item: CacheItem): string {
		const seconds = data?.ttl[mode as CacheMode][item];
		return typeof seconds === 'number'
			? formatDuration(seconds * 1000, i18n.locale)
			: t('rt.unset');
	}
</script>

{#if failure}
	<LoadFailed title={t('rt.cache.title')} {failure} onretry={load} />
{:else}
	<Card title={t('rt.cache.title')} description={t('rt.cache.desc')}>
		{#snippet actions()}
			{#if data}
				<Button size="sm" loading={changing} onclick={() => (asking = other)}>
					{t(`rt.cache.switch.${other}`)}
				</Button>
			{/if}
		{/snippet}
		{#if !data}
			<LoadingState label={t('common.loading')} />
		{:else}
			<div class="cache">
				{#if data.effective === 'maintenance'}
					<Callout tone="warning" title={t('rt.cache.maintenance.title')}>
						{t('rt.cache.maintenance.body')}
					</Callout>
				{/if}
				<p class="cache__current">
					<span>{t('rt.cache.current')}</span>
					<Badge tone={data.effective === 'maintenance' ? 'warning' : 'success'} dot>
						{t(`rt.cache.mode.${data.effective}`)}
					</Badge>
					{#if !data.saved}<span class="cache__muted">{t('rt.cache.unsaved')}</span>{/if}
				</p>
				<p class="cache__muted">{t(`rt.cache.mode.${data.effective}.desc`)}</p>
				<DataTable
					caption={t('rt.cache.ttl')}
					{columns}
					rows={[...CACHE_ITEMS]}
					rowKey={(item) => item}
					minWidth="460px"
					scrollFocusable
				>
					{#snippet cell(item: CacheItem, column)}
						{#if column.key === 'item'}
							<CellText
								title={t(`rt.cache.item.${item}`)}
								description={t(`rt.cache.item.${item}.desc`)}
							/>
						{:else}
							{duration(column.key, item)}
						{/if}
					{/snippet}
				</DataTable>
				<p class="cache__muted">{t('rt.cache.note')}</p>
			</div>
		{/if}
	</Card>
{/if}

<ConfirmDialog
	open={asking !== null}
	title={t(`rt.cache.confirm.${asking ?? 'fixed'}.title`)}
	body={t(`rt.cache.confirm.${asking ?? 'fixed'}.body`)}
	confirmLabel={t(`rt.cache.switch.${asking ?? 'fixed'}`)}
	busy={changing}
	onconfirm={change}
	oncancel={() => (asking = null)}
/>

<style>
	.cache {
		display: grid;
		gap: var(--space-related);
	}

	.cache p {
		margin: 0;
	}

	.cache__current {
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-related);
		align-items: center;
	}

	.cache__muted {
		color: var(--text-secondary);
		font-size: var(--fs-caption);
	}
</style>

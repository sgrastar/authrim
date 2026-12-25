<script lang="ts">
	import {
		SHARD_KINDS,
		type PlatformScaleClient,
		type RefreshSharding
	} from '#lib/api/platform-scale.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import RefreshSummary from './RefreshSummary.svelte';
	import RegionSummary from './RegionSummary.svelte';
	import ShardCountCard from './ShardCountCard.svelte';
	import type { PlatformScaleAccess } from './platform-scale-model';

	/**
	 * Platform → Infrastructure → Scale: how many shards each stateful store is spread over. The
	 * four counts can be changed; the region and refresh token settings are shown only.
	 */
	interface Props {
		client: PlatformScaleClient;
		access: PlatformScaleAccess;
	}

	let { client, access }: Props = $props();

	let refresh = $state<RefreshSharding | null>(null);
	let refreshFailed = $state(false);

	$effect(() => {
		let current = true;
		client.refreshSharding().then(
			(read) => current && (refresh = read),
			() => current && (refreshFailed = true)
		);
		return () => (current = false);
	});
</script>

<Page>
	<PageHeader title={t('nav.pi.scale')} />

	{#if !access.write}
		<Callout tone="info">{t('psc.readOnly')}</Callout>
	{/if}

	<div class="grid">
		{#each SHARD_KINDS as kind (kind)}
			<ShardCountCard
				{client}
				{kind}
				write={access.write}
				required={kind === 'code' ? (refresh?.shardCount ?? null) : null}
			/>
		{/each}
	</div>

	<RegionSummary {client} />
	<RefreshSummary {client} sharding={refresh} failed={refreshFailed} />
</Page>

<style>
	.grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(min(320px, 100%), 1fr));
		align-items: start;
		gap: var(--space-section);
	}
</style>

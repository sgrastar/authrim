<script lang="ts">
	import type { RegionShards } from '#lib/api/platform-scale.js';
	import { i18n, t } from '#lib/i18n/i18n.svelte.js';
	import { formatNumber } from '#lib/ui/format.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import DetailItem from '#lib/ui/patterns/DetailItem.svelte';
	import DetailList from '#lib/ui/patterns/DetailList.svelte';
	import Checkbox from '#lib/ui/primitives/Checkbox.svelte';
	import Slider from '#lib/ui/primitives/Slider.svelte';
	import type { Draft } from '#lib/ui/save/draft.svelte.js';
	import DateTime from '#lib/ui/time/DateTime.svelte';
	import RegionMap from './RegionMap.svelte';
	import {
		adjustDistribution,
		regionBlock,
		SCALE_REGIONS,
		storedShards,
		targetShards,
		type ScaleRegion,
		type ScaleTarget
	} from './platform-scale-model';

	/** Which regions hold the shards, and each one's share. Placed inside the page's SaveScope. */
	interface Props {
		draft: Draft<ScaleTarget>;
		/** What is stored: the generation, the checks and who changed it last. */
		region: RegionShards;
		write: boolean;
		/** Why these shares cannot be saved; empty when they can. */
		problem: string;
		ontoggle: (region: string) => void;
	}

	let { draft, region, write, problem, ontoggle }: Props = $props();

	const shares = $derived(draft.value.shares);
	const chosen = $derived(Object.keys(shares).length);
	/** With no right to change them, the shards as they are stored and not as a save would leave them. */
	const shards = $derived(write ? targetShards(region, draft.value) : storedShards(region));

	const name = (key: ScaleRegion) => t(`psc.region.name.${key}`);

	/** Whether this region may be chosen or taken away now: the rule of its checkbox. */
	function open(key: ScaleRegion): boolean {
		if (!write) return false;
		return key in shares ? chosen > 1 : regionBlock(key, region.allowedRegions) === null;
	}

	function blocked(key: ScaleRegion): string | undefined {
		const reason = regionBlock(key, region.allowedRegions);
		return reason ? t(`psc.region.blocked.${reason}`) : undefined;
	}
</script>

<Card title={t('psc.region.title')} info={t('psc.region.info')}>
	<div class="stack">
		{#if region.errors.length > 0}
			<Callout tone="danger" title={t('psc.region.errors')}>
				{#each region.errors as message (message)}<div>{message}</div>{/each}
			</Callout>
		{/if}
		{#if region.warnings.length > 0}
			<Callout tone="warning" title={t('psc.region.warnings')}>
				{#each region.warnings as message (message)}<div>{message}</div>{/each}
			</Callout>
		{/if}

		<RegionMap chosen={Object.keys(shares)} canToggle={open} {ontoggle} />

		<ul class="regions" aria-label={t('psc.region.title')}>
			{#each SCALE_REGIONS as key (key)}
				{@const on = key in shares}
				{@const reason = blocked(key)}
				<li class="region">
					<!-- A stored region that may no longer be chosen can still be taken away. -->
					<Checkbox
						bind:checked={() => on, () => ontoggle(key)}
						disabled={!open(key)}
						description={reason}
						changed={on !== key in draft.saved.shares}
						changeMark="box"
					>
						{name(key)}
					</Checkbox>
					{#if on}
						{#if write && chosen > 1}
							<Slider
								label={t('psc.region.share', { region: name(key) })}
								compact
								format="percent"
								min={1}
								max={101 - chosen}
								value={shares[key]}
								field="shares.{key}"
								onchange={(value) => (draft.value.shares = adjustDistribution(shares, key, value))}
							/>
						{:else}
							<span class="fixed">
								{formatNumber(shares[key] / 100, i18n.locale, { style: 'percent' })}
							</span>
						{/if}
						<span class="count">{t('psc.refresh.shards', { count: Math.max(0, shards[key]) })}</span
						>
					{/if}
				</li>
			{/each}
		</ul>

		{#if problem}<Callout tone="danger" live>{problem}</Callout>{/if}

		<DetailList ruled>
			<DetailItem label={t('psc.generation')}>{region.generation}</DetailItem>
			<DetailItem label={t('psc.region.total')}>{region.totalShards}</DetailItem>
			<DetailItem label={t('psc.region.previous')}>{region.previousGenerations}</DetailItem>
			{#if region.updatedAt !== null}
				<DetailItem label={t('psc.region.updated')}>
					<DateTime value={region.updatedAt} />
				</DetailItem>
			{/if}
			{#if region.updatedBy}
				<DetailItem label={t('psc.region.updatedBy')}>{region.updatedBy}</DetailItem>
			{/if}
		</DetailList>
	</div>
</Card>

<style>
	.stack {
		display: grid;
		gap: var(--space-field);
	}

	.regions {
		display: grid;
		margin: 0;
		padding: 0;
		list-style: none;
	}

	.region {
		display: grid;
		grid-template-columns: minmax(0, 2fr) minmax(0, 3fr) 9ch;
		align-items: center;
		gap: 8px var(--space-columns);
		min-height: var(--control-h);
		padding-block: 8px;
	}

	.region + .region {
		border-top: 1px solid var(--border-subtle);
	}

	.fixed {
		font-size: var(--fs-body);
		font-variant-numeric: tabular-nums;
	}

	.count {
		font-size: var(--fs-label);
		font-variant-numeric: tabular-nums;
		color: var(--text-secondary);
		text-align: end;
	}

	@media (max-width: 640px) {
		.region {
			grid-template-columns: minmax(0, 1fr) auto;
		}

		.region > :global(:first-child) {
			grid-column: 1 / -1;
		}
	}
</style>

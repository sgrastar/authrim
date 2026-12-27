<script lang="ts">
	import { onDestroy } from 'svelte';
	import { beforeNavigate } from '$app/navigation';
	import { ApiError } from '#lib/api/api-error.js';
	import type { PlatformCapacityClient } from '#lib/api/platform-capacity.js';
	import type { PlatformReplicationClient } from '#lib/api/platform-replication.js';
	import type { PlatformScaleClient } from '#lib/api/platform-scale.js';
	import { i18n, t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import DetailItem from '#lib/ui/patterns/DetailItem.svelte';
	import DetailList from '#lib/ui/patterns/DetailList.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import Slider from '#lib/ui/primitives/Slider.svelte';
	import { copyValue, Draft } from '#lib/ui/save/draft.svelte.js';
	import { SaveStopped } from '#lib/ui/save/save-scope.js';
	import SaveScope from '#lib/ui/save/SaveScope.svelte';
	import { saveSubject } from '#lib/ui/save/save-subject.js';
	import Page from '#lib/ui/templates/Page.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import CapacityCard from './CapacityCard.svelte';
	import ReadReplicationCard from './ReadReplicationCard.svelte';
	import RefreshSummary from './RefreshSummary.svelte';
	import RegionCard from './RegionCard.svelte';
	import SaveConfirm from './SaveConfirm.svelte';
	import ShardCounts from './ShardCounts.svelte';
	import {
		getShardScaleRange,
		loginsPerSecond,
		normalizeShardCountForRegions,
		regionsAsStored,
		regionsWithoutShard,
		saveSteps,
		scaleChanges,
		scaleErrorKey,
		storedScale,
		targetFromStored,
		toggleRegion,
		type PlatformScaleAccess,
		type SaveStep,
		type SaveStepKind,
		type ScaleChange,
		type ScaleTarget,
		type StoredScale
	} from './platform-scale-model';

	/**
	 * Platform → Infrastructure → Scale: one system scale decides how many shards every stateful
	 * store is spread over, and the regions share them out.
	 */
	interface Props {
		client: PlatformScaleClient;
		replication: PlatformReplicationClient;
		capacity: PlatformCapacityClient;
		/** The tenants a database can be added for, the one to offer first at the top. */
		tenants: { id: string; name: string }[];
		access: PlatformScaleAccess;
	}

	let { client, replication, capacity, tenants, access }: Props = $props();

	let stored = $state<StoredScale | null>(null);
	let failed = $state(false);
	const draft = new Draft<ScaleTarget>({ scale: 1, shares: {} });

	/** What is being confirmed, as it was when Save was pressed. */
	let asking = $state<{ steps: SaveStep[]; changes: ScaleChange[] } | null>(null);
	let saving = $state(false);
	let stopped = $state<{ step: SaveStepKind; reason: string } | null>(null);

	/** Shows what is stored. What the admin has changed and not saved stays as it is. */
	function show(next: StoredScale): void {
		const typed = draft.dirty ? copyValue(draft.value) : null;
		stored = next;
		draft.reset(targetFromStored(next));
		if (typed) draft.value = typed;
	}

	let loads = 0;
	async function load(): Promise<void> {
		const mine = ++loads;
		failed = false;
		try {
			const [code, session, challenge, revocation, refresh, region] = await Promise.all([
				client.shardSetting('code'),
				client.shardSetting('session'),
				client.shardSetting('challenge'),
				client.shardSetting('revocation'),
				client.refreshSharding(),
				client.regionShards()
			]);
			if (mine !== loads) return;
			show({ settings: { code, session, challenge, revocation }, refresh, region });
		} catch {
			if (mine !== loads) return;
			stored = null;
			failed = true;
		}
	}

	$effect(() => {
		void load();
		return () => loads++;
	});

	const regionCount = $derived(Math.max(1, Object.keys(draft.value.shares).length));
	const range = $derived(getShardScaleRange(regionCount));
	const inForce = $derived(stored ? storedScale(stored) : 1);
	/** The stored counts differ from the scale the page starts from: a save would align them. */
	const uneven = $derived(stored !== null && saveSteps(stored, draft.saved).length > 0);
	/** Chosen regions that would get no shard: the shares cannot be saved. */
	const problem = $derived.by(() => {
		// Shown read only, the regions are the stored ones: nothing here is worked out to be saved.
		if (!access.write) return '';
		if (stored && regionsAsStored(stored.region, draft.value)) return '';
		const without = regionsWithoutShard(draft.value.scale, draft.value.shares);
		if (without.length === 0) return '';
		const names = without.map((region) => t(`psc.region.name.${region}`));
		return t('psc.region.without', {
			regions: new Intl.ListFormat(i18n.locale, { type: 'conjunction' }).format(names)
		});
	});

	function toggle(region: string): void {
		const shares = toggleRegion(draft.value.shares, region);
		draft.value = {
			scale: normalizeShardCountForRegions(draft.value.scale, Object.keys(shares).length),
			shares
		};
	}

	function ask(): void {
		if (!stored) return;
		if (problem) {
			toast.error(problem);
			return;
		}
		const target = copyValue(draft.value);
		const steps = saveSteps(stored, target);
		if (steps.length === 0) {
			// A share moved by too little to move a shard.
			draft.discard();
			toast.info(t('psc.toast.nothing'));
			return;
		}
		stopped = null;
		asking = { steps, changes: scaleChanges(stored, target) };
	}

	/** Runs one save and gives what is stored after it, from what was sent or answered. */
	async function run(
		step: SaveStep,
		before: StoredScale,
		withRefresh: boolean
	): Promise<StoredScale> {
		if (step.kind === 'refresh') {
			return { ...before, refresh: await client.saveRefreshSharding(step.shards) };
		}
		if (step.kind === 'region') {
			return { ...before, region: await client.saveRegionShards(step.shards, step.shares) };
		}
		await client.saveShardCount(step.kind, step.shards, withRefresh);
		return {
			...before,
			settings: { ...before.settings, [step.kind]: { current: step.shards, source: 'kv' } }
		};
	}

	/**
	 * The saves go one after the other, so leaving between two of them would leave the counts
	 * half changed, and an alignment has no unsaved edit for the leave check to see.
	 */
	// The SaveScope's own leave check is off meanwhile: its "discard" would drop what is being saved.
	beforeNavigate((navigation) => {
		if (saving) navigation.cancel();
	});
	let gone = false;
	onDestroy(() => (gone = true));

	async function save(): Promise<void> {
		if (!asking || !stored || saving) return;
		saving = true;
		let next = stored;
		let at: SaveStepKind = asking.steps[0].kind;
		try {
			// One after the other: each must be in place before the next (see saveSteps).
			const withRefresh = asking.steps.some((step) => step.kind === 'refresh');
			for (const step of asking.steps) {
				// The page was closed all the same (the tab, a reload): the rest is not sent.
				if (gone) return;
				at = step.kind;
				next = await run(step, next, withRefresh);
			}
			if (gone) return;
			// Not read again: a read right after a save may still answer the old values.
			draft.commit();
			show(next);
			toast.success(t('psc.toast.saved'));
		} catch (failure) {
			if (gone) return;
			const count =
				failure instanceof ApiError ? Number(failure.body.current_refresh_token_shards) : 0;
			stopped = { step: at, reason: t(scaleErrorKey(failure), { count }) };
			// The saves before this one are in place. Not read again: a read now may still answer the
			// values from before them, and the next save would send them a second time.
			show(next);
		} finally {
			saving = false;
			asking = null;
		}
	}
</script>

<Page>
	<PageHeader title={t('nav.pi.scale')} />

	{#if !access.write}
		<Callout tone="info">{t('psc.readOnly')}</Callout>
	{/if}
	{#if stopped}
		<Callout
			tone="danger"
			title={t('psc.stopped.title', { step: t(`psc.${stopped.step}.title`) })}
			live
		>
			<div>{stopped.reason}</div>
			<div>{t('psc.stopped.body')}</div>
		</Callout>
	{/if}

	{#if failed}
		<Callout tone="warning">
			<div class="stack">
				{t('psc.loadFailed')}
				<div><Button size="sm" onclick={() => void load()}>{t('psc.retry')}</Button></div>
			</div>
		</Callout>
	{:else if !stored}
		<LoadingState label={t('psc.loading')} />
	{:else}
		<Card title={t('psc.summary.title')}>
			<DetailList columns={2}>
				<DetailItem label={t('psc.current')}>{inForce}</DetailItem>
				<DetailItem label={t('psc.logins')}>
					{t('psc.logins.value', { count: loginsPerSecond(inForce) })}
				</DetailItem>
			</DetailList>
		</Card>

		<SaveScope
			{draft}
			guardNavigation={!saving}
			bar={access.write}
			subject={saveSubject(t('nav.pi.scale'))}
			onsave={() => {
				ask();
				// The dialog saves, once it is confirmed.
				throw new SaveStopped();
			}}
		>
			{#if access.write}
				<Card title={t('psc.scale.title')} info={t('psc.scale.info')}>
					<div class="stack">
						{#if uneven}
							<Callout tone="warning">
								<div class="stack">
									{t('psc.uneven', { count: draft.value.scale })}
									{#if !draft.dirty}
										<div><Button size="sm" onclick={ask}>{t('psc.uneven.align')}</Button></div>
									{/if}
								</div>
							</Callout>
						{/if}
						<Slider
							label={t('psc.scale.field')}
							min={range.min}
							max={range.max}
							step={range.step}
							hint={t('psc.scale.step', { count: regionCount })}
							field="scale"
							bind:value={draft.value.scale}
						/>
						<p class="estimate">
							{t('psc.logins')}: {t('psc.logins.value', {
								count: loginsPerSecond(draft.value.scale)
							})}
						</p>
					</div>
				</Card>
			{/if}

			<RegionCard {draft} region={stored.region} write={access.write} {problem} ontoggle={toggle} />
		</SaveScope>

		<ShardCounts
			{client}
			settings={stored.settings}
			refresh={stored.refresh}
			write={access.write}
			onreset={load}
		/>
	{/if}

	<RefreshSummary {client} sharding={stored?.refresh ?? null} {failed} />

	<ReadReplicationCard client={replication} write={access.replication} />
	{#if access.capacity !== 'none'}
		<CapacityCard client={capacity} write={access.capacity === 'edit'} {tenants} />
	{/if}
</Page>

<SaveConfirm
	open={asking !== null}
	changes={asking?.changes ?? []}
	steps={asking?.steps ?? []}
	busy={saving}
	onconfirm={() => void save()}
	oncancel={() => (asking = null)}
/>

<style>
	.stack {
		display: grid;
		gap: var(--space-related);
	}

	.estimate {
		margin: 0;
		font-size: var(--fs-body);
		font-variant-numeric: tabular-nums;
	}
</style>

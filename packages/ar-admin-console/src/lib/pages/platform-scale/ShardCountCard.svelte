<script lang="ts">
	import {
		SHARDS_MAX,
		SHARDS_MIN,
		type PlatformScaleClient,
		type ShardKind,
		type ShardSetting
	} from '#lib/api/platform-scale.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import ConfirmDialog from '#lib/ui/patterns/ConfirmDialog.svelte';
	import DetailItem from '#lib/ui/patterns/DetailItem.svelte';
	import DetailList from '#lib/ui/patterns/DetailList.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import NumberField from '#lib/ui/primitives/NumberField.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import { canSaveCount, scaleErrorKey } from './platform-scale-model';

	/** One shard count: what is in force, where it comes from, and a number to save instead. */
	interface Props {
		client: PlatformScaleClient;
		kind: ShardKind;
		write: boolean;
		/** The only number the API accepts (authorization codes); null when any will do. */
		required?: number | null;
	}

	let { client, kind, write, required = null }: Props = $props();

	let setting = $state<ShardSetting | null>(null);
	let failed = $state(false);
	let draft = $state<number | null>(null);
	let invalid = $state(false);
	let busy = $state(false);
	let asking = $state<'save' | 'reset' | null>(null);

	let generation = 0;
	async function load(): Promise<void> {
		const mine = ++generation;
		failed = false;
		try {
			const read = await client.shardSetting(kind);
			if (mine !== generation) return;
			setting = read;
			draft = read.current;
		} catch {
			if (mine !== generation) return;
			setting = null;
			failed = true;
		}
	}

	$effect(() => {
		void load();
	});

	const title = $derived(t(`psc.${kind}.title`));
	const saveable = $derived(!invalid && canSaveCount(draft, setting?.current ?? null, required));
	const mismatch = $derived(required !== null && draft !== null && draft !== required);

	async function confirm(): Promise<void> {
		const action = asking;
		if (!action) return;
		busy = true;
		try {
			if (action === 'save') {
				const shards = draft as number;
				await client.saveShardCount(kind, shards);
				// Shown from what was sent: a read right after may still answer the old value.
				generation++;
				setting = { current: shards, source: 'kv' };
				toast.success(t('psc.toast.saved', { name: title }));
			} else {
				await client.resetRevocation();
				toast.success(t('psc.toast.reset'));
				await load();
			}
		} catch (failure) {
			toast.error(t(scaleErrorKey(failure), { count: required ?? '' }));
		} finally {
			busy = false;
			asking = null;
		}
	}
</script>

<Card {title}>
	{#if failed}
		<div class="stack">
			<Callout tone="warning">{t('psc.loadFailed')}</Callout>
			<div><Button onclick={() => void load()}>{t('psc.retry')}</Button></div>
		</div>
	{:else if !setting}
		<LoadingState label={t('psc.loading')} />
	{:else}
		<div class="stack">
			<DetailList ruled>
				<DetailItem label={t('psc.current')}>
					{setting.current ?? t('psc.unknown')}
				</DetailItem>
				<DetailItem label={t('psc.source')}>{t(`psc.source.${setting.source}`)}</DetailItem>
			</DetailList>
			<p class="note">{t(`psc.${kind}.about`)}</p>
			{#if write}
				<NumberField
					label={t('psc.field', { name: title })}
					bind:value={draft}
					bind:invalid
					min={SHARDS_MIN}
					max={SHARDS_MAX}
					disabled={busy}
					error={mismatch ? t('psc.err.mustMatch', { count: required ?? '' }) : undefined}
				/>
				<div class="actions">
					<Button variant="primary" disabled={!saveable} onclick={() => (asking = 'save')}>
						{t('psc.save')}
					</Button>
					{#if kind === 'revocation' && setting.source === 'kv'}
						<Button onclick={() => (asking = 'reset')}>{t('psc.reset')}</Button>
					{/if}
				</div>
			{/if}
		</div>
	{/if}
</Card>

<ConfirmDialog
	open={asking !== null}
	title={asking === 'reset'
		? t('psc.reset.title')
		: t('psc.save.title', { name: title, count: draft ?? '' })}
	body={asking === 'reset' ? t('psc.reset.body') : t(`psc.${kind}.confirm`)}
	confirmLabel={asking === 'reset' ? t('psc.reset') : t('psc.save')}
	tone={asking === 'reset' || kind === 'challenge' || kind === 'code' ? 'danger' : 'default'}
	{busy}
	onconfirm={() => void confirm()}
	oncancel={() => (asking = null)}
/>

<style>
	.stack {
		display: grid;
		gap: var(--space-related);
	}

	.note {
		margin: 0;
		font-size: var(--fs-label);
		line-height: var(--lh-relaxed);
		color: var(--text-secondary);
	}

	.actions {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
	}
</style>

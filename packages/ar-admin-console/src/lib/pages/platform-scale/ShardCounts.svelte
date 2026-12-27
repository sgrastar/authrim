<script lang="ts">
	import type {
		PlatformScaleClient,
		RefreshSharding,
		ShardKind,
		ShardSetting
	} from '#lib/api/platform-scale.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import ConfirmDialog from '#lib/ui/patterns/ConfirmDialog.svelte';
	import DetailItem from '#lib/ui/patterns/DetailItem.svelte';
	import DetailList from '#lib/ui/patterns/DetailList.svelte';
	import Disclosure from '#lib/ui/patterns/Disclosure.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import { scaleErrorKey } from './platform-scale-model';

	/** Each store's own shard count and where it comes from, read only: the scale sets them all. */
	interface Props {
		client: PlatformScaleClient;
		settings: Record<ShardKind, ShardSetting>;
		refresh: RefreshSharding;
		write: boolean;
		/** The revocation settings were deleted: read the values again. */
		onreset: () => Promise<void>;
	}

	let { client, settings, refresh, write, onreset }: Props = $props();

	const rows = $derived([
		{ kind: 'code' as const, ...settings.code },
		{ kind: 'refresh' as const, current: refresh.shardCount, source: refresh.source },
		{ kind: 'session' as const, ...settings.session },
		{ kind: 'challenge' as const, ...settings.challenge },
		{ kind: 'revocation' as const, ...settings.revocation }
	]);

	let asking = $state(false);
	let busy = $state(false);

	async function reset(): Promise<void> {
		busy = true;
		try {
			await client.resetRevocation();
			toast.success(t('psc.toast.reset'));
			await onreset();
		} catch (failure) {
			toast.error(t(scaleErrorKey(failure), { count: refresh.shardCount }));
		} finally {
			busy = false;
			asking = false;
		}
	}
</script>

<Disclosure title={t('psc.individual.title')} boxed>
	<DetailList ruled>
		{#each rows as row (row.kind)}
			<DetailItem label={t(`psc.${row.kind}.title`)}>
				{row.current ?? t('psc.unknown')}
				<Badge>{t(`psc.source.${row.source}`)}</Badge>
				<p class="note">{t(`psc.${row.kind}.about`)}</p>
				{#if row.kind === 'revocation' && write && row.source === 'kv'}
					<Button size="sm" onclick={() => (asking = true)}>{t('psc.reset')}</Button>
				{/if}
			</DetailItem>
		{/each}
	</DetailList>
</Disclosure>

<ConfirmDialog
	open={asking}
	title={t('psc.reset.title')}
	body={t('psc.reset.body')}
	confirmLabel={t('psc.reset')}
	tone="danger"
	{busy}
	onconfirm={() => void reset()}
	oncancel={() => (asking = false)}
/>

<style>
	/* On a line of its own under the number. */
	.note {
		flex-basis: 100%;
		margin: 0;
		font-size: var(--fs-label);
		font-weight: var(--fw-regular);
		line-height: var(--lh-relaxed);
		color: var(--text-secondary);
	}
</style>

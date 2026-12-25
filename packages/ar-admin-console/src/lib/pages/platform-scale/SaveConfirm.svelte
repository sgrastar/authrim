<script lang="ts">
	import { i18n, t } from '#lib/i18n/i18n.svelte.js';
	import { formatNumber } from '#lib/ui/format.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import DetailItem from '#lib/ui/patterns/DetailItem.svelte';
	import DetailList from '#lib/ui/patterns/DetailList.svelte';
	import FormDialog from '#lib/ui/patterns/FormDialog.svelte';
	import type { SaveStep, ScaleChange } from './platform-scale-model';

	/**
	 * Asked before the scale is saved: what changes, old to new, and what may stop working. A
	 * FormDialog, as a ConfirmDialog holds one paragraph only.
	 */
	interface Props {
		open: boolean;
		changes: ScaleChange[];
		steps: SaveStep[];
		busy: boolean;
		onconfirm: () => void;
		oncancel: () => void;
	}

	let { open, changes, steps, busy, onconfirm, oncancel }: Props = $props();

	/** The saves with a consequence to know about; a session's place does not depend on its count. */
	const WARNED = ['code', 'challenge', 'refresh', 'revocation', 'region'] as const;
	const warned = $derived(WARNED.filter((kind) => steps.some((step) => step.kind === kind)));

	const label = (change: ScaleChange): string => {
		if (change.what === 'share') return t(`psc.region.name.${change.region}`);
		if (change.what === 'scale') return t('psc.scale.title');
		if (change.what === 'total') return t('psc.region.total');
		return t(`psc.${change.what}.title`);
	};

	function value(change: ScaleChange, number: number | null): string {
		if (change.what !== 'share') {
			return number === null ? t('psc.unknown') : formatNumber(number, i18n.locale);
		}
		return number === null
			? t('psc.region.unused')
			: formatNumber(number / 100, i18n.locale, { style: 'percent' });
	}
</script>

<FormDialog
	{open}
	size="wide"
	title={t('psc.confirm.title')}
	submitLabel={t('common.save')}
	{busy}
	onsubmit={onconfirm}
	{oncancel}
>
	<DetailList ruled>
		{#each changes as change (change.what === 'share' ? change.region : change.what)}
			<DetailItem label={label(change)}>
				{t('psc.change', { from: value(change, change.from), to: value(change, change.to) })}
			</DetailItem>
		{/each}
	</DetailList>
	<Callout tone="warning" title={t('psc.confirm.effects')}>
		<ul class="effects">
			{#each warned as kind (kind)}
				<li>{t(`psc.${kind}.confirm`)}</li>
			{/each}
			<li>{t('psc.confirm.scope')}</li>
		</ul>
	</Callout>
</FormDialog>

<style>
	.effects {
		display: grid;
		gap: 8px;
		margin: 0;
		padding-inline-start: 1.2em;
	}
</style>

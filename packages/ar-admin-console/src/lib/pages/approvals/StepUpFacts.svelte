<script lang="ts">
	import type { StepUpRequestDetail } from '#lib/api/approvals.js';
	import { hasMessage, t, type MessageKey } from '#lib/i18n/i18n.svelte.js';
	import DetailItem from '#lib/ui/patterns/DetailItem.svelte';
	import DetailList from '#lib/ui/patterns/DetailList.svelte';
	import { actionName } from './approvals-model';

	/**
	 * What an L3 (two-person approval) request is about: the operation, who wants to carry it out,
	 * the server's summary of it, and how an approval by the reader would count.
	 */
	interface Props {
		detail: StepUpRequestDetail;
		/** The operator's note to the approver. */
		note: string | null;
		/** Say how this admin's approval would count. */
		showForm?: boolean;
	}

	let { detail, note, showForm = false }: Props = $props();

	const factName = (key: string): string => {
		const message = `apv.stepUp.display.${key}`;
		return hasMessage(message) ? t(message as MessageKey) : key;
	};
	const factValue = (value: string | number | boolean): string =>
		typeof value === 'boolean' ? t(value ? 'apv.stepUp.yes' : 'apv.stepUp.no') : String(value);
</script>

<DetailList ruled>
	<DetailItem label={t('apv.f.action')}>
		{actionName(detail.operation)}
		{#if actionName(detail.operation) !== detail.operation}<code class="raw"
				>{detail.operation}</code
			>{/if}
	</DetailItem>
	<DetailItem label={t('apv.stepUp.operator')}>
		{detail.operator.email ?? detail.operator.id}
	</DetailItem>
	{#each Object.entries(detail.display) as [key, value] (key)}
		<DetailItem label={factName(key)}>{factValue(value)}</DetailItem>
	{/each}
	<DetailItem label={t('sop.col.reason')}>{note ?? t('apv.f.noReason')}</DetailItem>
	{#if showForm && detail.formIfApproved}
		<DetailItem label={t('apv.stepUp.formIfApproved')}>
			{t(`apv.stepUp.form.${detail.formIfApproved}`)}
		</DetailItem>
	{/if}
</DetailList>

<style>
	code {
		font-family: var(--font-mono);
		font-size: var(--fs-body);
	}

	.raw {
		color: var(--text-muted);
	}
</style>

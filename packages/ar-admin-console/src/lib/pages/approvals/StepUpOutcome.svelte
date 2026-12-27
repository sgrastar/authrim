<script lang="ts">
	import type { StepUpApprovalForm } from '#lib/api/admin-step-up.js';
	import type { ApprovalStatus } from '#lib/api/support-ops.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import DetailItem from '#lib/ui/patterns/DetailItem.svelte';
	import DetailList from '#lib/ui/patterns/DetailList.svelte';
	import DateTime from '#lib/ui/time/DateTime.svelte';

	/** What came of an L3 (two-person approval) request: decided how, by whom, and used when. */
	interface Props {
		status: ApprovalStatus | null;
		/** Who decided, by name where known. */
		decidedBy: string | null;
		decidedAt: number | null;
		form: StepUpApprovalForm | null;
		/** When the operator used the approval. */
		usedAt: number | null;
		/** Until when an approval may be used; shown while it can be. */
		useBefore?: number | null;
	}

	let { status, decidedBy, decidedAt, form, usedAt, useBefore = null }: Props = $props();
</script>

<DetailList ruled>
	<DetailItem label={t('apv.filter.state')}>
		{usedAt ? t('apv.stepUp.used') : status ? t(`sop.approval.${status}`) : '—'}
	</DetailItem>
	{#if decidedBy}<DetailItem label={t('apv.stepUp.decidedBy')}>{decidedBy}</DetailItem>{/if}
	{#if decidedAt}
		<DetailItem label={t('apv.f.decided')}><DateTime value={decidedAt} /></DetailItem>
	{/if}
	{#if form}
		<DetailItem label={t('apv.stepUp.formLabel')}>{t(`apv.stepUp.form.${form}`)}</DetailItem>
	{/if}
	{#if status === 'approved' && !usedAt && useBefore}
		<DetailItem label={t('apv.stepUp.useBefore')}><DateTime value={useBefore} /></DetailItem>
	{/if}
	{#if usedAt}
		<DetailItem label={t('apv.stepUp.usedAt')}><DateTime value={usedAt} /></DetailItem>
	{/if}
</DetailList>

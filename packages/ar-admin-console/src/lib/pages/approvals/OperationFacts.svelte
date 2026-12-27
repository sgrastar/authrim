<script lang="ts">
	import type { ApprovalRequest } from '#lib/api/approvals.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import DetailItem from '#lib/ui/patterns/DetailItem.svelte';
	import DetailList from '#lib/ui/patterns/DetailList.svelte';
	import {
		actionName,
		redactionName,
		selectorLines,
		surfaceName,
		targetTypeName
	} from './approvals-model';
	import StepUpFacts from './StepUpFacts.svelte';

	/**
	 * What a request covers, as the API gives it: the same facts on the request's page and in the
	 * dialog that confirms a decision, so nobody decides on less than they were shown.
	 */
	let { request }: { request: ApprovalRequest } = $props();

	const counts = $derived.by(() => {
		const value = request.attributes.counts;
		return value && typeof value === 'object' && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: null;
	});
	const conditions = $derived(selectorLines(request));
	const accounts = (value: unknown) =>
		typeof value === 'number' ? t('sop.accounts', { count: value }) : t('sop.hidden');
	const COUNTS = [
		['matched_count', 'apv.f.matched'],
		['actionable_count', 'apv.f.actionable'],
		['blocked_count', 'apv.f.blocked']
	] as const;
</script>

{#snippet codes(values: readonly string[])}
	<ul>
		<!-- By position: two conditions may read the same. -->
		{#each values as value, index (index)}<li><code>{value}</code></li>{/each}
	</ul>
{/snippet}

{#if request.stepUp}
	<StepUpFacts
		detail={request.stepUp}
		note={request.reason}
		showForm={request.status === 'pending' && request.stepUp.canApprove}
	/>
{:else}
	<DetailList ruled>
		<DetailItem label={t('apv.f.kind')}>{surfaceName(request.surface)}</DetailItem>
		<DetailItem label={t('apv.f.action')}>
			{actionName(request.action)}
			{#if actionName(request.action) !== request.action}<code class="raw">{request.action}</code
				>{/if}
		</DetailItem>
		<DetailItem label={t('sop.col.reason')}>{request.reason ?? t('apv.f.noReason')}</DetailItem>
		{#if conditions}
			<DetailItem label={t('apv.f.conditions')}>
				{#if conditions.length > 0}
					{@render codes(conditions)}
				{:else}
					{t('apv.f.conditions.none')}
				{/if}
			</DetailItem>
		{/if}
		{#if counts}
			{#each COUNTS as [key, label] (key)}
				{#if key in counts}<DetailItem label={t(label)}>{accounts(counts[key])}</DetailItem>{/if}
			{/each}
		{/if}
		<DetailItem label={t('apv.f.target')}>
			{targetTypeName(request.targetType)} <code>{request.targetId}</code>
		</DetailItem>
		<DetailItem label={t('apv.f.resource')}><code>{request.resourceClass}</code></DetailItem>
		<DetailItem label={t('apv.f.items')}>
			{#if request.resourceIds.length > 0}
				{@render codes(request.resourceIds)}
			{:else}
				{t('apv.f.items.none')}
			{/if}
		</DetailItem>
		{#if request.detailClasses.length > 0}
			<DetailItem label={t('apv.f.details')}>{@render codes(request.detailClasses)}</DetailItem>
		{/if}
		{#if request.dataset}
			<DetailItem label={t('apv.f.dataset')}><code>{request.dataset}</code></DetailItem>
		{/if}
		<DetailItem label={t('apv.f.redaction')}>{redactionName(request.redaction)}</DetailItem>
	</DetailList>
{/if}

<style>
	ul {
		display: grid;
		gap: 2px;
		margin: 0;
		padding: 0;
		list-style: none;
	}

	code {
		font-family: var(--font-mono);
		font-size: var(--fs-body);
	}

	.raw {
		color: var(--text-muted);
	}
</style>

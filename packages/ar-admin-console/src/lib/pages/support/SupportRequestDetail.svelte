<script lang="ts">
	import { untrack } from 'svelte';
	import type {
		SupportActionState,
		SupportOpsClient,
		SupportRequest
	} from '#lib/api/support-ops.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Card from '#lib/ui/patterns/Card.svelte';
	import DetailItem from '#lib/ui/patterns/DetailItem.svelte';
	import DetailList from '#lib/ui/patterns/DetailList.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import CopyButton from '#lib/ui/primitives/CopyButton.svelte';
	import Link from '#lib/ui/primitives/Link.svelte';
	import DateTime from '#lib/ui/time/DateTime.svelte';
	import { actionLabel, APPROVAL_TONE, approvalStatus, stateLabel } from './support-model';

	/**
	 * One request for a support action in full, with how far the action itself has got, which the
	 * approval does not say (an approved action may not have been run). The API never says which
	 * accounts an action reached, only how many.
	 */
	interface Props {
		request: SupportRequest;
		client: Pick<SupportOpsClient, 'action'>;
		/** An administrator's name, or null when not known (then the ID is shown). */
		adminName: (id: string) => string | null;
		canReadResult: boolean;
		onclose: () => void;
	}

	let { request, client, adminName, canReadResult, onclose }: Props = $props();

	const label = $derived(actionLabel(request.action));
	const status = $derived(approvalStatus(request));

	let progress = $state<SupportActionState | 'loading' | 'failed' | null>(null);
	async function load() {
		if (!canReadResult || !request.actionId) return;
		progress = 'loading';
		try {
			progress = await client.action(request.actionId);
		} catch {
			progress = 'failed';
		}
	}
	$effect(() => {
		untrack(() => void load());
	});

	const accounts = (count: number | null) =>
		count === null ? t('sop.hidden') : t('sop.accounts', { count });
</script>

{#snippet admin(id: string)}
	{@const name = adminName(id)}
	{#if name}
		<Link href={`/admin/settings/team/${encodeURIComponent(id)}`}>{name}</Link>
	{:else}
		<code>{id}</code>
	{/if}
{/snippet}

<Card title={t('sop.detail.title')}>
	{#snippet actions()}
		<Button size="sm" variant="ghost" icon="close" onclick={onclose}>{t('common.close')}</Button>
	{/snippet}
	<DetailList ruled>
		<DetailItem label={t('sop.col.action')}>
			{#if label}{t(label)}{:else}<code>{request.action}</code>{/if}
		</DetailItem>
		<DetailItem label={t('sop.detail.accounts')}>{accounts(request.accounts)}</DetailItem>
		<DetailItem label={t('sop.col.reason')}>{request.reason ?? '—'}</DetailItem>
		{#if request.caseId}
			<DetailItem label={t('sop.detail.case')}><code>{request.caseId}</code></DetailItem>
		{/if}
		<DetailItem label={t('sop.col.by')}>{@render admin(request.requestedBy)}</DetailItem>
		<DetailItem label={t('sop.col.requested')}>
			<DateTime value={request.requestedAt} showSecondary />
		</DetailItem>
		<DetailItem label={t('sop.col.approval')}>
			{#if status}
				<Badge tone={APPROVAL_TONE[status]}>{t(`sop.approval.${status}`)}</Badge>
			{:else}
				<code>{request.status}</code>
			{/if}
		</DetailItem>
		{#each request.approvedBy as id (id)}
			<DetailItem label={t('sop.detail.approvedBy')}>{@render admin(id)}</DetailItem>
		{/each}
		{#if progress === 'loading'}
			<DetailItem label={t('sop.detail.state')}>{t('common.loading')}</DetailItem>
		{:else if progress === 'failed'}
			<DetailItem label={t('sop.detail.state')}>
				{t('sop.detail.stateFailed')}
				{#snippet end()}<Button size="sm" onclick={load}>{t('load.retry')}</Button>{/snippet}
			</DetailItem>
		{:else if progress}
			{@const state = stateLabel(progress.status)}
			<DetailItem label={t('sop.detail.state')}>
				{#if state}{t(state)}{:else}<code>{progress.status}</code>{/if}
			</DetailItem>
			{#if progress.hasResult}
				<DetailItem label={t('sop.detail.succeeded')}>{accounts(progress.succeeded)}</DetailItem>
				<DetailItem label={t('sop.detail.failed')}>{accounts(progress.failed)}</DetailItem>
			{/if}
			{#if progress.updatedAt}
				<DetailItem label={t('sop.detail.updated')}>
					<DateTime value={progress.updatedAt} showSecondary />
				</DetailItem>
			{/if}
		{/if}
		{#if request.actionId}
			<DetailItem label={t('sop.detail.actionId')}>
				<code>{request.actionId}</code>
				{#snippet end()}
					<CopyButton
						variant="icon"
						text={request.actionId ?? ''}
						label={t('sop.detail.copyActionId')}
					/>
				{/snippet}
			</DetailItem>
		{/if}
	</DetailList>
</Card>

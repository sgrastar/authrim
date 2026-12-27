<script lang="ts">
	import { untrack } from 'svelte';
	import type { AdminTeamClient, TeamAdmin } from '#lib/api/admin-team.js';
	import { ApiError } from '#lib/api/api-error.js';
	import {
		serverNow,
		type ApprovalRequest,
		type ApprovalsClient,
		type ApprovalStep
	} from '#lib/api/approvals.js';
	import type { SettingsClient } from '#lib/api/settings.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { APPROVAL_TONE, approvalStatus } from '#lib/pages/support/support-model.js';
	import CodeField from '#lib/ui/code/CodeField.svelte';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import DataTable from '#lib/ui/patterns/DataTable.svelte';
	import DetailItem from '#lib/ui/patterns/DetailItem.svelte';
	import DetailList from '#lib/ui/patterns/DetailList.svelte';
	import Disclosure from '#lib/ui/patterns/Disclosure.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import BackLink from '#lib/ui/primitives/BackLink.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import CopyButton from '#lib/ui/primitives/CopyButton.svelte';
	import Link from '#lib/ui/primitives/Link.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import DateTime from '#lib/ui/time/DateTime.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import {
		actionName,
		approvalChoice,
		canCancel,
		decisionBasis,
		effectText,
		isOwnRequest,
		isOpen,
		isStepUpRequest,
		refusalText,
		rejectionStep,
		shownStatus,
		stepUpRefusalText,
		stepUpUsedAt,
		surfaceName,
		unseenPart,
		type ApprovalsAccess
	} from './approvals-model';
	import { createClock } from './clock.svelte';
	import DecisionDialog, { type Decision } from './DecisionDialog.svelte';
	import GrantBadge from './GrantBadge.svelte';
	import OperationFacts from './OperationFacts.svelte';
	import StepUpOutcome from './StepUpOutcome.svelte';

	/**
	 * Platform → Approvals → Approval queue → one request: what it covers, what an approver cannot
	 * see of it, who asked and why, and who has approved. Before a decision is sent the request is
	 * read again; if anything it rests on changed, nothing is sent and the current request is shown.
	 */
	interface Props {
		client: Pick<ApprovalsClient, 'get' | 'approve' | 'reject' | 'cancel'>;
		team: Pick<AdminTeamClient, 'listAdmins'>;
		/** Says whether the tenant lets support operations be approved by who asked for them. */
		settings: Pick<SettingsClient, 'get'>;
		access: ApprovalsAccess;
		/** The signed-in administrator. */
		adminId: string;
		tenant: { id: string; name: string };
		requestId: string;
		listHref: string;
		grantsHref: string;
		/** The page with the settings for approving support operations. */
		supportHref: string;
	}

	let {
		client,
		team,
		settings,
		access,
		adminId,
		tenant,
		requestId,
		listHref,
		grantsHref,
		supportHref
	}: Props = $props();

	const clock = createClock();
	let request = $state.raw<ApprovalRequest | null>(null);
	let phase = $state<'loading' | 'ready' | 'notFound' | 'forbidden' | 'failed'>('loading');
	let admins = $state.raw<TeamAdmin[]>([]);
	/** Assumed when the setting cannot be read: the API then says so if it is off. */
	let selfApproval = $state(true);
	let changed = $state(false);

	async function load() {
		phase = 'loading';
		changed = false;
		try {
			const read = await client.get(tenant.id, requestId);
			if (read.surface === 'support_ops' && isOwnRequest(read, adminId)) {
				selfApproval = await settings
					.get({ level: 'tenant', tenantId: tenant.id }, 'support-ops')
					.then(({ values }) => values['support_ops.allow_self_approval'] === true)
					.catch(() => true);
			}
			request = read;
			phase = 'ready';
		} catch (failure) {
			phase =
				failure instanceof ApiError && failure.notFound
					? 'notFound'
					: failure instanceof ApiError && failure.forbidden
						? 'forbidden'
						: 'failed';
		}
	}
	async function readNames() {
		if (!access.admins) return;
		// Names only help reading: without them the IDs are shown.
		admins = (await team.listAdmins({ page: 1, limit: 100 }).catch(() => null))?.admins ?? [];
	}

	$effect(() => {
		if (!access.read) return;
		untrack(() => {
			void load();
			void readNames();
		});
	});

	const adminName = (id: string): string | null => {
		const admin = admins.find((candidate) => candidate.id === id);
		return admin ? admin.name || admin.email : null;
	};

	const status = $derived(request && shownStatus(request, clock.now));
	const choice = $derived(
		request ? approvalChoice(request, adminId, clock.now, selfApproval) : null
	);
	const toReject = $derived(request ? rejectionStep(request, adminId, clock.now) : null);
	const waiting = $derived(request !== null && isOpen(request, clock.now));
	const unseen = $derived(request && unseenPart(request));

	let decision = $state<Decision | null>(null);
	let busy = $state(false);
	let error = $state('');

	function ask(next: Decision) {
		error = '';
		changed = false;
		decision = next;
	}

	/** The step to decide on in the request as it now is, or null when it no longer can be. */
	function stepFor(next: Decision, current: ApprovalRequest): ApprovalStep | null {
		const now = serverNow();
		if (next === 'reject') return rejectionStep(current, adminId, now);
		const found = approvalChoice(current, adminId, now, selfApproval);
		return 'step' in found ? found.step : null;
	}

	async function decide(note: string) {
		if (!request || !decision) return;
		const making = decision;
		busy = true;
		error = '';
		try {
			const current = await client.get(tenant.id, requestId);
			const step = making === 'cancel' ? null : stepFor(making, current);
			const possible = making === 'cancel' ? canCancel(current, serverNow()) : step !== null;
			if (decisionBasis(current) !== decisionBasis(request) || !possible) {
				request = current;
				changed = true;
				decision = null;
				return;
			}
			let decided: ApprovalRequest;
			if (making === 'approve') {
				decided = await client.approve(tenant.id, requestId, step!.id, note);
			} else if (making === 'reject') {
				decided = await client.reject(tenant.id, requestId, step!.id, note);
			} else {
				decided = await client.cancel(tenant.id, requestId, note);
			}
			// The answer to a decision may omit the L3 part: it is read again for where the approval
			// stands now. Failing that, what it is about (which does not change) is kept.
			const { stepUp } = current;
			request =
				stepUp && !decided.stepUp
					? await client.get(tenant.id, requestId).catch(() => ({
							...decided,
							stepUp: { ...stepUp, status: undefined, useBefore: null }
						}))
					: decided;
			decision = null;
			toast.success(t(`apv.${making}.done`));
		} catch (failure) {
			error = refusalText(failure);
			// Refused for its state (run out, decided meanwhile): show it as it now is.
			// 403 `step_up_approver_not_eligible`: what this admin may do changed as well.
			const notEligible =
				failure instanceof ApiError && failure.body.error === 'step_up_approver_not_eligible';
			if (failure instanceof ApiError && (failure.status === 409 || notEligible)) {
				request = await client.get(tenant.id, requestId).catch(() => request);
			}
		} finally {
			busy = false;
		}
	}
</script>

{#snippet admin(id: string)}
	{@const name = adminName(id)}
	{#if name}{name}{:else}<code>{id}</code>{/if}
{/snippet}

{#snippet approver(step: ApprovalStep)}
	{#if !step.subjectId}
		{step.side === 'admin_operator'
			? t('apv.step.anyAdmin')
			: t('apv.step.other', { id: '—', type: step.side })}
	{:else if step.subjectType === 'admin_user'}
		{@render admin(step.subjectId)}
	{:else if step.subjectType === 'end_user'}
		{t('apv.step.end_user', { id: step.subjectId })}
	{:else}
		{t('apv.step.other', { id: step.subjectId, type: step.subjectType })}
	{/if}
{/snippet}

<Page>
	<PageHeader
		title={request
			? `${surfaceName(request.surface)} · ${actionName(request.action)}`
			: t('apv.d.request')}
	>
		{#snippet back()}<BackLink href={listHref}>{t('nav.pv.queue')}</BackLink>{/snippet}
		{#snippet badges()}
			{#if status}
				<Badge tone={APPROVAL_TONE[status]} dot>{t(`sop.approval.${status}`)}</Badge>
			{/if}
			{#if request && stepUpUsedAt(request)}<Badge>{t('apv.stepUp.used')}</Badge>{/if}
		{/snippet}
		{#snippet actions()}
			{#if request && access.cancel && canCancel(request, clock.now)}
				<Button variant="ghost" onclick={() => ask('cancel')}>
					{t(waiting ? 'apv.cancel' : 'apv.cancel.approved')}
				</Button>
			{/if}
			{#if access.decide && toReject}
				<Button onclick={() => ask('reject')}>{t('apv.reject')}</Button>
			{/if}
			{#if access.decide && choice && 'step' in choice}
				<Button variant="primary" onclick={() => ask('approve')}>{t('apv.approve')}</Button>
			{/if}
		{/snippet}
	</PageHeader>

	{#if !access.read || phase === 'forbidden'}
		<EmptyState icon="lock" title={t('access.none.title')} />
	{:else if phase === 'loading'}
		<LoadingState label={t('common.loading')} />
	{:else if phase === 'notFound'}
		<EmptyState icon="clipboardText" title={t('apv.d.notFound')} />
	{:else if phase === 'failed' || !request}
		<EmptyState icon="warningCircle" title={t('apv.loadFailed')}>
			{#snippet action()}
				<Button size="sm" onclick={load}>{t('common.retry')}</Button>
			{/snippet}
		</EmptyState>
	{:else}
		{#if changed}<Callout tone="warning" live>{t('apv.changed')}</Callout>{/if}
		{#if waiting && status === 'expired'}<Callout tone="warning">{t('apv.maybeExpired')}</Callout
			>{/if}
		{#if waiting && !access.decide}
			<Callout>{t('apv.blocked.noPermission')}</Callout>
		{:else if choice && 'blocked' in choice && choice.blocked === 'notEligible'}
			<Callout title={t('apv.stepUp.notEligible')}>
				{stepUpRefusalText(request.stepUp?.refusalReason)}
			</Callout>
		{:else if choice && 'blocked' in choice && choice.blocked === 'own' && isStepUpRequest(request)}
			<Callout>{stepUpRefusalText('self')}</Callout>
		{:else if choice && 'blocked' in choice && choice.blocked !== 'closed' && choice.blocked !== 'notEligible'}
			<Callout>
				{t(`apv.blocked.${choice.blocked}`)}
				{#if choice.blocked === 'own' && request.surface === 'support_ops'}
					<Link href={supportHref}>{t('apv.blocked.own.setting')}</Link>
				{/if}
			</Callout>
		{/if}
		{#if unseen}
			<Callout tone="warning" title={t('apv.unseen.title')}>{t(unseen)}</Callout>
		{/if}

		<Card title={t('apv.d.operation')} description={effectText(request)}>
			<OperationFacts {request} />
			<Disclosure title={t('apv.d.all')}>
				<CodeField
					label={t('apv.d.operation')}
					language="json"
					readonly
					copyable
					wrap
					rows={14}
					value={JSON.stringify(request.scope, null, 2)}
				/>
			</Disclosure>
		</Card>

		{#if isStepUpRequest(request) && !waiting}
			{@const decided = request.steps.find((step) => step.subjectId && step.status !== 'pending')}
			<Card title={t('apv.stepUp.outcome')}>
				<StepUpOutcome
					{status}
					decidedBy={decided?.subjectId
						? (adminName(decided.subjectId) ?? decided.subjectId)
						: null}
					decidedAt={request.decidedAt}
					form={decided?.form ?? null}
					usedAt={stepUpUsedAt(request)}
					useBefore={request.stepUp?.useBefore ?? null}
				/>
			</Card>
		{/if}

		<Card title={t('apv.d.request')}>
			<DetailList ruled>
				<DetailItem label={t('sop.col.by')}>
					{#if request.requesterType === 'admin_user'}
						{@render admin(request.requesterId)}
					{:else}
						{t('apv.step.other', { id: request.requesterId, type: request.requesterType })}
					{/if}
				</DetailItem>
				<DetailItem label={t('apv.tenant')}>{tenant.name}</DetailItem>
				<DetailItem label={t('sop.col.requested')}>
					<DateTime value={request.requestedAt} />
				</DetailItem>
				<DetailItem label={t('apv.col.expires')}><DateTime value={request.expiresAt} /></DetailItem>
				{#if request.decidedAt}
					<DetailItem label={t('apv.f.decided')}><DateTime value={request.decidedAt} /></DetailItem>
				{/if}
				{#if request.ticket}
					<DetailItem label={t('apv.f.ticket')}>
						<code>{request.ticket.id}</code> ({request.ticket.system})
					</DetailItem>
				{/if}
				{#if request.reference}
					<DetailItem label={t('apv.f.reference')}>
						<code>{request.reference.id}</code> ({request.reference.system})
					</DetailItem>
				{/if}
				<DetailItem label={t('apv.f.id')}>
					<code>{request.id}</code>
					{#snippet end()}
						<CopyButton variant="icon" text={request?.id ?? ''} label={t('apv.f.copyId')} />
					{/snippet}
				</DetailItem>
			</DetailList>
		</Card>

		<Card title={t('apv.d.steps')} flush>
			<DataTable
				caption={t('apv.d.steps')}
				columns={[
					{ key: 'who', label: t('apv.d.steps') },
					{ key: 'state', label: t('apv.filter.state'), width: '18%' },
					{ key: 'decided', label: t('apv.f.decided'), width: '22%' },
					{ key: 'note', label: t('apv.f.note'), width: '30%' }
				]}
				rows={request.steps}
				rowKey={(step) => step.id}
				minWidth="640px"
				scrollFocusable
			>
				{#snippet cell(step, column)}
					{#if column.key === 'who'}
						{@render approver(step)}
					{:else if column.key === 'state'}
						{@const current = approvalStatus(step, clock.now)}
						{#if current}
							<Badge tone={APPROVAL_TONE[current]}>{t(`sop.approval.${current}`)}</Badge>
						{:else}
							<code>{step.status}</code>
						{/if}
					{:else if column.key === 'decided'}
						{#if step.decidedAt}<DateTime value={step.decidedAt} />{:else}—{/if}
					{:else}
						{step.note ?? '—'}
					{/if}
				{/snippet}
			</DataTable>
		</Card>

		{#if request.grants.length > 0}
			<Card title={t('apv.d.grants')}>
				{#snippet actions()}
					<Link href={grantsHref}>{t('apv.d.grants.link')}</Link>
				{/snippet}
				<DetailList ruled>
					{#each request.grants as grant (grant.id)}
						<DetailItem label={t('apv.g.col.ends')}>
							<DateTime value={grant.revokedAt ?? grant.expiresAt} />
							{#snippet end()}<GrantBadge {grant} now={clock.now} />{/snippet}
						</DetailItem>
					{/each}
				</DetailList>
			</Card>
		{/if}

		<DecisionDialog
			{decision}
			{request}
			{busy}
			{error}
			onconfirm={decide}
			onclose={() => (decision = null)}
		/>
	{/if}
</Page>

<style>
	code {
		font-family: var(--font-mono);
		font-size: var(--fs-body);
	}
</style>

<script lang="ts">
	import { hasMessage, t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import DetailItem from '#lib/ui/patterns/DetailItem.svelte';
	import DetailList from '#lib/ui/patterns/DetailList.svelte';
	import FormDialog from '#lib/ui/patterns/FormDialog.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import TextArea from '#lib/ui/primitives/TextArea.svelte';
	import DateTime from '#lib/ui/time/DateTime.svelte';
	import { stepUpOperationName, type StepUpApprovalView } from './step-up-prompt';

	/**
	 * The L3 (two-person approval) states of a step-up, after the operator's own checks: asking
	 * another admin for approval, waiting for the decision, and what came of it. Closing while it
	 * waits keeps the request: running the same operation again shows it here. Where the operation
	 * cannot be sent the same way again (`keepOpen`), the dialog says to keep waiting instead.
	 */
	interface Props {
		view: StepUpApprovalView | null;
		onsubmit: (note: string) => void;
		ondismiss: () => void;
		onwithdraw: () => void;
	}

	let { view, onsubmit, ondismiss, onwithdraw }: Props = $props();

	let note = $state('');
	$effect.pre(() => {
		if (view?.kind === 'ask') note = view.note;
	});

	const operation = $derived(
		view && view.kind !== 'notice' && view.operation
			? stepUpOperationName(view.operation, t, hasMessage)
			: null
	);
	const words = $derived.by(() => {
		if (view?.kind === 'ask') {
			return {
				title: t('stepUp.approval.ask.title'),
				body: t('stepUp.approval.ask.body'),
				submit: t('stepUp.approval.ask.submit')
			};
		}
		if (view?.kind === 'waiting') {
			return {
				title: t('stepUp.approval.waiting.title'),
				body: t(
					view.keepOpen ? 'stepUp.approval.waiting.body.keepOpen' : 'stepUp.approval.waiting.body'
				),
				submit: t(view.keepOpen ? 'common.close' : 'stepUp.approval.waiting.leave')
			};
		}
		if (view?.kind === 'ended') {
			return {
				title: t(`stepUp.approval.${view.outcome}.title`),
				body: t(`stepUp.approval.${view.outcome}.body`),
				submit: t('common.close')
			};
		}
		const notice = view?.notice ?? 'stale';
		return {
			title: t(`stepUp.approval.${notice}.title`),
			body: t(`stepUp.approval.${notice}.body`),
			submit: t(notice === 'not_needed' ? 'stepUp.approval.continue' : 'common.close')
		};
	});
</script>

<FormDialog
	open={view !== null}
	title={words.title}
	description={words.body}
	submitLabel={words.submit}
	hideCancel={view?.kind !== 'ask'}
	onsubmit={() => (view?.kind === 'ask' ? onsubmit(note) : ondismiss())}
	oncancel={ondismiss}
>
	{#if view?.kind === 'ask'}
		{#if operation}
			<DetailList ruled>
				<DetailItem label={t('stepUp.approval.operation')}>{operation}</DetailItem>
			</DetailList>
		{/if}
		<TextArea
			label={t('stepUp.approval.note')}
			hint={t('stepUp.approval.note.hint')}
			maxlength={500}
			rows={3}
			bind:value={note}
		/>
	{:else if view?.kind === 'waiting'}
		<!-- Focus starts here, not on the button that withdraws the request. -->
		<!-- svelte-ignore a11y_autofocus -->
		<div class="facts" tabindex="-1" autofocus>
			<DetailList ruled>
				{#if operation}
					<DetailItem label={t('stepUp.approval.operation')}>{operation}</DetailItem>
				{/if}
				{#if view.expiresAt}
					<DetailItem label={t('stepUp.approval.expires')}>
						<DateTime value={view.expiresAt} />
					</DetailItem>
				{/if}
			</DetailList>
		</div>
		{#if view.unread}<Callout tone="warning" live>{t('stepUp.approval.unread')}</Callout>{/if}
		{#if view.withdrawFailed}
			<Callout tone="danger" live>{t('stepUp.approval.withdrawFailed')}</Callout>
		{/if}
		<div>
			<Button size="sm" loading={view.withdrawing} onclick={onwithdraw}>
				{t('stepUp.approval.withdraw')}
			</Button>
		</div>
	{:else if view?.kind === 'ended'}
		{#if operation || view.approver}
			<DetailList ruled>
				{#if operation}
					<DetailItem label={t('stepUp.approval.operation')}>{operation}</DetailItem>
				{/if}
				{#if view.approver}
					<DetailItem label={t('stepUp.approval.decidedBy')}>{view.approver}</DetailItem>
				{/if}
			</DetailList>
		{/if}
	{/if}
</FormDialog>

<script lang="ts" module>
	export type Decision = 'approve' | 'reject' | 'cancel';
</script>

<script lang="ts">
	import type { ApprovalRequest } from '#lib/api/approvals.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import FormDialog from '#lib/ui/patterns/FormDialog.svelte';
	import TextArea from '#lib/ui/primitives/TextArea.svelte';
	import { effectText, unseenPart } from './approvals-model';
	import OperationFacts from './OperationFacts.svelte';

	/**
	 * Confirms a decision on a request: says again what the request covers and what the decision
	 * does, and takes a note for the record. Stays open with the reason when the API refuses.
	 */
	interface Props {
		decision: Decision | null;
		request: ApprovalRequest;
		busy: boolean;
		error: string;
		onconfirm: (note: string) => void;
		onclose: () => void;
	}

	let { decision, request, busy, error, onconfirm, onclose }: Props = $props();

	let note = $state('');
	$effect(() => {
		if (decision) note = '';
	});

	const approved = $derived(request.status === 'approved');
	const unseen = $derived(unseenPart(request));
	const openSteps = $derived(request.steps.filter((step) => step.status === 'pending').length);
	const words = $derived.by(() => {
		if (decision === 'reject') {
			return { title: t('apv.reject.title'), body: t('apv.reject.body'), submit: t('apv.reject') };
		}
		if (decision === 'cancel') {
			return approved
				? {
						title: t('apv.cancel.approved.title'),
						body: t('apv.cancel.approved.body'),
						submit: t('apv.cancel.approved')
					}
				: {
						title: t('apv.cancel.title'),
						body: t('apv.cancel.body'),
						submit: t('apv.cancel')
					};
		}
		const more = openSteps > 1 ? ` ${t('apv.approve.more')}` : '';
		return {
			title: t('apv.approve.title'),
			body: `${effectText(request)}${more}`,
			submit: t('apv.approve')
		};
	});
</script>

<FormDialog
	open={decision !== null}
	size="wide"
	title={words.title}
	description={words.body}
	submitLabel={words.submit}
	{busy}
	{error}
	onsubmit={() => onconfirm(note)}
	oncancel={onclose}
>
	{#if decision === 'approve' && unseen}
		<Callout tone="warning" title={t('apv.unseen.title')}>{t(unseen)}</Callout>
	{/if}
	{#if decision}<OperationFacts {request} />{/if}
	<TextArea label={t('apv.note')} hint={t('apv.note.hint')} rows={3} bind:value={note} />
</FormDialog>

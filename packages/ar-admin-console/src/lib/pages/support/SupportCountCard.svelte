<script lang="ts">
	import { ApiError } from '#lib/api/api-error.js';
	import type { SupportCount, SupportOpsClient } from '#lib/api/support-ops.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import DateRangeField from '#lib/ui/patterns/DateRangeField.svelte';
	import DetailItem from '#lib/ui/patterns/DetailItem.svelte';
	import DetailList from '#lib/ui/patterns/DetailList.svelte';
	import Form from '#lib/ui/patterns/Form.svelte';
	import type { DateRange } from '#lib/ui/patterns/date-range.js';
	import Button from '#lib/ui/primitives/Button.svelte';
	import Select from '#lib/ui/primitives/Select.svelte';
	import { countRange, filterOf, type EmailChoice } from './support-model';

	/**
	 * How many active accounts meet some conditions, and how many of them a suspension would
	 * change. It only counts: nothing is selected or kept. A count is asked for with the button,
	 * not while choosing, because the API audits each one. The result goes away once a condition
	 * changes, so a number is never read against other conditions than its own.
	 */
	interface Props {
		client: Pick<SupportOpsClient, 'preview'>;
	}

	let { client }: Props = $props();

	let created = $state<DateRange>({ preset: 'custom' });
	let email = $state<EmailChoice>('');
	const conditions = $derived(JSON.stringify([created, email]));

	let busy = $state(false);
	let result = $state<{ conditions: string; count: SupportCount } | null>(null);
	let error = $state<{ conditions: string; message: string } | null>(null);
	const shown = $derived(result?.conditions === conditions ? result.count : null);
	const problem = $derived(error?.conditions === conditions ? error.message : '');

	async function count(event: SubmitEvent) {
		event.preventDefault();
		const filter = filterOf(created, email);
		// The period field says itself that the end is before the start.
		if (busy || !filter) return;
		const asked = conditions;
		busy = true;
		result = error = null;
		try {
			result = { conditions: asked, count: await client.preview('suspend', filter) };
		} catch (failure) {
			const status = failure instanceof ApiError ? failure.status : 0;
			error = {
				conditions: asked,
				message:
					status === 403
						? t('sop.count.forbidden')
						: status === 409
							? t('sop.count.unverified')
							: t('sop.count.failed')
			};
		} finally {
			busy = false;
		}
	}

	function countText(value: number | null, precision: number): string {
		const range = countRange(value, precision);
		if (!range) return t('sop.hidden');
		return range.from === range.to
			? t('sop.accounts', { count: range.from })
			: t('sop.accountsRange', { from: range.from, to: range.to });
	}
</script>

<Card title={t('sop.count.title')} description={t('sop.count.desc')} info={t('sop.count.info')}>
	<Form onsubmit={count} label={t('sop.count.title')} {busy}>
		<DateRangeField
			label={t('sop.count.created')}
			presets={['custom', '24h', '7d', '30d']}
			bind:value={created}
		/>
		<Select
			label={t('sop.count.email')}
			options={[
				{ value: '', label: t('sop.count.email.any') },
				{ value: 'yes', label: t('sop.count.email.yes') },
				{ value: 'no', label: t('sop.count.email.no') }
			]}
			bind:value={() => email, (value) => (email = value as EmailChoice)}
		/>
		<div><Button type="submit" loading={busy}>{t('sop.count.run')}</Button></div>
		{#if problem}
			<Callout tone="danger" live>{problem}</Callout>
		{/if}
		<div role="status">
			{#if shown}
				<DetailList ruled>
					<DetailItem label={t('sop.count.matched')}
						>{countText(shown.matched, shown.precision)}</DetailItem
					>
					<DetailItem label={t('sop.count.actionable')}
						>{countText(shown.actionable, shown.precision)}</DetailItem
					>
					<DetailItem label={t('sop.count.blocked')}
						>{countText(shown.blocked, shown.precision)}</DetailItem
					>
				</DetailList>
			{/if}
		</div>
	</Form>
</Card>

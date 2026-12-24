<script lang="ts">
	import { serverNow, type AgentElevation, type ApprovalsClient } from '#lib/api/approvals.js';
	import { ApiError } from '#lib/api/api-error.js';
	import { hasMessage, t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import ConfirmDialog from '#lib/ui/patterns/ConfirmDialog.svelte';
	import DetailItem from '#lib/ui/patterns/DetailItem.svelte';
	import DetailList from '#lib/ui/patterns/DetailList.svelte';
	import Form from '#lib/ui/patterns/Form.svelte';
	import InlineGroup from '#lib/ui/patterns/InlineGroup.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import TextField from '#lib/ui/primitives/TextField.svelte';
	import DateTime from '#lib/ui/time/DateTime.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import { agentElevationId, EXPIRY_TOLERANCE_MS, refusalText, riskName } from './approvals-model';
	import { createClock } from './clock.svelte';

	/**
	 * What one's own agent asked to be confirmed before it acts, opened by the ID the agent gave.
	 * Deciding asks for the passkey again when the sign-in is not recent.
	 */
	interface Props {
		client: Pick<ApprovalsClient, 'agentElevation' | 'decideAgentElevation'>;
		tenant: { id: string; name: string };
	}

	let { client, tenant }: Props = $props();

	const clock = createClock();
	let input = $state('');
	let inputError = $state('');
	let found = $state.raw<AgentElevation | null>(null);
	let reading = $state(false);
	let deciding = $state<'approved' | 'denied' | null>(null);
	let busy = $state(false);
	let error = $state('');

	const status = $derived(
		found?.status === 'pending' && found.expiresAt <= clock.now ? 'expired' : (found?.status ?? '')
	);
	/** Offered a while past the deadline: the server decides what has run out. */
	const open = $derived(
		found?.status === 'pending' && found.expiresAt > clock.now - EXPIRY_TOLERANCE_MS
	);
	const statusKey = $derived(`apv.agent.status.${status}`);

	async function show() {
		inputError = error = '';
		found = null;
		const id = agentElevationId(input);
		if (!id) {
			inputError = t('apv.agent.idInvalid');
			return;
		}
		reading = true;
		try {
			found = await client.agentElevation(tenant.id, id);
		} catch (failure) {
			error = refusalText(failure);
		} finally {
			reading = false;
		}
	}

	async function decide() {
		if (!found || !deciding) return;
		const shown = found;
		const decision = deciding;
		busy = true;
		error = '';
		try {
			const current = await client.agentElevation(tenant.id, shown.id);
			const same = (['status', 'tool', 'summary', 'risk', 'expiresAt'] as const).every(
				(key) => current[key] === shown[key]
			);
			found = current;
			if (!same || current.expiresAt <= serverNow() - EXPIRY_TOLERANCE_MS) {
				error = t('apv.changed');
				return;
			}
			await client.decideAgentElevation(tenant.id, shown.id, decision);
			found = { ...current, status: decision };
			toast.success(t(decision === 'approved' ? 'apv.approve.done' : 'apv.reject.done'));
		} catch (failure) {
			error = refusalText(failure);
			if (failure instanceof ApiError && failure.status === 409) {
				found = await client.agentElevation(tenant.id, shown.id).catch(() => found);
				// The API answers one code for decided and run out.
				if (found?.status === 'pending' && found.expiresAt <= serverNow()) {
					error = t('apv.error.expired');
				}
			}
		} finally {
			deciding = null;
			busy = false;
		}
	}
</script>

<Card title={t('apv.agent.title')} description={t('apv.agent.desc', { tenant: tenant.name })}>
	<Form
		novalidate
		onsubmit={(event) => {
			event.preventDefault();
			void show();
		}}
	>
		<TextField
			label={t('apv.agent.id')}
			dir="ltr"
			autocomplete="off"
			error={inputError}
			bind:value={input}
		/>
		<InlineGroup>
			<Button type="submit" loading={reading}>{t('apv.agent.show')}</Button>
		</InlineGroup>
	</Form>
	{#if error}<Callout tone="danger" live>{error}</Callout>{/if}
	{#if found}
		<DetailList ruled>
			<DetailItem label={t('apv.f.action')}>{found.title} <code>{found.tool}</code></DetailItem>
			<DetailItem label={t('apv.agent.summary')}>{found.summary}</DetailItem>
			<DetailItem label={t('apv.agent.risk')}>{riskName(found.risk)}</DetailItem>
			<DetailItem label={t('apv.agent.client')}><code>{found.clientId}</code></DetailItem>
			<DetailItem label={t('apv.col.expires')}><DateTime value={found.expiresAt} /></DetailItem>
			<DetailItem label={t('apv.filter.state')}>
				<Badge tone={status === 'pending' ? 'warning' : 'neutral'}>
					{hasMessage(statusKey) ? t(statusKey) : status}
				</Badge>
			</DetailItem>
		</DetailList>
		{#if open}
			{#if status === 'expired'}<Callout tone="warning">{t('apv.maybeExpired')}</Callout>{/if}
			<Callout tone="warning">{t('apv.agent.unseen')}</Callout>
			<InlineGroup>
				<Button variant="primary" onclick={() => (deciding = 'approved')}>{t('apv.approve')}</Button
				>
				<Button onclick={() => (deciding = 'denied')}>{t('apv.reject')}</Button>
			</InlineGroup>
		{/if}
	{/if}
</Card>

<ConfirmDialog
	open={deciding !== null}
	title={t(deciding === 'denied' ? 'apv.agent.reject.title' : 'apv.agent.approve.title', {
		name: found?.title ?? ''
	})}
	body={deciding === 'denied'
		? t('apv.agent.reject.body')
		: `${found?.summary ?? ''} — ${t('apv.effect.agent_mcp')}`}
	confirmLabel={t(deciding === 'denied' ? 'apv.reject' : 'apv.approve')}
	tone={deciding === 'denied' ? 'danger' : 'default'}
	{busy}
	onconfirm={decide}
	oncancel={() => (deciding = null)}
/>

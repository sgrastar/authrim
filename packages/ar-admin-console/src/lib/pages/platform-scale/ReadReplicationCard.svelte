<script lang="ts">
	import { ApiError, ReleasePausedError } from '#lib/api/api-error.js';
	import type {
		PlatformReplicationClient,
		ReplicationState,
		ReplicationStatus
	} from '#lib/api/platform-replication.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import ConfirmDialog from '#lib/ui/patterns/ConfirmDialog.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import Toggle from '#lib/ui/primitives/Toggle.svelte';

	/**
	 * D1 read replication for the whole environment. Hidden when the admin may not read it, and
	 * read again every few seconds while a change is being applied.
	 */
	interface Props {
		client: PlatformReplicationClient;
		write: boolean;
	}

	let { client, write }: Props = $props();

	const POLL_MS = 3000;
	const tones = {
		off: 'neutral',
		on: 'success',
		updating: 'info',
		attention_required: 'warning'
	} as const satisfies Record<ReplicationState, string>;

	let visible = $state(false);
	let status = $state<ReplicationStatus | null>(null);
	let problem = $state<'load' | 'update' | 'paused' | null>(null);
	let busy = $state(false);
	/** The change waiting for a confirmation. */
	let asking = $state<{ enabled: boolean; retry: boolean } | null>(null);
	/** What the switch shows: what is wanted, until the admin moves it. */
	let shown = $derived(status?.desiredEnabled ?? false);

	let generation = 0;
	let destroyed = false;
	let timer: ReturnType<typeof setTimeout> | undefined;

	function show(next: ReplicationStatus): void {
		status = next;
		if (next.state === 'updating') timer = setTimeout(() => void load(), POLL_MS);
	}

	async function load(): Promise<void> {
		clearTimeout(timer);
		const mine = ++generation;
		try {
			const read = await client.status();
			if (mine !== generation) return;
			visible = true;
			problem = null;
			show(read);
		} catch (failure) {
			if (mine !== generation) return;
			if (failure instanceof ApiError && failure.forbidden) {
				visible = false;
				status = null;
				return;
			}
			visible = true;
			problem = 'load';
		}
	}

	$effect(() => {
		destroyed = false;
		void load();
		return () => {
			destroyed = true;
			generation++;
			clearTimeout(timer);
		};
	});

	async function confirm(): Promise<void> {
		const change = asking;
		if (!change) return;
		clearTimeout(timer);
		const mine = ++generation;
		busy = true;
		try {
			const next = await client.setEnabled(change.enabled);
			if (mine !== generation) return;
			problem = null;
			show(next);
		} catch (failure) {
			if (mine !== generation) return;
			// The change may have been taken all the same: show what is in force now.
			await load();
			if (!destroyed) problem = failure instanceof ReleasePausedError ? 'paused' : 'update';
		} finally {
			busy = false;
			asking = null;
		}
	}

	const dialog = $derived.by(() => {
		if (asking?.retry) return 'retry';
		return asking?.enabled ? 'enable' : 'disable';
	});
</script>

{#if visible}
	<Card title={t('pso.replication.title')} description={t('pso.replication.about')}>
		<div class="stack">
			{#if status}
				<div class="row">
					<div class="state" role="status">
						<Badge tone={tones[status.state]} dot>{t(`pso.replication.${status.state}`)}</Badge>
						{#if status.targetCount > 0}
							<span class="progress">
								{t('pso.replication.progress', {
									done: status.convergedTargetCount,
									total: status.targetCount
								})}
							</span>
						{/if}
					</div>
					<div class="controls">
						{#if write && status.state === 'attention_required'}
							<Button
								disabled={busy}
								onclick={() => (asking = { enabled: status?.desiredEnabled ?? false, retry: true })}
							>
								{t('pso.replication.retry')}
							</Button>
						{/if}
						<Toggle
							label={t('pso.replication.toggle')}
							bind:checked={shown}
							disabled={!write || busy || status.state === 'updating'}
							onchange={(next) => {
								// The switch moves once the change has been accepted.
								shown = !next;
								asking = { enabled: next, retry: false };
							}}
						/>
					</div>
				</div>
			{/if}
			{#if problem}
				<Callout tone="danger" live>{t(`pso.replication.err.${problem}`)}</Callout>
				{#if problem === 'load'}
					<div><Button onclick={() => void load()}>{t('pso.reload')}</Button></div>
				{/if}
			{/if}
		</div>
	</Card>
{/if}

<ConfirmDialog
	open={asking !== null}
	title={t(`pso.replication.${dialog}.title`)}
	body={t(`pso.replication.${dialog}.body`)}
	confirmLabel={t(`pso.replication.${dialog}.confirm`)}
	{busy}
	onconfirm={() => void confirm()}
	oncancel={() => (asking = null)}
/>

<style>
	.stack {
		display: grid;
		gap: var(--space-related);
	}

	.row,
	.state,
	.controls {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--space-grid);
	}

	.row {
		justify-content: space-between;
	}

	.progress {
		font-size: var(--fs-label);
		color: var(--text-secondary);
	}
</style>

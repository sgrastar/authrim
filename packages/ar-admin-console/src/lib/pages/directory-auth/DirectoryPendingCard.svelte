<script lang="ts">
	import { untrack } from 'svelte';
	import {
		PENDING_LIMIT,
		type DirectoryAuthClient,
		type DirectoryConnector,
		type DirectoryPendingUser
	} from '#lib/api/directory-auth.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import CellText from '#lib/ui/patterns/CellText.svelte';
	import DataTable from '#lib/ui/patterns/DataTable.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import FormDialog from '#lib/ui/patterns/FormDialog.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import TextArea from '#lib/ui/primitives/TextArea.svelte';
	import TextField from '#lib/ui/primitives/TextField.svelte';
	import DateTime from '#lib/ui/time/DateTime.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import { directoryRefusal } from './directory-auth-model';

	/**
	 * People the directory accepted who have no linked Authrim user. Linking one to a user lets
	 * them sign in; rejecting is final. The API also takes "approve", but a sign-in does nothing
	 * with it and an approved entry can no longer be linked, so it is not offered.
	 */
	interface Props {
		client: DirectoryAuthClient;
		connectors: readonly DirectoryConnector[];
		canDecide: boolean;
	}

	let { client, connectors, canDecide }: Props = $props();

	let users = $state.raw<DirectoryPendingUser[]>([]);
	let phase = $state<'loading' | 'ready' | 'failed'>('loading');
	let deciding = $state.raw<{ user: DirectoryPendingUser; action: 'link' | 'reject' } | null>(null);
	let userId = $state('');
	let reason = $state('');
	let busy = $state(false);
	let error = $state('');
	let userIdError = $state('');
	/** Which read is the latest: an older answer is dropped. */
	let generation = 0;

	const names = $derived(new Map(connectors.map((c) => [c.connector_id, c.id])));

	async function load() {
		const mine = ++generation;
		phase = 'loading';
		try {
			const next = await client.pendingUsers();
			if (mine !== generation) return;
			users = next;
			phase = 'ready';
		} catch {
			if (mine === generation) phase = 'failed';
		}
	}

	$effect(() => untrack(() => void load()));

	function open(user: DirectoryPendingUser, action: 'link' | 'reject') {
		userId = reason = error = userIdError = '';
		deciding = { user, action };
	}

	async function decide() {
		if (!deciding) return;
		const { user, action } = deciding;
		error = '';
		userIdError = action === 'link' && !userId.trim() ? t('da.link.userIdRequired') : '';
		if (userIdError) return;
		busy = true;
		try {
			if (action === 'link') await client.linkPending(user.id, userId);
			else await client.rejectPending(user.id, reason);
			deciding = null;
			toast.success(
				t(action === 'link' ? 'da.toast.linked' : 'da.toast.rejected', {
					name: user.loginIdentifier
				})
			);
			await load();
		} catch (failure) {
			error = directoryRefusal(failure, t);
		} finally {
			busy = false;
		}
	}

	const columns = $derived([
		{ key: 'user', label: t('da.col.user') },
		{ key: 'connector', label: t('da.col.connector'), width: '18%' },
		{ key: 'first', label: t('da.col.first'), width: '18%' },
		{ key: 'last', label: t('da.col.last'), width: '18%' },
		...(canDecide
			? [{ key: 'actions', label: t('da.col.actions'), width: '22%', hideLabel: true }]
			: [])
	]);
</script>

<Card title={t('da.pending.title')} info={t('da.pending.info')} flush>
	{#snippet actions()}
		<Button size="sm" icon="reset" disabled={phase === 'loading'} onclick={() => void load()}
			>{t('da.pending.refresh')}</Button
		>
	{/snippet}
	{#if phase === 'loading'}
		<LoadingState label={t('common.loading')} />
	{:else if phase === 'failed'}
		<EmptyState icon="warningCircle" title={t('da.pending.failed')}>
			{#snippet action()}
				<Button size="sm" onclick={() => void load()}>{t('common.retry')}</Button>
			{/snippet}
		</EmptyState>
	{:else}
		{#if users.length >= PENDING_LIMIT}
			<div class="note"><Callout>{t('da.pending.limited', { count: PENDING_LIMIT })}</Callout></div>
		{/if}
		<DataTable caption={t('da.pending.title')} {columns} rows={users} rowKey={(row) => row.id}>
			{#snippet cell(row, column)}
				{#if column.key === 'user'}
					<CellText title={row.loginIdentifier} description={row.directorySubject} />
				{:else if column.key === 'connector'}
					{names.get(row.connectorId) ?? row.connectorId}
				{:else if column.key === 'first'}
					<DateTime value={row.createdAt} stacked />
				{:else if column.key === 'last'}
					<DateTime value={row.updatedAt} stacked />
				{:else}
					<span class="actions">
						<Button
							size="sm"
							aria-label={t('da.link.named', { name: row.loginIdentifier })}
							onclick={() => open(row, 'link')}>{t('da.link')}</Button
						>
						<Button
							size="sm"
							variant="danger"
							aria-label={t('da.reject.named', { name: row.loginIdentifier })}
							onclick={() => open(row, 'reject')}>{t('da.reject')}</Button
						>
					</span>
				{/if}
			{/snippet}
			{#snippet empty()}
				<EmptyState icon="users" title={t('da.pending.empty')} />
			{/snippet}
		</DataTable>
	{/if}
</Card>

{#if deciding}
	{@const linking = deciding.action === 'link'}
	<FormDialog
		open
		title={t(linking ? 'da.link.title' : 'da.reject.title', {
			name: deciding.user.loginIdentifier
		})}
		description={t(linking ? 'da.link.body' : 'da.reject.body')}
		submitLabel={t(linking ? 'da.link' : 'da.reject')}
		{busy}
		{error}
		onsubmit={() => void decide()}
		oncancel={() => (deciding = null)}
	>
		{#if linking}
			<TextField
				label={t('da.link.userId')}
				hint={t('da.link.userIdHint')}
				maxlength={256}
				spellcheck="false"
				autocomplete="off"
				error={userIdError}
				bind:value={userId}
			/>
		{:else}
			<TextArea label={t('da.reject.reason')} rows={3} maxlength={1000} bind:value={reason} />
		{/if}
	</FormDialog>
{/if}

<style>
	.note {
		padding: var(--tile-pad);
	}

	.actions {
		display: flex;
		flex-wrap: wrap;
		gap: 6px;
		justify-content: flex-end;
	}
</style>

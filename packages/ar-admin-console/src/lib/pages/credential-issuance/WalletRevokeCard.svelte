<script lang="ts">
	import { untrack } from 'svelte';
	import type { CredentialIssuanceAccess } from '#lib/access/access.js';
	import type {
		CredentialIssuanceClient,
		IssuedWallet,
		WalletRevocation
	} from '#lib/api/credential-issuance.js';
	import { ApiError } from '#lib/api/api-error.js';
	import { i18n, t, type MessageKey } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import ConfirmDialog from '#lib/ui/patterns/ConfirmDialog.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import SelectRow from '#lib/ui/patterns/SelectRow.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import { failureKey, formatCount, isForbidden } from './credential-issuance-model';

	/**
	 * Bulk revoke of Settings → Credential issuance: pick a wallet type (with how many credentials
	 * it holds), confirm the count, and the revocation is queued. A worker revokes within minutes
	 * and nothing can undo it, so the dialog says so, and the page afterwards says it is queued
	 * (not done).
	 */
	interface Props {
		client: CredentialIssuanceClient;
		access: CredentialIssuanceAccess;
	}

	let { client, access }: Props = $props();

	let phase = $state<'loading' | 'ready' | 'forbidden' | 'failed'>('loading');
	let wallets = $state<IssuedWallet[]>([]);
	/** When the list was made: the revocation is confirmed against it and bound to that time. */
	let asOf = $state('');
	let clientId = $state('');
	let confirming = $state(false);
	let revoking = $state(false);
	let queued = $state<WalletRevocation | null>(null);
	let failure = $state<MessageKey | null>(null);

	async function load() {
		try {
			const listing = await client.listWallets();
			wallets = listing.wallets;
			asOf = listing.asOf;
			if (!wallets.some((wallet) => wallet.clientId === clientId)) clientId = '';
			phase = 'ready';
		} catch (error) {
			phase = isForbidden(error) ? 'forbidden' : 'failed';
		}
	}

	$effect(() => {
		untrack(() => void load());
	});

	const selected = $derived(wallets.find((wallet) => wallet.clientId === clientId) ?? null);
	const countText = $derived(selected ? formatCount(selected.credentialCount, i18n.locale) : '');

	async function revoke() {
		if (!selected || revoking) return;
		revoking = true;
		failure = null;
		queued = null;
		try {
			queued = await client.revokeByWallet(selected.clientId, asOf);
			clientId = '';
		} catch (error) {
			// A base time that expired (or a wallet that is gone): read the list again, and the admin
			// confirms again against the fresh count.
			failure =
				error instanceof ApiError && error.status === 400 ? 'ci.rv.err.expired' : failureKey(error);
			await load();
		} finally {
			revoking = false;
			confirming = false;
		}
	}
</script>

<Card title={t('ci.rv.title')} description={t('ci.rv.desc')} tone="warning">
	{#if phase === 'loading'}
		<LoadingState label={t('common.loading')} />
	{:else if phase === 'forbidden'}
		<EmptyState icon="lock" title={t('ci.noAccess')} />
	{:else if phase === 'failed'}
		<EmptyState icon="warningCircle" title={t('ci.loadFailed')}>
			{#snippet action()}
				<Button size="sm" onclick={() => load()}>{t('common.retry')}</Button>
			{/snippet}
		</EmptyState>
	{:else}
		{#if queued}
			<Callout tone="info" live>
				{t('ci.rv.queued', { count: formatCount(queued.credentialCount, i18n.locale) })}
			</Callout>
		{/if}
		{#if failure}<Callout tone="warning" live>{t(failure)}</Callout>{/if}
		{#if wallets.length === 0}
			<p class="empty">{t('ci.rv.empty')}</p>
		{:else}
			<SelectRow
				label={t('ci.rv.wallet.label')}
				placeholder={t('ci.rv.wallet.placeholder')}
				disabled={!access.write || revoking}
				options={wallets.map((wallet) => ({
					value: wallet.clientId,
					label: t('ci.rv.option', {
						clientId: wallet.clientId,
						count: formatCount(wallet.credentialCount, i18n.locale)
					})
				}))}
				bind:value={clientId}
			/>
		{/if}
	{/if}
	{#snippet footer()}
		{#if phase === 'ready' && access.write && wallets.length > 0}
			<Button
				variant="danger"
				disabled={!selected || selected.credentialCount === 0}
				onclick={() => (confirming = true)}
			>
				{t('ci.rv.button')}
			</Button>
		{/if}
	{/snippet}
</Card>

<ConfirmDialog
	open={confirming && selected !== null}
	tone="danger"
	title={t('ci.rv.confirm.title', { clientId: selected?.clientId ?? '' })}
	body={t('ci.rv.confirm.body', { count: countText })}
	confirmLabel={t('ci.rv.confirm.button', { count: countText })}
	busy={revoking}
	onconfirm={() => void revoke()}
	oncancel={() => (confirming = false)}
/>

<style>
	.empty {
		margin: 0;
		color: var(--text-secondary);
		font-size: var(--fs-body);
	}
</style>

<script lang="ts">
	import { goto } from '$app/navigation';
	import { onDestroy, untrack } from 'svelte';
	import {
		walletCredentialErrorKey,
		type WalletCredentialManager,
		type WalletCredentialsClient
	} from '#lib/api/wallet-credentials.js';
	import type { WalletRefusalClient } from '#lib/api/wallet-refusals.js';
	import { HaipOfferFlow } from '#lib/keyring/haip-offer-flow.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import BackLink from '#lib/ui/primitives/BackLink.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import KeyringCredentials from './KeyringCredentials.svelte';
	import WalletRefusals from './WalletRefusals.svelte';

	/**
	 * Account → Authrim Keyring: issue the signed-in administrator's credential to a HAIP wallet.
	 * The only way to get the admin credential from this page is the HAIP flow: the admin opens the
	 * wallet on the phone they are using (or scans a QR code with another phone). That offer holds no
	 * secret and needs no transaction code. Where the tenant has no allowlisted HAIP wallet, the page
	 * says so. Below, the admin's credentials are listed and can be revoked. Under the HAIP card, an
	 * admin who may read it finds the record of wallets the tenant refused (closed until opened).
	 * Pre-authorized offers (QR + transaction code) no longer exist.
	 */
	interface Props {
		client: WalletCredentialsClient & WalletCredentialManager;
		/** The refused-wallet record; without it the section is not offered. */
		refusals?: WalletRefusalClient;
		/** Where the sign-in page returns to (this page). */
		returnPath?: string;
	}

	let { client, refusals, returnPath = '/admin/me/keyring' }: Props = $props();

	// Props are read once: the flow is built for one client.
	// svelte-ignore state_referenced_locally
	const haip = new HaipOfferFlow({ client });

	const showHaip = $derived(haip.supported && haip.phase !== 'notConfigured');
	const showHaipNotConfigured = $derived(haip.supported && haip.phase === 'notConfigured');
	let haipQrDataUrl = $state('');
	const HAIP_LIST_REFRESH_INTERVAL_MS = 10_000;
	const HAIP_LIST_REFRESH_WINDOW_MS = 10 * 60_000;

	// Bumped when the list should be read again.
	let credentialsRefresh = $state(0);

	// The QR library is only needed while a QR is on screen, so it is loaded on demand.
	$effect(() => {
		const offer = haip.credentialOffer;
		if (!offer) {
			haipQrDataUrl = '';
			return;
		}
		import('qrcode')
			.then(({ toDataURL }) =>
				toDataURL(offer, { margin: 2, width: 240, errorCorrectionLevel: 'M' })
			)
			.then((value) => {
				if (haip.credentialOffer === offer) haipQrDataUrl = value;
			})
			.catch(() => {
				if (haip.credentialOffer === offer) haipQrDataUrl = '';
			});
	});

	// Read the list again when the tab comes back to the front.
	$effect(() => {
		const sync = () => {
			const visible = document.visibilityState !== 'hidden';
			if (visible && haip.phase === 'ready') untrack(() => (credentialsRefresh += 1));
		};
		sync();
		document.addEventListener('visibilitychange', sync);
		return () => document.removeEventListener('visibilitychange', sync);
	});

	// The page cannot see a HAIP wallet finish (the QR code may be scanned by another phone while
	// this tab stays in front), so the list is read again now and then while the offer is shown.
	$effect(() => {
		if (haip.phase !== 'ready') return;
		const startedAt = Date.now();
		const timer = setInterval(() => {
			if (Date.now() - startedAt > HAIP_LIST_REFRESH_WINDOW_MS) {
				clearInterval(timer);
				return;
			}
			if (document.visibilityState !== 'hidden') credentialsRefresh += 1;
		}, HAIP_LIST_REFRESH_INTERVAL_MS);
		return () => clearInterval(timer);
	});

	onDestroy(() => {
		haip.reset();
	});

	/** Spoken when the step changes (never the offer itself). Refusals are in live callouts. */
	const announcement = $derived(
		haip.phase === 'creating'
			? t('keyring.haip.creating')
			: haip.phase === 'ready'
				? t('keyring.haip.ready.title')
				: ''
	);

	function signInAgain() {
		void goto(`/admin/login?return_to=${encodeURIComponent(returnPath)}`);
	}
</script>

<svelte:head>
	<title>{t('keyring.page.title')} — {t('app.brand')}</title>
</svelte:head>

<Page>
	<PageHeader title={t('keyring.page.title')} description={t('keyring.page.desc')}>
		{#snippet back()}
			<BackLink href="/admin/me">{t('keyring.back')}</BackLink>
		{/snippet}
	</PageHeader>

	<div class="sr-only" role="status" aria-live="polite">{announcement}</div>

	{#if showHaip}
		<Card title={t('keyring.haip.title')} description={t('keyring.haip.body')}>
			{#if haip.phase === 'creating'}
				<LoadingState label={t('keyring.haip.creating')} />
			{:else if haip.phase === 'ready'}
				<div class="keyring">
					<Button variant="primary" href={haip.credentialOffer}>
						{t('keyring.haip.open')}
					</Button>
					<p class="keyring__note">{t('keyring.haip.signInNote')}</p>
					<p class="keyring__label">{t('keyring.haip.qrLabel')}</p>
					<div class="keyring__qr">
						{#if haipQrDataUrl}
							<img src={haipQrDataUrl} width="240" height="240" alt={t('keyring.haip.qr.alt')} />
						{:else}
							<LoadingState label={t('keyring.creating')} />
						{/if}
					</div>
				</div>
			{:else}
				{#if haip.phase === 'error'}
					<Callout tone="danger" live>{t(walletCredentialErrorKey(haip.error))}</Callout>
				{/if}
				<p class="keyring__note">{t('keyring.haip.signInNote')}</p>
			{/if}
			{#if refusals}
				<WalletRefusals client={refusals} />
			{/if}
			{#snippet footer()}
				{#if haip.phase === 'idle'}
					<Button onclick={() => haip.start()}>{t('keyring.haip.button')}</Button>
				{:else if haip.phase === 'error'}
					{#if haip.needsFreshAuth}
						<Button variant="primary" onclick={signInAgain}>{t('keyring.reauth.button')}</Button>
					{:else}
						<Button onclick={() => haip.start()}>{t('keyring.haip.retry')}</Button>
					{/if}
				{:else if haip.phase === 'ready'}
					<Button size="sm" onclick={() => haip.start()}>{t('keyring.haip.refresh')}</Button>
				{/if}
			{/snippet}
		</Card>
	{:else if showHaipNotConfigured}
		<Card title={t('keyring.haip.title')} description={t('keyring.haip.body')}>
			<Callout tone="info" live>{t('keyring.haip.notConfigured')}</Callout>
			<!-- Here most of all: what a refused wallet sent is what the allowlist entry needs. -->
			{#if refusals}
				<WalletRefusals client={refusals} />
			{/if}
		</Card>
	{/if}

	<KeyringCredentials {client} {returnPath} refreshKey={credentialsRefresh} />
</Page>

<style>
	.keyring {
		display: flex;
		flex-direction: column;
		gap: var(--space-related);
		align-items: flex-start;
	}

	.keyring__qr {
		display: grid;
		place-items: center;
		min-width: 240px;
		min-height: 240px;
		border: 1px solid var(--border);
		border-radius: var(--radius-md);
	}

	.keyring__qr img {
		display: block;
		border-radius: var(--radius-md);
	}

	.keyring__label,
	.keyring__note {
		margin: 0;
		color: var(--text-secondary);
		font-size: var(--fs-body);
	}
</style>

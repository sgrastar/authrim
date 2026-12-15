<script lang="ts">
	import { goto } from '$app/navigation';
	import { onDestroy, untrack } from 'svelte';
	import {
		walletCredentialErrorKey,
		type WalletCredentialManager,
		type WalletCredentialsClient
	} from '#lib/api/wallet-credentials.js';
	import type { WalletRefusalClient } from '#lib/api/wallet-refusals.js';
	import { groupTransactionCode } from '#lib/keyring/confirmation-code.js';
	import { HaipOfferFlow } from '#lib/keyring/haip-offer-flow.svelte.js';
	import { KeyringFlow } from '#lib/keyring/keyring-flow.svelte.js';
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
	 * Account → Authrim Keyring: issue the signed-in administrator's credential to the Keyring
	 * app. Step 1 shows only the QR code; the transaction code appears once the app has fetched
	 * the offer (so one photo of the screen is not enough); after issuance the admin compares a
	 * key confirmation code with the one Keyring shows. Below, the admin's credentials are listed
	 * and can be revoked. Where the tenant has a HAIP wallet, the admin can instead open the wallet
	 * on the phone they are using (or scan a QR code with another phone): that offer holds no secret
	 * and needs no transaction code. Under that card, an admin who may read it finds the record of
	 * wallets the tenant refused (closed until opened).
	 */
	interface Props {
		client: WalletCredentialsClient & WalletCredentialManager;
		/** The refused-wallet record; without it the section is not offered. */
		refusals?: WalletRefusalClient;
		/** Where the sign-in page returns to (this page). */
		returnPath?: string;
		/** Clock for the countdown (tests, Storybook). */
		now?: () => number;
	}

	let { client, refusals, returnPath = '/admin/me/keyring', now }: Props = $props();

	// Props are read once: the flow is built for one client and one clock.
	// svelte-ignore state_referenced_locally
	const flow = new KeyringFlow({ client, now });
	// svelte-ignore state_referenced_locally
	const haip = new HaipOfferFlow({ client });

	function startKeyring() {
		haip.reset();
		void flow.start();
	}

	// The HAIP card is only offered while no Keyring offer is under way.
	const showHaip = $derived(
		haip.supported &&
			(flow.phase === 'idle' || flow.phase === 'issued' || flow.phase === 'ended') &&
			haip.phase !== 'notConfigured'
	);
	const showHaipNotConfigured = $derived(haip.supported && haip.phase === 'notConfigured');
	let haipQrDataUrl = $state('');
	const HAIP_LIST_REFRESH_INTERVAL_MS = 10_000;
	const HAIP_LIST_REFRESH_WINDOW_MS = 10 * 60_000;

	let qrDataUrl = $state('');
	// Bumped when a credential has just been issued, so the list below is read again.
	let credentialsRefresh = $state(0);
	$effect(() => {
		if (flow.phase === 'issued') untrack(() => (credentialsRefresh += 1));
	});

	// The QR library is only needed while a QR is on screen, so it is loaded on demand.
	$effect(() => {
		const offer = flow.credentialOffer;
		if (!offer) {
			qrDataUrl = '';
			return;
		}
		import('qrcode')
			.then(({ toDataURL }) =>
				toDataURL(offer, { margin: 2, width: 240, errorCorrectionLevel: 'M' })
			)
			.then((value) => {
				if (flow.credentialOffer === offer) qrDataUrl = value;
			})
			.catch(() => {
				if (flow.credentialOffer === offer) qrDataUrl = '';
			});
	});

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

	// No status checks while the tab is hidden.
	$effect(() => {
		const sync = () => {
			const visible = document.visibilityState !== 'hidden';
			flow.setVisible(visible);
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
		flow.destroy();
		haip.reset();
	});

	const countdown = $derived.by(() => {
		const total = Math.ceil(flow.remainingMs / 1000);
		const minutes = Math.floor(total / 60);
		const seconds = total % 60;
		return `${minutes}:${String(seconds).padStart(2, '0')}`;
	});

	const spaced = (value: string) =>
		value
			.replace(/[^A-Za-z0-9]/g, '')
			.split('')
			.join(' ');

	const endTitle = $derived(
		flow.endReason === 'locked'
			? t('keyring.ended.locked')
			: flow.endReason === 'expired'
				? t('keyring.ended.expired')
				: t('keyring.ended.failed')
	);
	const endBody = $derived(
		flow.endReason === 'locked'
			? t('keyring.ended.lockedBody')
			: flow.endReason === 'expired'
				? t('keyring.ended.expiredBody')
				: t('keyring.ended.failedBody')
	);

	/** Spoken when the step changes (never the codes themselves). */
	const announcement = $derived.by(() => {
		// The HAIP card can be used after a Keyring offer has finished: what was started last speaks.
		// Its refusals are in live callouts of their own.
		if (haip.phase === 'creating') return t('keyring.haip.creating');
		if (haip.phase === 'ready') return t('keyring.haip.ready.title');
		switch (flow.phase) {
			case 'creating':
				return t('keyring.creating');
			case 'qr':
				return t('keyring.step1.title');
			case 'code':
				return t('keyring.step2.title');
			case 'issued':
				return t('keyring.issued.title');
			case 'ended':
				return endTitle;
			case 'error':
				return t(walletCredentialErrorKey(flow.error));
			default:
				return '';
		}
	});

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

	{#if flow.phase === 'idle'}
		<Card title={t('keyring.start.title')} description={t('keyring.start.body')}>
			<Button variant="primary" icon="plus" onclick={startKeyring}>
				{t('keyring.start.button')}
			</Button>
		</Card>
	{:else if flow.phase === 'creating'}
		<Card title={t('keyring.start.title')}>
			<LoadingState label={t('keyring.creating')} />
		</Card>
	{:else if flow.phase === 'error'}
		<Card title={t('keyring.start.title')}>
			<Callout tone="danger" live>{t(walletCredentialErrorKey(flow.error))}</Callout>
			{#snippet footer()}
				{#if flow.needsFreshAuth}
					<Button variant="primary" onclick={signInAgain}>{t('keyring.reauth.button')}</Button>
				{:else}
					<Button onclick={() => flow.start()}>{t('keyring.again')}</Button>
				{/if}
			{/snippet}
		</Card>
	{:else if flow.phase === 'qr'}
		<Card title={t('keyring.step1.title')} description={t('keyring.step1.body')}>
			<div class="keyring">
				<div class="keyring__qr">
					{#if qrDataUrl}
						<img src={qrDataUrl} width="240" height="240" alt={t('keyring.qr.alt')} />
					{:else}
						<LoadingState label={t('keyring.creating')} />
					{/if}
				</div>
				<p class="keyring__countdown">{t('keyring.expiresIn', { time: countdown })}</p>
			</div>
			{#snippet footer()}
				<Button size="sm" onclick={() => flow.start()}>{t('keyring.again')}</Button>
			{/snippet}
		</Card>
	{:else if flow.phase === 'code'}
		<Card title={t('keyring.step2.title')} description={t('keyring.step2.body')}>
			<div class="keyring">
				<p class="keyring__label" id="keyring-code-label">{t('keyring.code.label')}</p>
				<p class="keyring__code" aria-labelledby="keyring-code-label">
					<span aria-hidden="true">{groupTransactionCode(flow.transactionCode)}</span>
					<span class="sr-only">{spaced(flow.transactionCode)}</span>
				</p>
				<p class="keyring__countdown">{t('keyring.expiresIn', { time: countdown })}</p>
			</div>
			{#snippet footer()}
				<Button size="sm" onclick={() => flow.start()}>{t('keyring.again')}</Button>
			{/snippet}
		</Card>
	{:else if flow.phase === 'issued'}
		<Card title={t('keyring.issued.title')} description={t('keyring.issued.body')}>
			<div class="keyring">
				{#if flow.confirmationCode}
					<p class="keyring__label" id="keyring-confirm-label">{t('keyring.confirm.label')}</p>
					<p class="keyring__code" aria-labelledby="keyring-confirm-label">
						<span aria-hidden="true">{flow.confirmationCode}</span>
						<span class="sr-only">{spaced(flow.confirmationCode)}</span>
					</p>
					<p class="keyring__note">{t('keyring.confirm.check')}</p>
					<Callout tone="warning">{t('keyring.confirm.mismatch')}</Callout>
					<p class="keyring__note">{t('keyring.issued.factorNote')}</p>
				{:else}
					<Callout tone="warning">{t('keyring.confirm.mismatch')}</Callout>
				{/if}
			</div>
		</Card>
	{:else}
		<Card title={endTitle}>
			<Callout tone="warning" live>{endBody}</Callout>
			{#snippet footer()}
				<Button variant="primary" onclick={() => flow.start()}>{t('keyring.again')}</Button>
			{/snippet}
		</Card>
	{/if}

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
	.keyring__note,
	.keyring__countdown {
		margin: 0;
		color: var(--text-secondary);
		font-size: var(--fs-body);
	}

	.keyring__countdown {
		color: var(--text-muted);
		font-size: var(--fs-caption);
		font-variant-numeric: tabular-nums;
	}

	.keyring__code {
		margin: 0;
		color: var(--text-primary);
		font-family: var(--font-mono);
		font-size: var(--fs-page-title);
		font-weight: var(--fw-semibold);
		letter-spacing: 0.12em;
		direction: ltr;
	}
</style>

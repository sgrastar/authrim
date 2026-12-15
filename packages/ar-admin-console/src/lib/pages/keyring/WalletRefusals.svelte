<script lang="ts">
	import { onDestroy } from 'svelte';
	import { walletRefusalLogExport, type WalletRefusalClient } from '#lib/api/wallet-refusals.js';
	import { WalletRefusalLogState } from '#lib/keyring/wallet-refusal-log.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import DetailItem from '#lib/ui/patterns/DetailItem.svelte';
	import DetailList from '#lib/ui/patterns/DetailList.svelte';
	import Disclosure from '#lib/ui/patterns/Disclosure.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import CopyButton from '#lib/ui/primitives/CopyButton.svelte';
	import DateTime from '#lib/ui/time/DateTime.svelte';

	/**
	 * "A wallet was refused?" — a closed section under the HAIP card for the administrator who is
	 * adding a wallet type to the allowlist. It records, for ten minutes at a time, what refused
	 * wallets said about themselves (client id, redirect URI, the certificates of the attestation)
	 * and lets that be copied or downloaded. Not rendered for an admin who may not read it; an
	 * admin who may read but not change settings sees the record without the buttons that change it.
	 *
	 * Everything shown comes from unauthenticated requests: it is rendered as text only.
	 */
	interface Props {
		client: WalletRefusalClient;
	}

	let { client }: Props = $props();

	// The prop is read once: the state is built for one client.
	// svelte-ignore state_referenced_locally
	const record = new WalletRefusalLogState({ client });
	let open = $state(false);
	const REFRESH_INTERVAL_MS = 5_000;

	void record.load();
	onDestroy(() => record.destroy());

	// While the server says a window is open, and the section is, new refusals appear by
	// themselves: one read every few seconds, each scheduled after the one before it answered.
	// The read after the window ended is the one that says so. If no answer says so (requests
	// fail), reading stops a little after the end by this page's clock; the pause between reads
	// never depends on that clock, which may be wrong.
	const END_GRACE_MS = 60_000;
	let tick = $state(0);
	// Reading was given up without an answer that the window ended: what is shown may be old.
	let stale = $state(false);
	async function act(action: () => Promise<void>) {
		await action();
		// Only an answer says what the state is; a failed read leaves it unknown.
		if (!record.failed) stale = false;
	}
	$effect(() => {
		void tick;
		if (!open || !record.available || !record.log.capturing) return;
		const until = record.log.captureUntil;
		const timer = setTimeout(async () => {
			if (document.visibilityState !== 'hidden') await record.poll();
			if (Date.now() < until + END_GRACE_MS) tick += 1;
			else if (record.log.capturing) stale = true;
		}, REFRESH_INTERVAL_MS);
		return () => clearTimeout(timer);
	});

	const exported = () => walletRefusalLogExport(record.log);

	function download() {
		const url = URL.createObjectURL(new Blob([exported()], { type: 'application/json' }));
		const link = document.createElement('a');
		link.href = url;
		link.download = 'wallet-refusals.json';
		link.click();
		URL.revokeObjectURL(url);
	}

	const fingerprint = (sha256: string) => sha256.replace(/(.{4})(?=.)/g, '$1 ');
</script>

{#if record.available}
	<Disclosure
		title={t('keyring.refusals.title')}
		description={t('keyring.refusals.desc')}
		bind:open
	>
		<div class="refusals">
			{#if record.failed}
				<Callout tone="danger" live>{t('keyring.refusals.failed')}</Callout>
			{/if}
			{#if stale && record.log.capturing}
				<p class="refusals__note" role="status">{t('keyring.refusals.stale')}</p>
			{:else if record.log.capturing}
				<p class="refusals__note" role="status">
					{t('keyring.refusals.capturing')}
					<DateTime value={record.log.captureUntil} style="time" />
				</p>
			{:else}
				<p class="refusals__note">
					{record.log.canManage ? t('keyring.refusals.idle') : t('keyring.refusals.idleReadOnly')}
				</p>
			{/if}
			<div class="refusals__actions">
				{#if record.log.canManage}
					<Button
						size="sm"
						loading={record.working}
						onclick={() => act(() => record.startCapture())}
					>
						{record.log.capturing ? t('keyring.refusals.restart') : t('keyring.refusals.start')}
					</Button>
				{/if}
				<Button size="sm" variant="ghost" onclick={() => act(() => record.refresh())}>
					{t('keyring.refusals.refresh')}
				</Button>
				<!-- Also while nothing has been recorded yet: a window opened by mistake can be closed. -->
				{#if record.log.canManage && (record.log.capturing || record.log.items.length > 0)}
					<Button size="sm" variant="ghost" onclick={() => act(() => record.clear())}>
						{t('keyring.refusals.clear')}
					</Button>
				{/if}
			</div>

			{#if record.log.items.length === 0}
				<p class="refusals__note">{t('keyring.refusals.empty')}</p>
			{:else}
				<p class="refusals__note">{t('keyring.refusals.unverified')}</p>
				<ol class="refusals__list">
					{#each record.log.items as item, index (index)}
						<li class="refusals__item">
							<DetailList size="sm">
								<DetailItem label={t('keyring.refusals.field.at')}>
									<DateTime value={item.at} seconds />
								</DetailItem>
								<DetailItem label={t('keyring.refusals.field.reason')}>
									<code>{item.reason}</code>
								</DetailItem>
								<DetailItem label={t('keyring.refusals.field.clientId')}>
									<code>{item.clientId}</code>
								</DetailItem>
								{#if item.redirectUri}
									<DetailItem label={t('keyring.refusals.field.redirectUri')}>
										<code>{item.redirectUri}</code>
									</DetailItem>
								{/if}
								{#if item.attestation?.iss}
									<DetailItem label={t('keyring.refusals.field.issuer')}>
										<code>{item.attestation.iss}</code>
									</DetailItem>
								{/if}
								{#if item.userAgent}
									<DetailItem label={t('keyring.refusals.field.userAgent')}>
										{item.userAgent}
									</DetailItem>
								{/if}
								{#each item.attestation?.certificates ?? [] as certificate, index (certificate.sha256 + index)}
									<DetailItem
										label={t('keyring.refusals.field.certificate', { number: index + 1 })}
									>
										<span class="refusals__certificate">
											<span>
												{certificate.subjectCommonNames.join(', ') ||
													t('keyring.refusals.certificate.unnamed')}
												{#if certificate.selfIssued}
													· {t('keyring.refusals.certificate.selfIssued')}
												{:else if certificate.isCA}
													· {t('keyring.refusals.certificate.ca')}
												{/if}
											</span>
											<code>{fingerprint(certificate.sha256)}</code>
										</span>
									</DetailItem>
								{/each}
							</DetailList>
						</li>
					{/each}
				</ol>
				<div class="refusals__actions">
					<CopyButton text={exported} label={t('keyring.refusals.copy')} />
					<Button size="sm" variant="ghost" onclick={download}>
						{t('keyring.refusals.download')}
					</Button>
				</div>
			{/if}
		</div>
	</Disclosure>
{/if}

<style>
	.refusals {
		display: flex;
		flex-direction: column;
		gap: var(--space-related);
		align-items: flex-start;
	}

	.refusals__note {
		margin: 0;
		color: var(--text-secondary);
		font-size: var(--fs-body);
	}

	.refusals__actions {
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-related);
		align-items: center;
	}

	.refusals__list {
		display: flex;
		flex-direction: column;
		gap: var(--space-related);
		width: 100%;
		margin: 0;
		padding: 0;
		list-style: none;
	}

	.refusals__item {
		padding: var(--space-related);
		border: 1px solid var(--border);
		border-radius: var(--radius-md);
		overflow-wrap: anywhere;
	}

	.refusals__certificate {
		display: flex;
		flex-direction: column;
	}

	code {
		font-family: var(--font-mono);
		font-size: var(--fs-caption);
		direction: ltr;
	}
</style>

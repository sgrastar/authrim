<script lang="ts">
	import { untrack } from 'svelte';
	import type {
		PasskeyEnrolmentLinkClient,
		PasskeyEnrolmentLinkState
	} from '#lib/api/admin-user-passkey-links.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Card from '#lib/ui/patterns/Card.svelte';
	import ConfirmDialog from '#lib/ui/patterns/ConfirmDialog.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import DateTime from '#lib/ui/time/DateTime.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import PasskeyLinkDialog from './PasskeyLinkDialog.svelte';
	import { LINK_STATUS_LABEL, LINK_STATUS_TONE, passkeyLinkErrorKey } from './passkey-link-model';

	/**
	 * The passkey registration link of one user: where the latest one stands, issuing a new one
	 * and revoking one that is waiting. Loads on its own, so a failure here leaves the page alone.
	 * The page leaves this card out for an admin who may not issue links.
	 */
	interface Props {
		client: PasskeyEnrolmentLinkClient;
		userId: string;
		/** The user already has a passkey. */
		hasPasskey: boolean;
	}

	let { client, userId, hasPasskey }: Props = $props();

	let link = $state<PasskeyEnrolmentLinkState | null>(null);
	let phase = $state<'loading' | 'ready' | 'failed'>('loading');
	let issuing = $state(false);
	let revoking = $state(false);
	let busy = $state(false);

	let generation = 0;
	async function load(quiet = false): Promise<void> {
		const mine = ++generation;
		if (!quiet) phase = 'loading';
		try {
			const result = await client.current(userId);
			if (mine !== generation) return;
			link = result;
			phase = 'ready';
		} catch {
			if (mine !== generation) return;
			phase = 'failed';
		}
	}

	$effect(() => {
		void userId;
		untrack(() => void load());
	});

	async function revoke(): Promise<void> {
		busy = true;
		try {
			await client.revoke(userId);
			revoking = false;
			toast.success(t('usr.pl.toast.revoked'));
		} catch (error) {
			revoking = false;
			toast.error(t(passkeyLinkErrorKey(error, 'revoke')));
		} finally {
			busy = false;
		}
		await load(true);
	}

	/** A link past its end counts as expired, even before the API says so. */
	const status = $derived(
		link && link.status === 'issued' && link.expiresAt !== null && link.expiresAt <= Date.now()
			? 'expired'
			: (link?.status ?? null)
	);
</script>

<Card title={t('usr.pl.title')}>
	{#snippet actions()}
		{#if phase === 'ready'}
			{#if status === 'issued'}
				<Button size="sm" onclick={() => (revoking = true)}>{t('usr.pl.revoke')}</Button>
			{/if}
			<Button size="sm" icon="link" onclick={() => (issuing = true)}>{t('usr.pl.issue')}</Button>
		{/if}
	{/snippet}
	<p class="muted">{t('usr.pl.desc')}</p>
	{#if phase === 'loading'}
		<p class="muted" role="status">{t('common.loading')}</p>
	{:else if phase === 'failed'}
		<div class="line">
			<p class="muted">{t('usr.pl.loadFailed')}</p>
			<Button size="sm" onclick={() => load()}>{t('common.retry')}</Button>
		</div>
	{:else}
		<p class="line" data-testid="link-state">
			<span class="muted">{t('usr.pl.status')}</span>
			{#if link && status}
				<Badge tone={LINK_STATUS_TONE[status]} dot>{t(LINK_STATUS_LABEL[status])}</Badge>
				{#if link.expiresAt !== null && (status === 'issued' || status === 'expired')}
					<span class="muted">
						{t(status === 'issued' ? 'usr.pl.validUntil' : 'usr.pl.expiredAt')}
					</span>
					<DateTime value={link.expiresAt} stacked={false} />
				{/if}
			{:else}
				<Badge tone="neutral" dot>{t('usr.pl.s.none')}</Badge>
			{/if}
		</p>
	{/if}
</Card>

<PasskeyLinkDialog
	{client}
	{userId}
	open={issuing}
	{hasPasskey}
	onclose={() => (issuing = false)}
	onissued={() => void load(true)}
/>
<ConfirmDialog
	open={revoking}
	title={t('usr.pl.revoke.title')}
	body={t('usr.pl.revoke.body')}
	confirmLabel={t('usr.pl.revoke')}
	tone="danger"
	{busy}
	onconfirm={revoke}
	oncancel={() => (revoking = false)}
/>

<style>
	.muted {
		margin: 0 0 var(--space-related);
		color: var(--text-muted);
	}

	.line {
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-related);
		align-items: center;
		margin: 0;
	}

	.line .muted {
		margin: 0;
	}
</style>

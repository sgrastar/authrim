<script lang="ts">
	import type {
		IssuedPasskeyEnrolmentLink,
		PasskeyEnrolmentLinkClient
	} from '#lib/api/admin-user-passkey-links.js';
	import { PASSKEY_LINK_REASON_MAX } from '#lib/api/admin-user-passkey-links.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import FormDialog from '#lib/ui/patterns/FormDialog.svelte';
	import Checkbox from '#lib/ui/primitives/Checkbox.svelte';
	import SecretField from '#lib/ui/primitives/SecretField.svelte';
	import TextArea from '#lib/ui/primitives/TextArea.svelte';
	import DateTime from '#lib/ui/time/DateTime.svelte';
	import { passkeyLinkErrorKey, reasonProblem } from './passkey-link-model';

	/**
	 * Issues a passkey registration link. The link comes back once and lives only in this
	 * component: it is shown in a read-only field with a Copy button, and closing the dialog
	 * drops it. Nothing stores it.
	 */
	interface Props {
		client: PasskeyEnrolmentLinkClient;
		userId: string;
		open: boolean;
		/** The user already has a passkey: a link then needs "additional" and a reason. */
		hasPasskey: boolean;
		/** The dialog was closed (the link, if any, is already gone). */
		onclose: () => void;
		/** A link was issued: the state line reads it again. */
		onissued: () => void;
	}

	let { client, userId, open, hasPasskey, onclose, onissued }: Props = $props();

	let additional = $state(false);
	let reason = $state('');
	let reasonError = $state('');
	let formError = $state('');
	let busy = $state(false);
	let link = $state<IssuedPasskeyEnrolmentLink | null>(null);

	// A fresh form each time the dialog opens, and nothing is kept once it closes.
	$effect(() => {
		void open;
		additional = false;
		reason = '';
		reasonError = formError = '';
		busy = false;
		link = null;
	});

	function close(): void {
		link = null;
		reason = '';
		onclose();
	}

	async function submit(): Promise<void> {
		if (link) return close();
		reasonError = formError = '';
		if (additional) {
			const problem = reasonProblem(reason);
			if (problem) {
				reasonError = t(problem);
				return;
			}
		}
		busy = true;
		try {
			link = await client.issue(
				userId,
				additional ? { allowAdditional: true, reason: reason.trim() } : {}
			);
			onissued();
		} catch (error) {
			formError = t(passkeyLinkErrorKey(error, 'issue'));
		} finally {
			busy = false;
		}
	}
</script>

<FormDialog
	{open}
	title={t('usr.pl.issue.title')}
	description={link ? t('usr.pl.done.body') : t('usr.pl.issue.body')}
	submitLabel={link ? t('usr.pl.done.close') : t('usr.pl.issue.submit')}
	submitDisabled={!link && hasPasskey && !additional}
	{busy}
	error={formError}
	hideCancel={link !== null}
	onsubmit={submit}
	oncancel={close}
>
	{#if link}
		<SecretField
			label={t('usr.pl.link')}
			mode="show"
			once
			value={link.url}
			hint={t('usr.pl.link.hint')}
		/>
		<p class="until">
			<span>{t('usr.pl.validUntil')}</span>
			<DateTime value={link.expiresAt} stacked={false} />
		</p>
	{:else if hasPasskey}
		<Checkbox bind:checked={additional}>{t('usr.pl.additional')}</Checkbox>
		{#if additional}
			<TextArea
				label={t('usr.pl.reason')}
				hint={t('usr.pl.reason.hint')}
				rows={3}
				maxlength={PASSKEY_LINK_REASON_MAX}
				counter
				error={reasonError}
				bind:value={reason}
			/>
		{:else}
			<Callout>{t('usr.pl.has')}</Callout>
		{/if}
	{/if}
</FormDialog>

<style>
	.until {
		display: flex;
		flex-wrap: wrap;
		gap: 6px;
		margin: 0;
		color: var(--text-secondary);
		font-size: var(--fs-body);
	}
</style>

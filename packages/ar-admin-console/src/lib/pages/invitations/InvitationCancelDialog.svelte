<script lang="ts">
	import type { TenantInvitation, TenantInvitationsClient } from '#lib/api/tenant-invitations.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { teamErrorKey } from '#lib/pages/team/team-errors.js';
	import ConfirmDialog from '#lib/ui/patterns/ConfirmDialog.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';

	/** Confirms and cancels one invitation; open while `invitation` is set. */
	interface Props {
		client: Pick<TenantInvitationsClient, 'cancel'>;
		invitation: TenantInvitation | null;
		/** What happens, in the page's words. */
		body: string;
		/** The invitation is gone: read the list again. */
		oncancelled: () => Promise<void> | void;
		onclose: () => void;
	}

	let { client, invitation, body, oncancelled, onclose }: Props = $props();
	let busy = $state(false);

	async function confirm() {
		if (!invitation) return;
		const target = invitation;
		busy = true;
		try {
			await client.cancel(target.tenantId, target.id);
			toast.success(t('pi.cancelled'));
			await oncancelled();
		} catch (error) {
			toast.error(t(teamErrorKey(error)));
		} finally {
			onclose();
			busy = false;
		}
	}
</script>

<ConfirmDialog
	open={invitation !== null}
	title={t('pi.cancel.title', { name: invitation ? (invitation.email ?? t('pi.anyone')) : '' })}
	{body}
	confirmLabel={t('pi.cancel')}
	tone="danger"
	{busy}
	onconfirm={confirm}
	oncancel={onclose}
/>

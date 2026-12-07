<script lang="ts">
	import type { AdminUsersClient } from '#lib/api/admin-users.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import ProfileEditDialog from './ProfileEditDialog.svelte';

	let {
		client,
		userId,
		onsaved,
		canEdit = true
	}: {
		client: AdminUsersClient;
		userId: string;
		onsaved: () => void;
		canEdit?: boolean;
	} = $props();
	let open = $state(false);
</script>

{#if canEdit}<button onclick={() => (open = true)}>{t('usr.d.edit')}</button>{/if}
<ProfileEditDialog
	{client}
	{userId}
	{open}
	title="edit"
	include={() => true}
	onclose={() => (open = false)}
	{onsaved}
/>

<script lang="ts">
	import type { AdminUser, AdminUsersClient } from '#lib/api/admin-users.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Card from '#lib/ui/patterns/Card.svelte';
	import DetailItem from '#lib/ui/patterns/DetailItem.svelte';
	import DetailList from '#lib/ui/patterns/DetailList.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import CopyButton from '#lib/ui/primitives/CopyButton.svelte';
	import DateTime from '#lib/ui/time/DateTime.svelte';
	import ProfileEditDialog from './ProfileEditDialog.svelte';
	import { isBasicField } from './user-model';

	interface Props {
		client: AdminUsersClient;
		user: AdminUser;
		/** May edit (`admin:users:write`); never once the personal data is deleted. */
		canEdit: boolean;
		/** The profile was saved. */
		onsaved: () => void | Promise<void>;
	}

	let { client, user, canEdit, onsaved }: Props = $props();

	let editing = $state(false);
	$effect(() => {
		if (!canEdit && editing) editing = false;
	});

	const until = $derived(
		user.lifecycle_state === 'suspended'
			? { label: t('usr.d.suspendedUntil'), value: user.suspended_until }
			: user.lifecycle_state === 'locked'
				? { label: t('usr.d.lockedUntil'), value: user.locked_until }
				: null
	);
</script>

<Card title={t('usr.d.basic')}>
	{#snippet actions()}
		{#if canEdit}
			<Button size="sm" icon="pencil" onclick={() => (editing = true)}>{t('usr.d.edit')}</Button>
		{/if}
	{/snippet}
	<DetailList ruled>
		<DetailItem label={t('usr.d.email')}>
			{#if user.email}
				<bdi>{user.email}</bdi>
				<span class="muted">
					· {user.email_verified ? t('usr.d.verified') : t('usr.d.unverified')}
				</span>
			{:else}
				—
			{/if}
		</DetailItem>
		<DetailItem label={t('usr.d.id')}>
			<code>{user.id}</code>
			<span class="muted"> · {t('usr.d.id.note')}</span>
			{#snippet end()}
				<CopyButton text={user.id} variant="icon" label={t('usr.d.copyId')} />
			{/snippet}
		</DetailItem>
		<DetailItem label={t('usr.d.name')}>{user.name ?? '—'}</DetailItem>
		{#if user.given_name}
			<DetailItem label={t('usr.d.givenName')}>{user.given_name}</DetailItem>
		{/if}
		{#if user.family_name}
			<DetailItem label={t('usr.d.familyName')}>{user.family_name}</DetailItem>
		{/if}
		{#if user.preferred_username}
			<DetailItem label={t('usr.d.preferredUsername')}>
				<bdi>{user.preferred_username}</bdi>
			</DetailItem>
		{/if}
		{#if user.phone_number}
			<DetailItem label={t('usr.d.phone')}>
				<bdi dir="ltr">{user.phone_number}</bdi>
				<span class="muted">
					· {user.phone_number_verified ? t('usr.d.verified') : t('usr.d.unverified')}
				</span>
			</DetailItem>
		{/if}
		{#if user.created_at}
			<DetailItem label={t('usr.col.created')}><DateTime value={user.created_at} /></DetailItem>
		{/if}
		{#if user.updated_at}
			<DetailItem label={t('usr.d.updated')}><DateTime value={user.updated_at} /></DetailItem>
		{/if}
		<DetailItem label={t('usr.col.lastLogin')}>
			{#if user.last_login_at}
				<DateTime value={user.last_login_at} />
			{:else}
				—
			{/if}
		</DetailItem>
		{#if until?.value}
			<DetailItem label={until.label}><DateTime value={until.value} /></DetailItem>
		{/if}
	</DetailList>
</Card>

<ProfileEditDialog
	{client}
	userId={user.id}
	open={editing}
	title={t('usr.d.edit.title')}
	include={isBasicField}
	onclose={() => (editing = false)}
	{onsaved}
/>

<style>
	.muted {
		color: var(--text-muted);
	}
</style>

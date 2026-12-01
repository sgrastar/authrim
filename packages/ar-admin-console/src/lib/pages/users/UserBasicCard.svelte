<script lang="ts">
	import type { AdminUser, AdminUsersClient, AdminUserProfile } from '#lib/api/admin-users.js';
	import { ApiError } from '#lib/api/api-error.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Card from '#lib/ui/patterns/Card.svelte';
	import DetailItem from '#lib/ui/patterns/DetailItem.svelte';
	import DetailList from '#lib/ui/patterns/DetailList.svelte';
	import FormDialog from '#lib/ui/patterns/FormDialog.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import CopyButton from '#lib/ui/primitives/CopyButton.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import UserProfileField from './UserProfileField.svelte';
	import { profileDraft, profileSubmission, type ProfileDraft } from './profile-editor';
	import DateTime from '#lib/ui/time/DateTime.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import { actionErrorKey } from './user-model';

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
	let busy = $state(false);
	let profile = $state<AdminUserProfile | null>(null);
	let form = $state<ProfileDraft>({});
	let errors = $state<Record<string, string>>({});
	let formError = $state('');
	let loading = $state(false);
	let request: AbortController | undefined;
	let emailIntent = '';
	let emailRequestKey = '';

	function cancel(): void {
		request?.abort();
		editing = false;
	}
	$effect(() => {
		if (!canEdit && editing) cancel();
	});

	async function open(): Promise<void> {
		if (!canEdit) return;
		request?.abort();
		const controller = new AbortController();
		request = controller;
		editing = true;
		loading = true;
		profile = null;
		formError = '';
		errors = {};
		emailIntent = '';
		emailRequestKey = '';
		try {
			const result = await client.profile(user.id, controller.signal);
			if (controller.signal.aborted) return;
			profile = result;
			form = profileDraft(result);
		} catch {
			if (!controller.signal.aborted) formError = t('usr.d.edit.schemaFailed');
		} finally {
			if (!controller.signal.aborted) loading = false;
		}
	}

	async function save(): Promise<void> {
		if (!canEdit || !profile || loading || busy) return;
		const result = profileSubmission(profile, form);
		errors = Object.fromEntries(
			Object.entries(result.errors).map(([key, message]) => [key, t(message)])
		);
		formError = '';
		if (Object.keys(errors).length) return;
		if (Object.keys(result.change).length === 0) {
			cancel();
			return;
		}
		busy = true;
		try {
			if (typeof result.change.email === 'string') {
				if (emailIntent !== result.change.email) {
					emailIntent = result.change.email;
					emailRequestKey = crypto.randomUUID();
				}
				await client.update(user.id, result.change, emailRequestKey);
			} else {
				await client.update(user.id, result.change);
			}
			editing = false;
			toast.success(t('usr.toast.saved'));
			await onsaved();
		} catch (error) {
			formError =
				error instanceof ApiError && [400, 409, 503].includes(error.status)
					? error.message
					: t(actionErrorKey(error));
		} finally {
			busy = false;
		}
	}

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
			<Button size="sm" icon="pencil" onclick={open}>{t('usr.d.edit')}</Button>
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

<FormDialog
	open={editing}
	title={t('usr.d.edit.title')}
	submitLabel={t('usr.d.edit.save')}
	{busy}
	submitDisabled={loading || !profile || profile.fields.every((field) => field.read_only)}
	error={formError}
	onsubmit={save}
	oncancel={cancel}
>
	{#if loading}
		<LoadingState label={t('common.loading')} />
	{:else if profile}
		<div class="profile-fields">
			{#each profile.fields as field (field.field_key)}
				<UserProfileField
					{field}
					bind:value={form[field.field_key]}
					error={errors[field.field_key] ?? ''}
				/>
			{/each}
			{#if profile.fields.length === 0}<p>{t('usr.d.edit.noFields')}</p>{/if}
			{#if profile.fields.some((field) => field.field_key === 'email')}
				<p>{t('usr.d.edit.emailNotice')}</p>
			{/if}
		</div>
	{:else}
		<Button onclick={open}>{t('common.retry')}</Button>
	{/if}
</FormDialog>

<style>
	.profile-fields {
		display: grid;
		gap: var(--space-field);
		max-height: 60vh;
		overflow-y: auto;
		padding: 4px;
	}
	.profile-fields p {
		margin: 0;
		font-size: var(--fs-caption);
		color: var(--text-secondary);
	}
	.muted {
		color: var(--text-muted);
	}
</style>

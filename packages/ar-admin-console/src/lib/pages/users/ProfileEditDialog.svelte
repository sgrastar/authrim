<script lang="ts">
	import type {
		AdminUserProfile,
		AdminUsersClient,
		UserProfileField as Field
	} from '#lib/api/admin-users.js';
	import { ApiError } from '#lib/api/api-error.js';
	import { unsupportedChangeKey } from '#lib/api/unsupported-change.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import FormDialog from '#lib/ui/patterns/FormDialog.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import UserProfileField from './UserProfileField.svelte';
	import { profileDraft, profileSubmission, type ProfileDraft } from './profile-editor';
	import { actionErrorKey } from './user-model';

	/**
	 * The edit dialog for part of a user's profile. The basic card and the attribute table both
	 * use it, each with its own `include`, so the two edit buttons change disjoint sets of fields
	 * and one save never sends the other's values.
	 */
	interface Props {
		client: AdminUsersClient;
		userId: string;
		open: boolean;
		title: string;
		/** Which of the schema's fields this dialog edits. */
		include: (field: Field) => boolean;
		onclose: () => void;
		/** Saved: the page reads the user again. */
		onsaved: () => void | Promise<void>;
	}

	let { client, userId, open: isOpen, title, include, onclose, onsaved }: Props = $props();

	let busy = $state(false);
	let profile = $state<AdminUserProfile | null>(null);
	let form = $state<ProfileDraft>({});
	let errors = $state<Record<string, string>>({});
	let formError = $state('');
	let loading = $state(false);
	let request: AbortController | undefined;
	let emailIntent = '';
	let emailRequestKey = '';

	async function load(): Promise<void> {
		request?.abort();
		const controller = new AbortController();
		request = controller;
		loading = true;
		profile = null;
		formError = '';
		errors = {};
		emailIntent = '';
		emailRequestKey = '';
		try {
			const result = await client.profile(userId, controller.signal);
			if (controller.signal.aborted) return;
			// A required field the user still lacks is shown here whichever group it belongs to: the
			// API refuses a save while any required value is missing, so one dialog must be able to
			// complete the record.
			const missing = (field: Field) =>
				field.is_required &&
				!field.read_only &&
				(field.value === null ||
					field.value === '' ||
					(Array.isArray(field.value) && field.value.length === 0));
			profile = { ...result, fields: result.fields.filter((f) => include(f) || missing(f)) };
			form = profileDraft(profile);
		} catch {
			if (!controller.signal.aborted) formError = t('usr.d.edit.schemaFailed');
		} finally {
			if (!controller.signal.aborted) loading = false;
		}
	}

	$effect(() => {
		if (isOpen) void load();
		else request?.abort();
	});

	async function save(): Promise<void> {
		if (!profile || loading || busy) return;
		const result = profileSubmission(profile, form);
		errors = Object.fromEntries(
			Object.entries(result.errors).map(([key, message]) => [key, t(message)])
		);
		formError = '';
		if (Object.keys(errors).length) return;
		if (Object.keys(result.change).length === 0) {
			onclose();
			return;
		}
		busy = true;
		try {
			if (typeof result.change.email === 'string') {
				if (emailIntent !== result.change.email) {
					emailIntent = result.change.email;
					emailRequestKey = crypto.randomUUID();
				}
				await client.update(userId, result.change, emailRequestKey);
			} else {
				await client.update(userId, result.change);
			}
			toast.success(t('usr.toast.saved'));
			onclose();
			await onsaved();
		} catch (error) {
			const unsupported = unsupportedChangeKey(error);
			formError = unsupported
				? t(unsupported)
				: error instanceof ApiError && [400, 409, 503].includes(error.status)
					? error.message
					: t(actionErrorKey(error));
		} finally {
			busy = false;
		}
	}
</script>

<FormDialog
	open={isOpen}
	{title}
	submitLabel={t('usr.d.edit.save')}
	{busy}
	submitDisabled={loading || !profile || profile.fields.every((field) => field.read_only)}
	error={formError}
	onsubmit={save}
	oncancel={onclose}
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
		<Button onclick={load}>{t('common.retry')}</Button>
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
</style>

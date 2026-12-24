<script lang="ts">
	import { untrack } from 'svelte';
	import {
		PERMISSION_SUBJECTS,
		type PermissionSubject,
		type ResourcePermissionInput
	} from '#lib/api/check-resources.js';
	import type { EndUserRole } from '#lib/api/end-user-roles.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import EntityPicker, { type PickerItem } from '#lib/ui/patterns/EntityPicker.svelte';
	import FormDialog from '#lib/ui/patterns/FormDialog.svelte';
	import ListField from '#lib/ui/patterns/ListField.svelte';
	import RadioGroup from '#lib/ui/primitives/RadioGroup.svelte';
	import TextField from '#lib/ui/primitives/TextField.svelte';
	import type { TimeZoneMode } from '#lib/ui/time/format-time.js';
	import { timePreference } from '#lib/ui/time/time-preference.svelte.js';
	import { readRoleEnd } from '../team/team-model';
	import ObjectTypeField from './ObjectTypeField.svelte';
	import {
		actionProblem,
		permissionInputOf,
		permissionProblems,
		resourceRefusalText,
		type PermissionForm
	} from './resource-model';
	import { roleLabel } from './role-model';
	import type { PickerSearch } from './user-picker';

	/**
	 * Give a user, a group or a role a permission on one resource: which actions, and optionally
	 * until when. One row per holder and resource; the API refuses a second one and has no update,
	 * so the dialog then says to delete the first. It stays open on a refusal.
	 */
	interface Props {
		open: boolean;
		/** Fixed on a type's page. */
		type?: string;
		types: readonly string[];
		roles: readonly EndUserRole[];
		searchUsers: PickerSearch;
		searchGroups: PickerSearch;
		onsubmit: (input: ResourcePermissionInput) => Promise<void>;
		oncancel: () => void;
		/** Override the zone the end is typed in (tests; normally the admin's choice). */
		zone?: TimeZoneMode;
	}

	let { open, type, types, roles, searchUsers, searchGroups, onsubmit, oncancel, zone }: Props =
		$props();

	const inZone = untrack(() => zone ?? timePreference.zone);
	const zoneNote = t('range.zone', { zone: inZone === 'utc' ? 'UTC' : t('range.local') });

	let kind = $state<PermissionSubject>('user');
	let pick = $state<PickerItem[]>([]);
	let resourceType = $state('');
	let resourceId = $state('');
	let actions = $state<string[]>(['']);
	let actionsInvalid = $state(false);
	let ends = $state('');
	let endsIncomplete = $state(false);
	let tried = $state(false);
	let busy = $state(false);
	let error = $state('');

	$effect(() => {
		if (!open) return;
		kind = 'user';
		pick = [];
		resourceType = '';
		resourceId = '';
		actions = [''];
		ends = '';
		endsIncomplete = false;
		tried = false;
		error = '';
	});

	const form = $derived<PermissionForm>({
		subject_type: kind,
		subject_id: pick[0]?.value ?? '',
		resource_type: type ?? resourceType,
		resource_id: resourceId,
		actions
	});
	const problems = $derived(permissionProblems(form));
	const end = $derived(readRoleEnd(ends, endsIncomplete, inZone));
	const shown = (field: keyof PermissionForm) =>
		tried && problems[field] ? t(problems[field]) : undefined;

	const searchRoles: PickerSearch = async (query) => {
		const typed = query.trim().toLowerCase();
		return roles
			.filter((role) => `${roleLabel(role)} ${role.name}`.toLowerCase().includes(typed))
			.map((role) => ({ value: role.id, label: roleLabel(role), icon: 'shield' as const }));
	};

	async function submit() {
		tried = true;
		error = '';
		// `actionsInvalid` also holds an action typed twice.
		if (Object.keys(problems).length > 0 || actionsInvalid || end.problem) return;
		busy = true;
		try {
			await onsubmit(permissionInputOf(form, end.ms ?? null));
		} catch (failure) {
			error = resourceRefusalText(failure, 'permission', t);
		} finally {
			busy = false;
		}
	}

	const badInput = (event: Event & { currentTarget: HTMLInputElement }) =>
		event.currentTarget.validity.badInput;
	const KIND_LABEL = {
		user: 'res.holder.user',
		group: 'res.holder.group',
		role: 'res.holder.role'
	} as const;
</script>

<FormDialog
	{open}
	title={t('res.perm.new.title')}
	submitLabel={t('res.perm.new.submit')}
	{busy}
	{error}
	onsubmit={submit}
	{oncancel}
>
	<RadioGroup
		label={t('res.perm.col.holder')}
		options={PERMISSION_SUBJECTS.map((value) => ({ value, label: t(KIND_LABEL[value]) }))}
		bind:value={
			() => kind,
			(value) => {
				kind = value as PermissionSubject;
				pick = [];
			}
		}
	/>
	{#key kind}
		<EntityPicker
			label={t(KIND_LABEL[kind])}
			placeholder={t(
				kind === 'user'
					? 'az.picker.placeholder'
					: kind === 'group'
						? 'az.picker.groupPlaceholder'
						: 'res.perm.rolePlaceholder'
			)}
			multiple={false}
			required
			search={kind === 'user' ? searchUsers : kind === 'group' ? searchGroups : searchRoles}
			error={shown('subject_id')}
			bind:items={pick}
		/>
	{/key}
	{#if !type}
		<ObjectTypeField
			label={t('res.col.type')}
			{types}
			required
			error={shown('resource_type')}
			bind:value={resourceType}
		/>
	{/if}
	<TextField
		label={t('res.col.id')}
		required
		dir="ltr"
		placeholder="doc_1"
		error={shown('resource_id')}
		bind:value={resourceId}
	/>
	<ListField
		label={t('res.type.col.actions')}
		required
		mono
		placeholder="read"
		addLabel={t('res.type.addAction')}
		hint={t('res.perm.actionsHint')}
		validate={(value) => {
			const problem = actionProblem(value);
			return problem ? t(problem) : undefined;
		}}
		bind:values={actions}
		bind:invalid={actionsInvalid}
	/>
	{#if tried && problems.actions === 'res.perm.actionsRequired'}
		<p class="problem" role="alert">{t(problems.actions)}</p>
	{/if}
	<TextField
		label={t('rb.tuple.ends')}
		type="datetime-local"
		hint={`${zoneNote} ${t('rb.tuple.endsHint')}`}
		error={tried && end.problem ? t(end.problem) : undefined}
		oninput={(event) => (endsIncomplete = badInput(event))}
		onblur={(event) => (endsIncomplete = badInput(event))}
		bind:value={ends}
	/>
</FormDialog>

<style>
	.problem {
		margin: 0;
		color: var(--danger);
		font-size: var(--fs-caption);
	}
</style>

<script lang="ts">
	import { untrack } from 'svelte';
	import {
		ADMIN_USER_TYPE,
		PERMISSION_LEVELS,
		type AdminRelationshipInput,
		type AdminRelationshipType,
		type PermissionLevel
	} from '#lib/api/admin-relationships.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import EntityPicker, { type PickerItem } from '#lib/ui/patterns/EntityPicker.svelte';
	import FormDialog from '#lib/ui/patterns/FormDialog.svelte';
	import ToggleRow from '#lib/ui/patterns/ToggleRow.svelte';
	import Select from '#lib/ui/primitives/Select.svelte';
	import TextField from '#lib/ui/primitives/TextField.svelte';
	import type { TimeZoneMode } from '#lib/ui/time/format-time.js';
	import { timePreference } from '#lib/ui/time/time-preference.svelte.js';
	import type { PickerSearch } from '../authz/user-picker';
	import { inputTimeToMs } from '../team/team-model';
	import {
		emptyRelationshipForm,
		readEnd,
		relationshipErrorKey,
		relationshipInput,
		relationshipProblems,
		type RelationshipForm
	} from './admin-relationships-model';

	/**
	 * Create a relationship: which type, from whom to what, how much it allows, and optionally
	 * until when. Either end is an administrator (picked by email address) or another kind of
	 * thing, named by its type and ID. A refusal from the API keeps the dialog open.
	 */
	interface Props {
		open: boolean;
		types: readonly AdminRelationshipType[];
		searchAdmins: PickerSearch;
		onsubmit: (input: AdminRelationshipInput) => Promise<void>;
		oncancel: () => void;
		/** Override the zone the end is typed in (tests; normally the admin's choice). */
		zone?: TimeZoneMode;
	}

	let { open, types, searchAdmins, onsubmit, oncancel, zone }: Props = $props();

	const inZone = untrack(() => zone ?? timePreference.zone);
	const zoneNote = t('range.zone', { zone: inZone === 'utc' ? 'UTC' : t('range.local') });

	let form = $state<RelationshipForm>(emptyRelationshipForm());
	let fromPick = $state<PickerItem[]>([]);
	let toPick = $state<PickerItem[]>([]);
	let ends = $state('');
	let endsIncomplete = $state(false);
	let tried = $state(false);
	let busy = $state(false);
	let error = $state('');

	$effect(() => {
		if (!open) return;
		form = emptyRelationshipForm(untrack(() => types[0]?.relation_name ?? ''));
		fromPick = [];
		toPick = [];
		ends = '';
		endsIncomplete = false;
		tried = false;
		error = '';
	});

	const fromIsAdmin = $derived(form.from_type.trim() === ADMIN_USER_TYPE);
	const toIsAdmin = $derived(form.to_type.trim() === ADMIN_USER_TYPE);
	const filled = $derived<RelationshipForm>({
		...form,
		from_id: fromIsAdmin ? (fromPick[0]?.value ?? '') : form.from_id,
		to_id: toIsAdmin ? (toPick[0]?.value ?? '') : form.to_id
	});
	const problems = $derived(relationshipProblems(filled));
	const end = $derived(
		readEnd(ends, ends ? inputTimeToMs(ends, inZone) : undefined, endsIncomplete)
	);
	const shown = (field: keyof typeof problems) =>
		tried && problems[field] ? t(problems[field]) : undefined;

	async function submit() {
		tried = true;
		error = '';
		if (Object.keys(problems).length > 0 || end.problem) return;
		busy = true;
		try {
			await onsubmit(relationshipInput(filled, end.ms));
		} catch (failure) {
			error = t(relationshipErrorKey(failure, 'relationship'));
		} finally {
			busy = false;
		}
	}

	const badInput = (event: Event & { currentTarget: HTMLInputElement }) =>
		event.currentTarget.validity.badInput;
</script>

<FormDialog
	{open}
	title={t('arl.new.title')}
	submitLabel={t('arl.new.submit')}
	size="wide"
	submitDisabled={types.length === 0}
	{busy}
	{error}
	onsubmit={submit}
	{oncancel}
>
	{#if types.length === 0}
		<Callout icon="info">{t('arl.new.noTypes')}</Callout>
	{:else}
		<Select
			label={t('arl.f.type')}
			required
			options={types.map((type) => ({
				value: type.relation_name,
				label: type.display_name
					? `${type.display_name} (${type.relation_name})`
					: type.relation_name
			}))}
			error={shown('relationship_type')}
			bind:value={form.relationship_type}
		/>
	{/if}

	<TextField
		label={t('arl.f.fromType')}
		required
		hint={t('arl.f.endTypeHint')}
		error={shown('from_type')}
		bind:value={form.from_type}
	/>
	{#if fromIsAdmin}
		<EntityPicker
			label={t('arl.f.fromAdmin')}
			placeholder={t('arl.f.adminPlaceholder')}
			multiple={false}
			required
			search={searchAdmins}
			error={shown('from_id')}
			bind:items={fromPick}
		/>
	{:else}
		<TextField
			label={t('arl.f.fromId')}
			required
			error={shown('from_id')}
			bind:value={form.from_id}
		/>
	{/if}

	<TextField
		label={t('arl.f.toType')}
		required
		hint={t('arl.f.endTypeHint')}
		error={shown('to_type')}
		bind:value={form.to_type}
	/>
	{#if toIsAdmin}
		<EntityPicker
			label={t('arl.f.toAdmin')}
			placeholder={t('arl.f.adminPlaceholder')}
			multiple={false}
			required
			search={searchAdmins}
			error={shown('to_id')}
			bind:items={toPick}
		/>
	{:else}
		<TextField label={t('arl.f.toId')} required error={shown('to_id')} bind:value={form.to_id} />
	{/if}

	<Select
		label={t('arl.f.level')}
		options={PERMISSION_LEVELS.map((level) => ({ value: level, label: t(`arl.level.${level}`) }))}
		bind:value={
			() => form.permission_level, (value) => (form.permission_level = value as PermissionLevel)
		}
	/>
	<ToggleRow
		label={t('arl.f.transitive')}
		description={t('arl.f.transitiveDesc')}
		bind:checked={form.is_transitive}
	/>
	<ToggleRow
		label={t('arl.f.bidirectional')}
		description={t('arl.f.bidirectionalDesc')}
		bind:checked={form.is_bidirectional}
	/>
	<TextField
		label={t('arl.f.ends')}
		type="datetime-local"
		hint={`${zoneNote} ${t('arl.f.endsHint')}`}
		error={tried && end.problem ? t(end.problem) : undefined}
		oninput={(event) => (endsIncomplete = badInput(event))}
		onblur={(event) => (endsIncomplete = badInput(event))}
		bind:value={ends}
	/>
</FormDialog>

<script lang="ts">
	import { untrack } from 'svelte';
	import type {
		AdminRelationshipType,
		RelationshipTypeInput,
		RelationshipTypePatch
	} from '#lib/api/admin-relationships.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import FormDialog from '#lib/ui/patterns/FormDialog.svelte';
	import NumberField from '#lib/ui/primitives/NumberField.svelte';
	import TextArea from '#lib/ui/primitives/TextArea.svelte';
	import TextField from '#lib/ui/primitives/TextField.svelte';
	import { relationshipErrorKey } from './admin-relationships-model';

	/**
	 * Create or edit a relationship type. The name is set once, when the type is made; editing
	 * changes the display name, description and priority.
	 */
	interface Props {
		open: boolean;
		/** The type being edited; null makes a new one. */
		type: AdminRelationshipType | null;
		oncreate: (input: RelationshipTypeInput) => Promise<void>;
		onupdate: (typeId: string, patch: RelationshipTypePatch) => Promise<void>;
		oncancel: () => void;
	}

	let { open, type, oncreate, onupdate, oncancel }: Props = $props();

	let name = $state('');
	let display = $state('');
	let description = $state('');
	let priority = $state<number | null>(0);
	let priorityInvalid = $state(false);
	let tried = $state(false);
	let busy = $state(false);
	let error = $state('');
	let formKey = $state(0);

	$effect(() => {
		if (!open) return;
		untrack(() => {
			name = type?.relation_name ?? '';
			display = type?.display_name ?? '';
			description = type?.description ?? '';
			priority = type?.priority ?? 0;
			priorityInvalid = false;
			tried = false;
			error = '';
			formKey += 1;
		});
	});

	const nameMissing = $derived(!type && !name.trim());
	const priorityBad = $derived(priorityInvalid || priority === null);

	async function submit() {
		tried = true;
		error = '';
		if (nameMissing || priorityBad) return;
		busy = true;
		try {
			const fields = { display_name: display, description, priority: priority as number };
			if (type) await onupdate(type.id, fields);
			else await oncreate({ relation_name: name, ...fields });
		} catch (failure) {
			error = t(relationshipErrorKey(failure, 'type'));
		} finally {
			busy = false;
		}
	}
</script>

<FormDialog
	{open}
	title={type ? t('arl.type.edit.title') : t('arl.type.new.title')}
	submitLabel={type ? t('arl.type.edit.submit') : t('arl.type.new.submit')}
	{busy}
	{error}
	onsubmit={submit}
	{oncancel}
>
	{#key formKey}
		<TextField
			label={t('arl.type.f.name')}
			required={!type}
			readonly={type !== null}
			placeholder="admin_supervises"
			hint={t('arl.type.f.nameHint')}
			error={tried && nameMissing ? t('arl.form.required') : undefined}
			bind:value={name}
		/>
		<TextField label={t('arl.type.f.display')} bind:value={display} />
		<TextArea label={t('arl.type.f.description')} bind:value={description} />
		<NumberField
			label={t('arl.type.f.priority')}
			hint={t('arl.type.f.priorityHint')}
			error={tried && priorityBad ? t('arl.type.f.priorityInvalid') : undefined}
			bind:value={priority}
			bind:invalid={priorityInvalid}
		/>
	{/key}
</FormDialog>

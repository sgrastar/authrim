<script lang="ts">
	import { untrack } from 'svelte';
	import {
		ADMIN_ATTRIBUTE_TYPES,
		type AdminAttributeDefinition
	} from '#lib/api/admin-attributes.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import FormDialog from '#lib/ui/patterns/FormDialog.svelte';
	import ListField from '#lib/ui/patterns/ListField.svelte';
	import ToggleRow from '#lib/ui/patterns/ToggleRow.svelte';
	import NumberField from '#lib/ui/primitives/NumberField.svelte';
	import Select from '#lib/ui/primitives/Select.svelte';
	import TextArea from '#lib/ui/primitives/TextArea.svelte';
	import TextField from '#lib/ui/primitives/TextField.svelte';
	import {
		attributeDraftFrom,
		attributeProblems,
		emptyAttributeDraft,
		isAttributeType,
		type AttributeDraft,
		type AttributeProblems
	} from './admin-attributes-model';

	/**
	 * Creates an admin attribute, or changes one (`attribute` given; its name and type stay).
	 * Only the rules of the chosen type are shown. Mounted anew for every opening.
	 */
	interface Props {
		attribute: AdminAttributeDefinition | null;
		busy: boolean;
		error: string;
		/** The API refused the name as already used. */
		nameTaken: boolean;
		onsubmit: (draft: AttributeDraft) => void;
		oncancel: () => void;
	}

	let { attribute, busy, error, nameTaken, onsubmit, oncancel }: Props = $props();

	let draft = $state<AttributeDraft>(
		untrack(() => (attribute ? attributeDraftFrom(attribute) : emptyAttributeDraft()))
	);
	let problems = $state<AttributeProblems>({});
	let valuesInvalid = $state(false);
	let minInvalid = $state(false);
	let maxInvalid = $state(false);

	const typeLabel = (type: string) => (isAttributeType(type) ? t(`aat.type.${type}`) : type);
	const typeOptions = $derived(
		ADMIN_ATTRIBUTE_TYPES.map((type) => ({ value: type, label: t(`aat.type.${type}`) }))
	);

	function submit() {
		problems = attributeProblems(draft);
		const badInput =
			(draft.type === 'enum' && valuesInvalid) ||
			(draft.type === 'number' && (minInvalid || maxInvalid));
		if (Object.keys(problems).length > 0 || badInput) return;
		onsubmit($state.snapshot(draft) as AttributeDraft);
	}
</script>

<FormDialog
	open
	title={attribute ? t('aat.edit.title') : t('aat.new.title')}
	description={t('aat.form.note')}
	submitLabel={attribute ? t('common.save') : t('aat.new.submit')}
	{busy}
	{error}
	onsubmit={submit}
	{oncancel}
>
	<TextField
		label={t('aat.f.name')}
		required
		maxlength={attribute ? undefined : 100}
		readonly={!!attribute}
		hint={attribute ? t('aat.f.fixed') : t('aat.f.nameHint')}
		error={problems.name ? t(problems.name) : nameTaken ? t('aat.error.nameTaken') : undefined}
		bind:value={draft.name}
	/>
	{#if attribute}
		<TextField
			label={t('aat.f.type')}
			readonly
			hint={t('aat.f.fixed')}
			value={typeLabel(attribute.type)}
		/>
	{:else}
		<Select label={t('aat.f.type')} options={typeOptions} bind:value={draft.type} />
	{/if}
	<TextField label={t('aat.f.displayName')} maxlength={200} bind:value={draft.displayName} />
	<TextArea label={t('aat.f.description')} maxlength={500} bind:value={draft.description} />

	{#if draft.type === 'enum'}
		<ListField
			label={t('aat.f.allowedValues')}
			required
			bind:values={draft.allowedValues}
			bind:invalid={valuesInvalid}
		/>
		{#if problems.allowedValues}
			<p class="problem" role="alert">{t(problems.allowedValues)}</p>
		{/if}
	{:else if draft.type === 'number'}
		<NumberField label={t('aat.f.min')} bind:value={draft.minValue} bind:invalid={minInvalid} />
		<NumberField
			label={t('aat.f.max')}
			error={problems.range ? t(problems.range) : undefined}
			bind:value={draft.maxValue}
			bind:invalid={maxInvalid}
		/>
	{:else if draft.type === 'string'}
		<TextField
			label={t('aat.f.pattern')}
			hint={t('aat.f.patternHint')}
			error={problems.regexPattern ? t(problems.regexPattern) : undefined}
			bind:value={draft.regexPattern}
		/>
	{/if}

	<ToggleRow
		label={t('aat.f.required')}
		description={t('aat.f.requiredBody')}
		bind:checked={draft.required}
	/>
	<ToggleRow
		label={t('aat.f.multi')}
		description={t('aat.f.multiBody')}
		bind:checked={draft.multiValued}
	/>
</FormDialog>

<style>
	.problem {
		margin: 0;
		color: var(--danger);
		font-size: var(--fs-caption);
	}
</style>

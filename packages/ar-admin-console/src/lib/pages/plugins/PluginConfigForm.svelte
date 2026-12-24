<script lang="ts">
	import { t, type MessageKey } from '#lib/i18n/i18n.svelte.js';
	import FieldRow from '#lib/ui/patterns/FieldRow.svelte';
	import RowStack from '#lib/ui/patterns/RowStack.svelte';
	import SelectRow from '#lib/ui/patterns/SelectRow.svelte';
	import TextRow from '#lib/ui/patterns/TextRow.svelte';
	import NumberField from '#lib/ui/primitives/NumberField.svelte';
	import OnOff from '#lib/ui/primitives/OnOff.svelte';
	import SecretField from '#lib/ui/primitives/SecretField.svelte';
	import Toggle from '#lib/ui/primitives/Toggle.svelte';
	import type { PluginSummary } from '#lib/api/plugins.js';
	import type { ConfigDraft, ConfigField, FieldProblem } from './plugin-config-model';
	import { choiceLabel, fieldInfo, fieldLabel } from './plugin-model';

	/**
	 * A plugin's settings as rows, one per field of its schema. A secret is write-only: it reads
	 * "Set" or "Not set", never its value.
	 */
	interface Props {
		kind: PluginSummary['kind'];
		fields: readonly ConfigField[];
		draft: ConfigDraft;
		problems: Record<string, FieldProblem>;
		disabled: boolean;
	}

	let { kind, fields, draft = $bindable(), problems, disabled }: Props = $props();

	const errorOf = (field: ConfigField) => {
		const problem = problems[field.id];
		return problem ? t(`pl.problem.${problem}` as MessageKey, { min: field.minLength }) : undefined;
	};
	const asText = (field: ConfigField) => String(draft.values[field.id] ?? '');
</script>

<RowStack ruled>
	{#each fields as field (field.id)}
		{@const label = fieldLabel(kind, field.key, t)}
		{@const info = fieldInfo(kind, field.key, field.description, t)}
		{@const path = `values.${field.id}`}
		{#if field.kind === 'secret'}
			<FieldRow {label} {info} required={field.required} plain>
				{#if disabled}
					{t(field.stored ? 'secret.stored' : 'secret.notSet')}
				{:else}
					<SecretField
						{label}
						hideLabel
						stored={field.stored}
						required={field.required}
						field={path}
						error={errorOf(field)}
						bind:value={() => asText(field), (next) => (draft.values[field.id] = next)}
					/>
				{/if}
			</FieldRow>
		{:else if field.kind === 'boolean'}
			<FieldRow {label} {info} align="text" plain>
				{#if disabled}
					<OnOff on={draft.values[field.id] === true} />
				{:else}
					<Toggle
						{label}
						bind:checked={
							() => draft.values[field.id] === true, (next) => (draft.values[field.id] = next)
						}
					/>
				{/if}
			</FieldRow>
		{:else if field.kind === 'number'}
			<FieldRow {label} {info} required={field.required} plain>
				{#if disabled}
					{draft.values[field.id] ?? t('secret.notSet')}{field.key.endsWith('Ms') ? ' ms' : ''}
				{:else}
					<NumberField
						{label}
						hideLabel
						required={field.required}
						min={field.min}
						max={field.max}
						decimal={field.decimal}
						unit={field.key.endsWith('Ms') ? 'ms' : undefined}
						field={path}
						error={errorOf(field)}
						bind:value={
							() => {
								const held = draft.values[field.id];
								return typeof held === 'number' ? held : null;
							},
							(next) => (draft.values[field.id] = next)
						}
					/>
				{/if}
			</FieldRow>
		{:else if field.kind === 'choice'}
			<SelectRow
				{label}
				{info}
				{disabled}
				required={field.required}
				placeholder={field.default === undefined}
				options={field.choices.map((choice) => ({ value: choice, label: choiceLabel(choice, t) }))}
				field={path}
				error={errorOf(field)}
				bind:value={() => asText(field), (next) => (draft.values[field.id] = next)}
			/>
		{:else if field.kind === 'unsupported'}
			<FieldRow {label} {info} align="text" plain>{t('pl.config.unsupported')}</FieldRow>
		{:else}
			<TextRow
				{label}
				{info}
				{disabled}
				required={field.required}
				type={field.kind === 'text' ? 'text' : field.kind}
				maxlength={field.maxLength}
				autocomplete="off"
				field={path}
				error={errorOf(field)}
				bind:value={() => asText(field), (next) => (draft.values[field.id] = next)}
			/>
		{/if}
	{/each}
</RowStack>

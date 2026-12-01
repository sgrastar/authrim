<script lang="ts">
	import type { EnumOption } from '#lib/api/schema-setting.js';
	import type { UserProfileField } from '#lib/api/admin-users.js';
	import { i18n, t } from '#lib/i18n/i18n.svelte.js';
	import Select from '#lib/ui/primitives/Select.svelte';
	import TextField from '#lib/ui/primitives/TextField.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import IconButton from '#lib/ui/primitives/IconButton.svelte';
	let {
		field,
		value = $bindable(''),
		error = ''
	}: {
		field: UserProfileField;
		value?: string | string[];
		error?: string;
	} = $props();
	const options = $derived(
		field.field_type === 'boolean'
			? [
					{ value: 'true', label: t('usr.d.edit.true') },
					{ value: 'false', label: t('usr.d.edit.false') }
				]
			: (
					field.validation_rules?.enum_options ??
					field.validation_rules?.enum_values?.map((value): EnumOption => ({ value })) ??
					[]
				).map((option) => ({
					value: option.value,
					label: option.labels?.[i18n.locale] ?? option.label ?? option.value
				}))
	);
	const type = $derived(
		field.field_type === 'date' ? 'date' : field.field_key === 'email' ? 'email' : 'text'
	);
</script>

{#snippet scalar(current: string, label: string, set: (value: string) => void, required: boolean)}
	{#if field.field_type === 'enum' || field.field_type === 'boolean'}
		<Select
			{label}
			{options}
			value={current}
			onchange={set}
			{required}
			{error}
			disabled={field.read_only}
			placeholder={true}
			hint={field.description ?? undefined}
		/>
	{:else}
		<TextField
			{label}
			value={current}
			oninput={(event) => set(event.currentTarget.value)}
			{type}
			inputmode={field.field_type === 'number' ? 'decimal' : undefined}
			{required}
			{error}
			readonly={field.read_only}
			hint={field.description ?? undefined}
			maxlength={field.validation_rules?.max_length}
		/>
	{/if}
{/snippet}

{#if Array.isArray(value)}
	<div class="multiple">
		{#each value as item, index (index)}
			<div class="multiple__row">
				{@render scalar(
					item,
					`${field.display_label} (${index + 1})`,
					(next) => {
						if (Array.isArray(value)) value = value.map((old, i) => (i === index ? next : old));
					},
					false
				)}
				{#if !field.read_only}
					<IconButton
						icon="trash"
						label={t('usr.d.edit.removeValue', { name: field.display_label, index: index + 1 })}
						onclick={() => {
							if (Array.isArray(value)) value = value.filter((_, i) => i !== index);
						}}
					/>
				{/if}
			</div>
		{/each}
		{#if value.length === 0}<p>{field.display_label}{field.is_required ? ' *' : ''}</p>{/if}
		{#if !field.read_only}<Button
				size="sm"
				icon="plus"
				onclick={() => {
					if (Array.isArray(value)) value = [...value, ''];
				}}>{t('usr.d.edit.addValue')}</Button
			>{/if}
		{#if error && value.length === 0}<p role="alert">{error}</p>{/if}
	</div>
{:else}
	{@render scalar(value, field.display_label, (next) => (value = next), field.is_required)}
{/if}

<style>
	.multiple {
		display: grid;
		gap: var(--space-field);
	}
	.multiple__row {
		display: grid;
		grid-template-columns: minmax(0, 1fr) auto;
		gap: 8px;
		align-items: end;
	}
	p {
		margin: 0;
		font-size: var(--fs-body);
		color: var(--text-secondary);
	}
</style>

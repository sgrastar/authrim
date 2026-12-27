<script lang="ts">
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Card from '#lib/ui/patterns/Card.svelte';
	import FieldRow from '#lib/ui/patterns/FieldRow.svelte';
	import JsonField from '#lib/ui/patterns/JsonField.svelte';
	import ListField from '#lib/ui/patterns/ListField.svelte';
	import RowStack from '#lib/ui/patterns/RowStack.svelte';
	import SelectRow from '#lib/ui/patterns/SelectRow.svelte';
	import TextAreaRow from '#lib/ui/patterns/TextAreaRow.svelte';
	import TextRow from '#lib/ui/patterns/TextRow.svelte';
	import NumberField from '#lib/ui/primitives/NumberField.svelte';
	import type { AdminPolicyEffect } from '#lib/api/admin-policies.js';
	import type { AdminPolicyDraft, AdminPolicyProblems } from './admin-policies-model';

	/** The fields of a policy; the name can be set only while creating it. */
	interface Props {
		draft: AdminPolicyDraft;
		creating: boolean;
		problems: AdminPolicyProblems;
	}

	let { draft = $bindable(), creating, problems }: Props = $props();

	const effectOptions = $derived([
		{ value: 'allow', label: t('apo.effect.allow') },
		{ value: 'deny', label: t('apo.effect.deny') }
	]);
</script>

<Card title={t('apo.profile.title')}>
	<RowStack>
		{#if creating}
			<TextRow
				label={t('apo.f.name')}
				info={t('apo.f.nameInfo')}
				required
				error={problems.name ? t(problems.name) : undefined}
				field="name"
				bind:value={draft.name}
			/>
		{/if}
		<TextRow label={t('apo.f.displayName')} field="displayName" bind:value={draft.displayName} />
		<TextAreaRow
			label={t('apo.f.description')}
			field="description"
			bind:value={draft.description}
		/>
		<SelectRow
			label={t('apo.col.effect')}
			options={effectOptions}
			field="effect"
			bind:value={() => draft.effect, (value) => (draft.effect = value as AdminPolicyEffect)}
		/>
		<FieldRow label={t('apo.col.priority')} info={t('apo.f.priorityInfo')} required plain>
			<NumberField
				label={t('apo.col.priority')}
				hideLabel
				required
				field="priority"
				error={problems.priority ? t(problems.priority) : undefined}
				bind:value={draft.priority}
			/>
		</FieldRow>
	</RowStack>
</Card>

<Card title={t('apo.scope.title')}>
	<RowStack>
		<TextRow
			label={t('apo.col.resource')}
			info={t('apo.f.resourceInfo')}
			required
			placeholder="admin:users:*"
			error={problems.resourcePattern ? t(problems.resourcePattern) : undefined}
			field="resourcePattern"
			bind:value={draft.resourcePattern}
		/>
		<FieldRow label={t('apo.col.actions')} required plain>
			<ListField
				label={t('apo.col.actions')}
				placeholder="read"
				hint={t('apo.f.actionsHint')}
				addLabel={t('apo.f.addAction')}
				mono
				required
				field="actions"
				bind:values={draft.actions}
			/>
			{#if problems.actions}<p class="error" role="alert">{t(problems.actions)}</p>{/if}
		</FieldRow>
	</RowStack>
</Card>

<Card title={t('apo.conditions.title')}>
	<JsonField
		label={t('apo.conditions.title')}
		hint={t('apo.conditions.hint')}
		bind:value={draft.conditions}
	/>
	{#if problems.conditions}<p class="error" role="alert">{t(problems.conditions)}</p>{/if}
</Card>

<style>
	.error {
		margin: 4px 0 0;
		color: var(--danger);
		font-size: var(--fs-caption);
	}
</style>

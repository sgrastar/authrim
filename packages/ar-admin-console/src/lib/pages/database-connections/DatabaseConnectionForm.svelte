<script lang="ts">
	import type { DatabaseProvider } from '#lib/api/database-connections.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import RowStack from '#lib/ui/patterns/RowStack.svelte';
	import SelectRow from '#lib/ui/patterns/SelectRow.svelte';
	import TextAreaRow from '#lib/ui/patterns/TextAreaRow.svelte';
	import TextRow from '#lib/ui/patterns/TextRow.svelte';
	import ToggleRow from '#lib/ui/patterns/ToggleRow.svelte';
	import {
		bindingRequired,
		configFieldsOf,
		type ConnectionDraft
	} from './database-connections-model';

	/** The settings that can be changed. */
	interface Props {
		provider: DatabaseProvider;
		draft: ConnectionDraft;
		/** A save was tried: say what is missing. */
		attempted: boolean;
	}

	let { provider, draft = $bindable(), attempted }: Props = $props();

	const fields = $derived(configFieldsOf(provider));
</script>

<RowStack ruled>
	<TextRow
		label={t('dbc.f.displayName')}
		required
		maxlength={100}
		field="displayName"
		error={attempted && !draft.displayName.trim() ? t('dbc.new.nameRequired') : undefined}
		bind:value={draft.displayName}
	/>
	<TextAreaRow
		label={t('dbc.f.description')}
		maxlength={500}
		field="description"
		bind:value={draft.description}
	/>
	<ToggleRow
		label={t('dbc.f.enabled')}
		description={t('dbc.f.enabledHint')}
		bind:checked={draft.enabled}
	/>
	{#if fields.includes('bindingRef')}
		<TextRow
			label={t('dbc.f.bindingRef')}
			required={bindingRequired(provider)}
			maxlength={100}
			autocomplete="off"
			field="bindingRef"
			error={attempted && bindingRequired(provider) && !draft.bindingRef.trim()
				? t('dbc.new.bindingRequired')
				: undefined}
			bind:value={draft.bindingRef}
		/>
	{/if}
	{#if fields.includes('dialect')}
		<SelectRow
			label={t('dbc.f.dialect')}
			options={[
				{ value: 'postgres', label: t('dbc.provider.postgres') },
				{ value: 'mysql', label: t('dbc.provider.mysql') }
			]}
			field="dialect"
			bind:value={draft.dialect}
		/>
	{/if}
</RowStack>

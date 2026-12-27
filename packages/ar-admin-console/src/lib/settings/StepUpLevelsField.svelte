<script lang="ts">
	import { hasMessage, t } from '#lib/i18n/i18n.svelte.js';
	import { stepUpOperationName } from '#lib/shell/step-up-prompt.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import IconButton from '#lib/ui/primitives/IconButton.svelte';
	import Select from '#lib/ui/primitives/Select.svelte';
	import {
		firstRaisedLevel,
		levelChoices,
		raisableOperations,
		raisedLevels
	} from './step-up-levels';

	/**
	 * The operations a tenant raised above their built-in level
	 * (`security.admin_step_up_overrides`): one row each with its level, and a list to add one.
	 */
	interface Props {
		value: unknown;
		onvalue: (value: Record<string, string>) => void;
		error?: string;
		changed?: boolean;
		disabled?: boolean;
	}

	let { value, onvalue, error, changed, disabled = false }: Props = $props();

	const raised = $derived(raisedLevels(value));
	const nameOf = (operation: string) => stepUpOperationName(operation, t, hasMessage);
	const addable = $derived(
		raisableOperations(raised).map((operation) => ({
			value: operation,
			label: nameOf(operation)
		}))
	);
	const levelName = (level: string) =>
		level === 'L1' || level === 'L2' || level === 'L3' ? t(`set.level.${level}`) : level;

	function set(operation: string, level: string) {
		onvalue({ ...raised, [operation]: level });
	}
	function remove(operation: string) {
		onvalue(Object.fromEntries(Object.entries(raised).filter(([key]) => key !== operation)));
	}
	function add(operation: string) {
		const level = firstRaisedLevel(operation);
		if (level) set(operation, level);
	}
</script>

<div class="levels">
	{#if Object.keys(raised).length > 0}
		<ul>
			{#each Object.entries(raised) as [operation, level] (operation)}
				<li>
					<span class="name">{nameOf(operation)}</span>
					<Select
						label={t('set.level.for', { name: nameOf(operation) })}
						hideLabel
						size="sm"
						{disabled}
						{changed}
						options={[
							// A stored level the catalog does not offer is still shown as it is.
							...new Set([...levelChoices(operation), level])
						].map((choice) => ({ value: choice, label: levelName(choice) }))}
						bind:value={() => level, (next) => set(operation, next)}
					/>
					<IconButton
						icon="close"
						size="sm"
						label={t('set.level.remove', { name: nameOf(operation) })}
						{disabled}
						onclick={() => remove(operation)}
					/>
				</li>
			{/each}
		</ul>
	{/if}
	<Select
		label={t('set.level.add')}
		hideLabel
		size="sm"
		{disabled}
		placeholder={t('set.level.add')}
		options={addable}
		bind:value={() => '', (operation) => add(operation)}
	/>
	{#if error}<Callout tone="danger" live>{error}</Callout>{/if}
</div>

<style>
	.levels {
		display: grid;
		gap: var(--space-related);
	}

	ul {
		display: grid;
		gap: var(--space-related);
		margin: 0;
		padding: 0;
		list-style: none;
	}

	li {
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-related);
		align-items: center;
	}

	.name {
		flex: 1 1 12rem;
		min-width: 0;
		overflow-wrap: anywhere;
		font-size: var(--fs-body);
	}
</style>

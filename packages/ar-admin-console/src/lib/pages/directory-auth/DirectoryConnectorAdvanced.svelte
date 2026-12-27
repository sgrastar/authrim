<script lang="ts">
	import { t, type MessageKey } from '#lib/i18n/i18n.svelte.js';
	import ListField from '#lib/ui/patterns/ListField.svelte';
	import NumberField from '#lib/ui/primitives/NumberField.svelte';
	import TextField from '#lib/ui/primitives/TextField.svelte';
	import {
		HEARTBEAT_TEXTS,
		MAX_ATTRIBUTE_LENGTH,
		MAX_ATTRIBUTES,
		numberPaths,
		numberRule,
		type ConnectorForm,
		type FormProblems,
		type NumberPath
	} from './connector-form';

	/**
	 * The folded part of the connector form: which directory attributes to read, the limits of a
	 * connection, and the status reports (heartbeat) the connector sends.
	 */
	interface Props {
		form: ConnectorForm;
		problems: FormProblems;
		/** Number fields whose text is not a number that fits. */
		badNumbers: Record<NumberPath, boolean>;
		attributesInvalid: boolean;
	}

	let {
		form = $bindable(),
		problems,
		badNumbers = $bindable(),
		attributesInvalid = $bindable()
	}: Props = $props();

	const problem = (key: MessageKey | undefined) => (key ? t(key) : undefined);
</script>

{#snippet numbers(paths: NumberPath[])}
	<div class="grid">
		{#each paths as path (path)}
			{@const rule = numberRule(path)}
			<NumberField
				label={t(`da.n.${path}`)}
				unit={rule.unit === 'count' ? undefined : t(`da.unit.${rule.unit}`)}
				min={rule.min}
				max={rule.max}
				bind:value={form.numbers[path]}
				bind:invalid={badNumbers[path]}
			/>
		{/each}
	</div>
{/snippet}

<ListField
	label={t('da.f.attributes')}
	hint={t('da.f.attributes.hint')}
	placeholder="mail"
	mono
	max={MAX_ATTRIBUTES}
	validate={(value) =>
		value.length > MAX_ATTRIBUTE_LENGTH
			? t('da.f.attributes.tooLong', { max: MAX_ATTRIBUTE_LENGTH })
			: undefined}
	bind:values={form.attribute_names}
	bind:invalid={attributesInvalid}
/>

<h3>{t('da.f.limits')}</h3>
{@render numbers(numberPaths('connection', form.transport))}

<h3>{t('da.f.heartbeat')}</h3>
<p>{t('da.f.heartbeat.hint')}</p>
<div class="grid">
	{#each HEARTBEAT_TEXTS as name (name)}
		<TextField
			label={t(`da.h.${name}`)}
			maxlength={name.endsWith('version') ? 64 : name.endsWith('env') ? undefined : 128}
			spellcheck="false"
			autocomplete="off"
			error={problem(problems[`heartbeat.${name}`])}
			bind:value={form.heartbeat[name]}
		/>
	{/each}
</div>
{@render numbers(numberPaths('heartbeat', form.transport))}

<style>
	h3 {
		margin: 8px 0 0;
		font-size: var(--fs-body);
		font-weight: var(--fw-semibold);
	}

	p {
		margin: 0;
		color: var(--text-secondary);
		font-size: var(--fs-small);
	}

	.grid {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
		gap: var(--space-field);
		align-items: start;
	}
</style>

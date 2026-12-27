<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import type { RoleChoice } from '#lib/api/admin-team.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import TagInput from '#lib/ui/patterns/TagInput.svelte';
	import RadioGroup from '#lib/ui/primitives/RadioGroup.svelte';
	import { stepUpRoleSource, type StepUpRoleSource } from './step-up-roles';

	/**
	 * Whose operations two-person approval applies to
	 * (`security.admin_step_up_l3_applies_to_roles`): every role (`*`), or the chosen ones.
	 */
	interface Props {
		label: string;
		value: unknown;
		onvalue: (value: string[]) => void;
		error?: string;
		changed?: boolean;
		disabled?: boolean;
		/** Where the roles come from; the page's (context) unless given (Storybook). */
		source?: StepUpRoleSource;
	}

	let { label, value, onvalue, error, changed, disabled = false, source }: Props = $props();

	const chosen = $derived(
		Array.isArray(value) ? value.filter((name): name is string => typeof name === 'string') : []
	);
	const mode = $derived(chosen.includes('*') ? 'all' : 'chosen');

	let roles = $state.raw<RoleChoice[]>([]);
	let unread = $state(false);
	const provided = stepUpRoleSource();
	onMount(() => {
		const abort = new AbortController();
		untrack(() => source ?? provided)?.(abort.signal).then(
			(read) => (roles = read),
			() => (unread = !abort.signal.aborted)
		);
		return () => abort.abort();
	});

	/** The tenant's roles, and any chosen name that is not among them (so it can be removed). */
	const options = $derived([
		...roles.map((role) => ({ value: role.name, label: role.display_name || role.name })),
		...chosen
			.filter((name) => name !== '*' && !roles.some((role) => role.name === name))
			.map((name) => ({ value: name, label: name }))
	]);
</script>

<div class="roles">
	<RadioGroup
		{label}
		hideLabel
		{disabled}
		{changed}
		options={[
			{ value: 'all', label: t('set.roles.all') },
			{ value: 'chosen', label: t('set.roles.chosen') }
		]}
		bind:value={() => mode, (next) => onvalue(next === 'all' ? ['*'] : [])}
	/>
	{#if mode === 'chosen'}
		<TagInput
			label={t('set.roles.pick')}
			{options}
			{disabled}
			{changed}
			width="100%"
			bind:value={() => chosen, (next) => onvalue(next)}
		/>
		{#if chosen.length === 0}<Callout tone="warning">{t('set.roles.none')}</Callout>{/if}
		{#if unread}<Callout tone="warning">{t('set.roles.unread')}</Callout>{/if}
	{/if}
	{#if error}<Callout tone="danger" live>{error}</Callout>{/if}
</div>

<style>
	.roles {
		display: grid;
		gap: var(--space-related);
	}
</style>

<script lang="ts">
	import { t } from '#lib/i18n/i18n.svelte.js';
	import {
		behaviourProblems,
		DISCOVERY_METHODS,
		parseDiscoveryMethods,
		toggleDiscoveryMethod,
		type DiscoveryMethod,
		type EmailResolutionPolicy,
		type SelectionPolicy
	} from '#lib/pages/tenant-discovery/resolution-preview.js';
	import Checkbox from '#lib/ui/primitives/Checkbox.svelte';
	import { useInvalidReport } from '#lib/ui/save/save-scope.js';

	/**
	 * The ways the common entry's tenant-finding page offers (`login-entry.discovery_methods`, a
	 * JSON list in a string): by e-mail address, by tenant code, by tenant slug, or picked from a
	 * chooser. Ways an application's link names (`app_hint`, `invite_token`) are not shown and are
	 * kept as they are. The form cannot be saved while the page would have no way left: none on,
	 * only e-mail on while e-mail matching is "not used", or only e-mail on under "never decide
	 * automatically" (the runtime takes e-mail off, or refuses it, in those cases).
	 */
	interface Props {
		value: unknown;
		onvalue: (value: string) => void;
		/** The values on screen of the settings this one is checked together with. */
		emailResolutionPolicy?: unknown;
		selectionPolicy?: unknown;
		changed?: boolean;
		disabled?: boolean;
	}

	let {
		value,
		onvalue,
		emailResolutionPolicy,
		selectionPolicy,
		changed,
		disabled = false
	}: Props = $props();

	const methods = $derived(parseDiscoveryMethods(value));
	const problems = $derived(
		behaviourProblems({
			methods,
			emailResolutionPolicy: (emailResolutionPolicy as EmailResolutionPolicy) ?? 'exact_email_only',
			selectionPolicy: (selectionPolicy as SelectionPolicy) ?? 'select_if_multiple'
		})
	);
	const problem = $derived.by(() => {
		if (disabled) return null;
		if (problems.includes('no_methods')) {
			return methods.length === 0 ? 'td.method.none' : 'td.method.emailOff';
		}
		return problems.includes('manual_needs_id') ? 'td.method.manualOnly' : null;
	});
	const report = useInvalidReport();
	$effect(() => report(problem !== null));

	function toggle(method: DiscoveryMethod, on: boolean) {
		onvalue(toggleDiscoveryMethod(value, method, on));
	}
</script>

<div class="methods" role="group" aria-label={t('set.k.login-entry.discovery_methods')}>
	{#each DISCOVERY_METHODS as method (method)}
		<Checkbox
			checked={methods.includes(method)}
			{disabled}
			{changed}
			description={t(`td.method.${method}.desc`)}
			onchange={(event) => toggle(method, event.currentTarget.checked)}
		>
			{t(`td.method.${method}`)}
		</Checkbox>
	{/each}
	{#if problem}
		<p class="methods__error" role="alert">{t(problem)}</p>
	{/if}
</div>

<style>
	.methods {
		display: flex;
		flex-direction: column;
		gap: var(--space-related);
	}

	.methods__error {
		margin: 0;
		font-size: var(--fs-small);
		color: var(--danger);
	}
</style>

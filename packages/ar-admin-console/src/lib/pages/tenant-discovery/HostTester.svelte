<script lang="ts">
	import { TENANT_LIFECYCLE_STATES, type TenantLifecycleState } from '#lib/api/tenants.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Card from '#lib/ui/patterns/Card.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import TextField from '#lib/ui/primitives/TextField.svelte';
	import Icon from '#lib/ui/icons/Icon.svelte';
	import {
		previewHost,
		visitorOutcome,
		type EntryBehaviour,
		type PreviewContext,
		type PreviewResult,
		type StepOutcome
	} from './resolution-preview';

	/**
	 * A hostname typed here is run through the rules as read from the environment: which rule it
	 * meets, which tenant it becomes (and in what state), and what a visitor to its /login meets
	 * under the saved common-entry behaviour. Nothing is sent or saved.
	 */
	interface Props {
		context: PreviewContext;
		/** The platform's saved behaviour; null when it could not be read. */
		behaviour: EntryBehaviour | null;
		activeTenantCount: number;
		/** Whether the deployment runs the login UI; null while unread. */
		loginUi?: boolean | null;
		loading?: boolean;
		singleTenant?: boolean;
		/** Start with this hostname typed (Storybook). */
		initial?: string;
	}

	let {
		context,
		behaviour,
		activeTenantCount,
		loginUi = null,
		loading = false,
		singleTenant = false,
		initial = ''
	}: Props = $props();

	// svelte-ignore state_referenced_locally
	let input = $state(initial);
	const preview = $derived(input.trim() ? previewHost(input, context) : null);
	const visitor = $derived(
		preview ? visitorOutcome(preview.result, behaviour, activeTenantCount, loginUi) : null
	);

	const tenantName = (result: Extract<PreviewResult, { kind: 'tenant' }>) =>
		result.tenant
			? `${result.tenant.name} (${result.tenantId})`
			: t('td.try.result.tenant.unknownName', { id: result.tenantId });
	// The state as the tenant list names it; one this console does not know is shown as is.
	const stateLabel = (state: string) =>
		(TENANT_LIFECYCLE_STATES as readonly string[]).includes(state)
			? t(`tn.state.${state as TenantLifecycleState}`)
			: state;
	const nameOf = (tenantId: string) =>
		context.tenants.find((tenant) => tenant.id === tenantId)?.name ?? tenantId;

	function resultText(result: PreviewResult): string {
		switch (result.kind) {
			case 'invalid':
				return t(`td.try.result.invalid.${result.reason}`);
			case 'single_tenant':
				return t('td.try.result.single_tenant', { tenant: result.tenantId ?? '—' });
			case 'common_entry':
				return t('td.try.result.common_entry');
			case 'admin_ui':
				return t('td.try.result.admin_ui');
			case 'tenant':
				return t(`td.try.result.tenant.${result.via}`, { tenant: tenantName(result) });
			case 'naked_domain':
				return t('td.try.result.naked_domain');
			case 'unknown':
				return t(`td.try.result.unknown.${result.reason}`);
			case 'not_found':
				switch (result.reason) {
					case 'no_domain':
						return t('td.try.result.not_found.no_domain');
					case 'unknown_tenant':
						return t('td.try.result.not_found.unknown_tenant', {
							id: preview?.host.slice(0, -((context.baseDomain?.length ?? 0) + 1)) ?? ''
						});
					case 'domain_inactive':
						return t('td.try.result.not_found.domain_inactive', {
							host: result.domain?.hostname ?? '',
							tenant: nameOf(result.domain?.tenantId ?? ''),
							status: result.domain?.status ?? ''
						});
				}
		}
	}

	const tone = (outcome: StepOutcome) =>
		outcome === 'matched'
			? 'success'
			: outcome === 'unknown'
				? 'warning'
				: outcome === 'skipped'
					? 'neutral'
					: 'neutral';

	const resultTone = $derived.by(() => {
		if (!preview) return 'neutral';
		switch (preview.result.kind) {
			case 'tenant':
				return preview.result.active ? 'success' : 'warning';
			case 'single_tenant':
				return 'success';
			case 'common_entry':
			case 'admin_ui':
				return 'info';
			case 'naked_domain':
			case 'unknown':
				return 'warning';
			default:
				return 'danger';
		}
	});
	const resultIcon = $derived(
		resultTone === 'success'
			? 'checkCircle'
			: resultTone === 'danger'
				? 'warningCircle'
				: resultTone === 'warning'
					? 'warning'
					: 'info'
	);
</script>

<Card title={t('td.try.title')} description={t('td.try.desc')}>
	<div class="tester">
		<TextField
			label={t('td.try.label')}
			bind:value={input}
			placeholder={context.baseDomain
				? t('td.try.placeholder', { base: context.baseDomain })
				: t('td.try.placeholderNoBase')}
			hint={t('td.try.hint')}
			autocomplete="off"
			spellcheck={false}
			disabled={loading}
		/>

		{#if !preview}
			<p class="tester__empty">{t('td.try.empty')}</p>
		{:else}
			<div class="outcome" aria-live="polite">
				{#if preview.steps.length > 0 && !singleTenant}
					<h3 class="outcome__title">{t('td.try.trace')}</h3>
					<ol class="trace">
						{#each preview.steps as step, index (step.id)}
							<li class="trace__step" class:trace__step--decided={step.outcome === 'matched'}>
								<span class="trace__number" aria-hidden="true">{index + 1}</span>
								<span class="trace__name">{t(`td.order.step.${step.id}.title`)}</span>
								<Badge tone={tone(step.outcome)} size="sm" dot={step.outcome === 'matched'}>
									{t(`td.try.step.${step.outcome}`)}
								</Badge>
							</li>
						{/each}
					</ol>
				{/if}

				<div class="result result--{resultTone}" data-result={preview.result.kind}>
					<span class="result__icon" aria-hidden="true"><Icon name={resultIcon} /></span>
					<div class="result__body">
						<p class="result__text">{resultText(preview.result)}</p>
						{#if preview.result.kind === 'tenant' && preview.result.tenant?.lifecycleState}
							<p class="result__state">
								{t('td.try.tenantState', {
									state: stateLabel(preview.result.tenant.lifecycleState)
								})}
								{#if !preview.result.active}
									<span class="result__warn">{t('td.try.tenantStateWarning')}</span>
								{/if}
							</p>
						{/if}
						{#if visitor && preview.result.kind !== 'invalid'}
							<p class="result__visitor">
								<span class="result__visitorLabel">{t('td.try.visitor')}</span>
								{t(`td.try.visitor.${visitor}`)}
							</p>
							{#if preview.result.kind === 'tenant' && (visitor === 'tenant_login' || visitor === 'discover_first')}
								<p class="result__note">{t('td.try.visitorNote')}</p>
							{/if}
						{/if}
					</div>
				</div>
				<p class="tester__note">{t('td.try.behaviourUnsaved')}</p>
			</div>
		{/if}
	</div>
</Card>

<style>
	.tester {
		display: grid;
		gap: var(--space-field);
	}

	.tester__empty,
	.tester__note {
		margin: 0;
		font-size: var(--fs-caption);
		color: var(--text-muted);
	}

	.outcome {
		display: grid;
		gap: var(--space-related);
	}

	.outcome__title {
		margin: 0;
		font-size: var(--fs-label);
		font-weight: var(--fw-semibold);
		color: var(--text-secondary);
	}

	.trace {
		display: grid;
		gap: 4px;
		margin: 0;
		padding: 0;
		list-style: none;
	}

	.trace__step {
		display: grid;
		grid-template-columns: auto 1fr auto;
		gap: var(--space-related);
		align-items: center;
		padding: 6px 8px;
		border-radius: var(--radius-sm);
		color: var(--text-secondary);
		font-size: var(--fs-caption);
	}

	.trace__step--decided {
		background: var(--bg-subtle);
		color: var(--text-primary);
		font-weight: var(--fw-semibold);
	}

	.trace__number {
		display: grid;
		place-items: center;
		width: 20px;
		height: 20px;
		border: 1px solid var(--border);
		border-radius: var(--radius-round);
		font-size: var(--fs-small);
		font-weight: var(--fw-bold);
		color: var(--text-muted);
	}

	.trace__name {
		min-width: 0;
	}

	/* The answer: a filled box in the tone of the outcome, the icon beside the text (no edge bar). */
	.result {
		display: grid;
		grid-template-columns: auto 1fr;
		gap: var(--space-related);
		padding: var(--note-pad-y) var(--note-pad-x);
		border: 1px solid var(--border-subtle);
		border-radius: var(--radius-md);
		background: var(--bg-subtle);
	}

	.result--success {
		background: var(--success-bg);
	}

	.result--info {
		background: var(--info-bg);
	}

	.result--warning {
		background: var(--warning-bg);
	}

	.result--danger {
		background: var(--danger-bg);
	}

	.result__icon {
		display: inline-flex;
		margin-top: 2px;
		--icon-size: var(--icon-md);
	}

	.result--success .result__icon {
		color: var(--success);
	}

	.result--info .result__icon {
		color: var(--info);
	}

	.result--warning .result__icon {
		color: var(--warning);
	}

	.result--danger .result__icon {
		color: var(--danger);
	}

	.result__body {
		display: grid;
		gap: 4px;
		min-width: 0;
	}

	.result__text {
		margin: 0;
		font-size: var(--fs-body);
		font-weight: var(--fw-semibold);
		overflow-wrap: anywhere;
	}

	.result__state,
	.result__note {
		margin: 0;
		font-size: var(--fs-caption);
		color: var(--text-muted);
	}

	.result__visitor {
		margin: 0;
		font-size: var(--fs-caption);
		line-height: var(--lh-body);
		color: var(--text-secondary);
	}

	.result__warn {
		display: block;
		color: var(--warning-text);
	}

	.result__visitorLabel {
		display: block;
		font-size: var(--fs-small);
		color: var(--text-muted);
	}
</style>

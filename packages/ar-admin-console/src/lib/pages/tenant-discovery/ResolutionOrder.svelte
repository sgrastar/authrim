<script lang="ts">
	import { t, type MessageKey } from '#lib/i18n/i18n.svelte.js';
	import Card from '#lib/ui/patterns/Card.svelte';
	import DetailItem from '#lib/ui/patterns/DetailItem.svelte';
	import DetailList from '#lib/ui/patterns/DetailList.svelte';
	import Link from '#lib/ui/primitives/Link.svelte';
	import type { PreviewContext, StepId } from './resolution-preview';

	/**
	 * The rules a hostname is checked against, in the order the middleware applies them, with
	 * where each is set; under them, what this environment is (base domain, shared hosts, how
	 * many tenants and active custom domains), so the rules read against real names.
	 */
	interface Props {
		context: PreviewContext;
		loading?: boolean;
		singleTenant?: boolean;
	}

	let { context, loading = false, singleTenant = false }: Props = $props();

	const STEPS: readonly { id: StepId; where?: { href: string; label: MessageKey } }[] = [
		{ id: 'ui_host', where: { href: '/admin/settings/general', label: 'td.order.where.general' } },
		{ id: 'naked_domain' },
		{
			id: 'subdomain',
			where: { href: '/admin/platform/tenants/list', label: 'td.order.where.tenants' }
		},
		{
			// Custom domains are managed on each tenant's page, reached from the list.
			id: 'custom_domain',
			where: { href: '/admin/platform/tenants/list', label: 'td.order.where.domains' }
		}
	];

	const base = $derived(context.baseDomain ?? 'auth.example.com');
	const activeDomains = $derived(
		context.domains.filter((domain) => domain.isActive && domain.status === 'active').length
	);
</script>

<Card title={t('td.order.title')} description={t('td.order.desc')}>
	<ol class="order">
		{#each STEPS as step, index (step.id)}
			<li class="order__step">
				<span class="order__number" aria-hidden="true">{index + 1}</span>
				<div class="order__body">
					<h3 class="order__title">{t(`td.order.step.${step.id}.title`)}</h3>
					<p class="order__text">{t(`td.order.step.${step.id}.body`, { base })}</p>
					{#if step.where}
						<p class="order__where">
							<span class="order__whereLabel">{t('td.order.where')}:</span>
							<Link href={step.where.href}>{t(step.where.label)}</Link>
						</p>
					{/if}
				</div>
			</li>
		{/each}
	</ol>
	<p class="order__then">{t('td.order.then')}</p>

	<div class="env">
		<h3 class="env__title">{t('td.env.title')}</h3>
		<DetailList size="sm" columns={2}>
			<DetailItem label={t('td.env.baseDomain')}>
				{#if loading}
					…
				{:else if singleTenant}
					<span class="env__muted">{t('td.env.none')}</span>
				{:else if context.baseDomain}
					<code class="env__code">{context.baseDomain}</code>
				{:else}
					<span class="env__muted">{t('td.env.unknown')}</span>
				{/if}
			</DetailItem>
			<DetailItem label={t('td.env.uiHosts')}>
				{#if loading}
					…
				{:else if context.uiHosts.length === 0}
					<span class="env__muted">{singleTenant ? t('td.env.none') : t('td.env.unknown')}</span>
				{:else}
					{#each context.uiHosts as host (host)}<code class="env__code">{host}</code>{/each}
				{/if}
			</DetailItem>
			<DetailItem label={t('td.env.tenants')}>{loading ? '…' : context.tenants.length}</DetailItem>
			<DetailItem label={t('td.env.domains')}>
				{#if loading}
					…
				{:else if !context.domainsKnown}
					<span class="env__muted">{t('td.env.unknown')}</span>
				{:else}
					{activeDomains}
				{/if}
			</DetailItem>
		</DetailList>
	</div>
</Card>

<style>
	.order {
		display: grid;
		gap: var(--space-field);
		margin: 0;
		padding: 0;
		list-style: none;
	}

	.order__step {
		display: grid;
		grid-template-columns: auto 1fr;
		gap: var(--space-related);
		align-items: start;
	}

	/* A plain numbered mark: the order is the message, not a colour. */
	.order__number {
		display: grid;
		place-items: center;
		width: 26px;
		height: 26px;
		border: 1px solid var(--border);
		border-radius: var(--radius-round);
		background: var(--bg-subtle);
		color: var(--text-secondary);
		font-size: var(--fs-caption);
		font-weight: var(--fw-bold);
	}

	.order__body {
		display: grid;
		gap: 2px;
		min-width: 0;
	}

	.order__title {
		margin: 0;
		font-size: var(--fs-body);
		font-weight: var(--fw-semibold);
	}

	.order__text,
	.order__then {
		margin: 0;
		font-size: var(--fs-caption);
		line-height: var(--lh-body);
		color: var(--text-secondary);
	}

	.order__where {
		margin: 2px 0 0;
		font-size: var(--fs-small);
	}

	.order__whereLabel {
		margin-inline-end: 4px;
		color: var(--text-muted);
	}

	.order__then {
		margin-top: var(--space-field);
		padding-top: var(--space-related);
		border-top: 1px solid var(--border-subtle);
	}

	.env {
		margin-top: var(--space-field);
	}

	.env__title {
		margin: 0 0 var(--space-related);
		font-size: var(--fs-label);
		font-weight: var(--fw-semibold);
		color: var(--text-secondary);
	}

	.env__code {
		display: inline-block;
		margin-inline-end: 6px;
		font-size: var(--fs-caption);
		overflow-wrap: anywhere;
	}

	.env__muted {
		color: var(--text-muted);
	}
</style>

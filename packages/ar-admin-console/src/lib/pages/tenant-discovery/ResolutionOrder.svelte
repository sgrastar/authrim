<script lang="ts">
	import { t, type MessageKey } from '#lib/i18n/i18n.svelte.js';
	import Icon from '#lib/ui/icons/Icon.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import InfoTip from '#lib/ui/primitives/InfoTip.svelte';
	import Link from '#lib/ui/primitives/Link.svelte';
	import type { PreviewContext, StepId } from './resolution-preview';

	/**
	 * The rules a hostname is checked against, in the order the middleware applies them: a
	 * numbered step for each, an arrow between them (the first that applies decides), and on
	 * each step what this environment has for it right now (the shared hosts, the base domain
	 * and whether it names the primary tenant, the tenants' addresses, the active custom
	 * domains) and where that is set. The longer explanation of each rule sits behind a "?".
	 */
	interface Props {
		context: PreviewContext;
		loading?: boolean;
		singleTenant?: boolean;
	}

	let { context, loading = false, singleTenant = false }: Props = $props();

	/** How many tenant addresses or custom domains are listed before "and n more". */
	const SHOWN = 5;
	const SETTINGS_GENERAL = '/admin/settings/general';
	const TENANT_LIST = '/admin/platform/tenants/list';

	const STEPS: readonly {
		id: StepId;
		/**
		 * Where the rule's names are set: a page, the deployment alone, or the deployment with a
		 * note that the host shown is the login URL tenant info advertises, which a platform
		 * setting the console does not offer yet (`tenant.ui_base_url`) may replace while the host
		 * the middleware reserves stays `UI_URL`.
		 */
		where: { href: string; label: MessageKey } | 'deployment' | 'deployment_or_setting';
	}[] = [
		{ id: 'ui_host', where: 'deployment_or_setting' },
		{ id: 'naked_domain', where: 'deployment' },
		{ id: 'subdomain', where: { href: TENANT_LIST, label: 'td.order.where.tenants' } },
		// Custom domains are managed on each tenant's own page, reached from the list.
		{ id: 'custom_domain', where: { href: TENANT_LIST, label: 'td.order.where.domains' } }
	];

	/** The base domain for the explanations; the example when it could not be read. */
	const base = $derived(context.baseDomain ?? 'auth.example.com');
	const activeTenants = $derived(
		context.tenants.filter((tenant) => tenant.lifecycleState === 'active')
	);
	const reservedHosts = $derived(new Set([...context.uiHosts, ...context.adminHosts]));
	/**
	 * The addresses the subdomain rule matches: a reserved host (the shared sign-in or admin
	 * host) is decided by the first rule, so a tenant whose address is one of them is left out.
	 */
	const subdomainHosts = $derived(
		activeTenants
			.map((tenant) => `${tenant.id}.${context.baseDomain}`)
			.filter((host) => !reservedHosts.has(host))
	);
	/**
	 * The custom domains the lookup resolves, one entry per hostname (tenants sharing a store can
	 * report a domain twice): a registration under the base domain is never looked up (the
	 * subdomain rule decides those hosts), and one owned by a tenant that is not active does not
	 * resolve, so both are left out of the examples. Needs the base domain to tell them apart.
	 */
	const activeDomainHosts = $derived.by(() => {
		const activeIds = new Set(activeTenants.map((tenant) => tenant.id));
		const hosts: string[] = [];
		for (const domain of context.domains) {
			if (!domain.isActive || domain.status !== 'active') continue;
			if (!context.baseDomain) continue;
			if (
				domain.hostname === context.baseDomain ||
				domain.hostname.endsWith(`.${context.baseDomain}`)
			) {
				continue;
			}
			if (context.tenantsKnown && !activeIds.has(domain.tenantId)) continue;
			// A reserved host is decided by the first rule, as the tester says.
			if (reservedHosts.has(domain.hostname)) continue;
			hosts.push(domain.hostname);
		}
		// One entry per hostname: tenants sharing a store can report a domain twice.
		return [...new Set(hosts)];
	});
	/** Whether any registration is active at all; an empty inventory needs no base domain. */
	const anyActiveDomain = $derived(
		context.domains.some((domain) => domain.isActive && domain.status === 'active')
	);
	/** The admin hosts the first rule reserves too; what a visit meets there depends on the path. */
	const adminOnlyHosts = $derived(
		context.adminHosts.filter((host) => !context.uiHosts.includes(host))
	);
	const nakedTenant = $derived(
		context.nakedDomainTenantId
			? (context.tenants.find((tenant) => tenant.id === context.nakedDomainTenantId)?.name ??
					context.nakedDomainTenantId)
			: null
	);
	const more = (count: number) => Math.max(0, count - SHOWN);
</script>

<Card title={t('td.order.title')} description={t('td.order.desc')}>
	<ol class="order">
		{#each STEPS as step, index (step.id)}
			{@const title = t(`td.order.step.${step.id}.title`)}
			<li class="order__step">
				<span class="order__number" aria-hidden="true">{index + 1}</span>
				<div class="order__body">
					<h3 class="order__title">
						{title}
						<InfoTip
							label="{t('common.moreInfo')}: {title}"
							text={t(`td.order.step.${step.id}.body`, { base })}
						/>
					</h3>

					<!-- What this environment has for the rule, right now. -->
					<p class="order__now">
						<span class="order__nowLabel">{t('td.order.now')}:</span>
						{#if loading}
							…
						{:else if step.id === 'ui_host'}
							{#if singleTenant}
								<!-- The sole tenant is decided before any host rule. -->
								<span class="order__muted">{t('td.env.none')}</span>
							{:else if context.uiHosts.length === 0 && adminOnlyHosts.length === 0}
								<span class="order__muted">{t('td.env.unknown')}</span>
							{:else}
								{#each context.uiHosts as host (host)}<code class="order__code">{host}</code>{/each}
								{#if adminOnlyHosts.length > 0}
									<span class="order__muted">{t('td.order.adminHosts')}:</span>
									{#each adminOnlyHosts as host (host)}<code class="order__code">{host}</code
										>{/each}
								{/if}
							{/if}
						{:else if step.id === 'naked_domain'}
							{#if singleTenant}
								<span class="order__muted">{t('td.env.none')}</span>
							{:else if !context.baseDomain}
								<span class="order__muted">{t('td.env.unknown')}</span>
							{:else}
								<code class="order__code">{context.baseDomain}</code>
								{#if nakedTenant}
									{t('td.order.naked.tenant', { tenant: nakedTenant })}
								{:else}
									<span class="order__muted">{t('td.order.naked.unknown')}</span>
								{/if}
							{/if}
						{:else if step.id === 'subdomain'}
							{#if singleTenant}
								<span class="order__muted">{t('td.env.none')}</span>
							{:else if !context.tenantsKnown}
								<span class="order__muted">{t('td.env.unknown')}</span>
							{:else if activeTenants.length === 0}
								<span class="order__muted">{t('td.order.noTenants')}</span>
							{:else if !context.baseDomain}
								<!-- Unread: the example domain is for the explanations only, never shown as data. -->
								<span class="order__muted">{t('td.env.unknown')}</span>
							{:else if subdomainHosts.length === 0}
								<!-- Every tenant's address is a reserved host, decided by the first rule. -->
								<span class="order__muted">{t('td.env.none')}</span>
							{:else}
								<!-- The host this rule matches: the ID label under the base domain. -->
								{#each subdomainHosts.slice(0, SHOWN) as host (host)}
									<code class="order__code">{host}</code>
								{/each}
								{#if more(subdomainHosts.length) > 0}
									<span class="order__muted">
										{t('td.order.more', { n: more(subdomainHosts.length) })}
									</span>
								{/if}
							{/if}
						{:else if singleTenant}
							<!-- Single-tenant mode never looks custom domains up. -->
							<span class="order__muted">{t('td.env.none')}</span>
						{:else if !context.domainsKnown}
							<span class="order__muted">{t('td.env.unknown')}</span>
						{:else if !anyActiveDomain}
							<span class="order__muted">{t('td.env.none')}</span>
						{:else if !context.baseDomain}
							<!-- Without the base domain, a registration under it cannot be told apart. -->
							<span class="order__muted">{t('td.env.unknown')}</span>
						{:else if activeDomainHosts.length === 0}
							<span class="order__muted">{t('td.env.none')}</span>
						{:else}
							{#each activeDomainHosts.slice(0, SHOWN) as host (host)}
								<code class="order__code">{host}</code>
							{/each}
							{#if more(activeDomainHosts.length) > 0}
								<span class="order__muted">
									{t('td.order.more', { n: more(activeDomainHosts.length) })}
								</span>
							{/if}
						{/if}
					</p>

					<p class="order__where">
						<span class="order__whereLabel">{t('td.order.where')}:</span>
						{#if step.where === 'deployment'}
							<span class="order__muted">{t('td.order.where.deployment')}</span>
						{:else if step.where === 'deployment_or_setting'}
							<span class="order__muted">{t('td.order.where.deploymentOrSetting')}</span>
						{:else}
							<Link href={step.where.href}>{t(step.where.label)}</Link>
						{/if}
					</p>
				</div>
			</li>
			{#if index < STEPS.length - 1}
				<li class="order__arrow" aria-hidden="true"><Icon name="arrowDown" /></li>
			{/if}
		{/each}
	</ol>
	<p class="order__then">
		{t('td.order.then')}
		<Link href={SETTINGS_GENERAL}>{t('td.order.then.where')}</Link>
	</p>
</Card>

<style>
	.order {
		display: grid;
		gap: var(--space-related);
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

	/* The arrow sits under the number, so the eye runs down the marks. */
	.order__arrow {
		display: grid;
		place-items: center;
		width: 26px;
		color: var(--text-muted);
	}

	.order__body {
		display: grid;
		gap: 2px;
		min-width: 0;
	}

	.order__title {
		display: flex;
		align-items: center;
		gap: 4px;
		margin: 0;
		font-size: var(--fs-body);
		font-weight: var(--fw-semibold);
	}

	.order__now,
	.order__where {
		margin: 0;
		font-size: var(--fs-small);
		line-height: var(--lh-body);
	}

	.order__nowLabel,
	.order__whereLabel {
		margin-inline-end: 4px;
		color: var(--text-muted);
	}

	.order__code {
		display: inline-block;
		margin-inline-end: 6px;
		font-size: var(--fs-caption);
		overflow-wrap: anywhere;
	}

	.order__muted {
		color: var(--text-muted);
	}

	.order__then {
		margin: var(--space-field) 0 0;
		padding-top: var(--space-related);
		border-top: 1px solid var(--border-subtle);
		font-size: var(--fs-caption);
		line-height: var(--lh-body);
		color: var(--text-secondary);
	}
</style>

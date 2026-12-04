<script lang="ts">
	import { untrack } from 'svelte';
	import { tenantsAccess, type AdminAccess } from '#lib/access/access.js';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import type { SettingsClient } from '#lib/api/settings.js';
	import type { TenantDomainsClient } from '#lib/api/tenant-domains.js';
	import type { TenantInfoClient } from '#lib/api/tenant-info.js';
	import type { TenantsClient } from '#lib/api/tenants.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { TENANT_DISCOVERY } from '#lib/settings/placement.js';
	import SettingsPage from '#lib/settings/SettingsPage.svelte';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import HostTester from './HostTester.svelte';
	import ResolutionOrder from './ResolutionOrder.svelte';
	import {
		baseDomainFromIssuer,
		entryBehaviourFrom,
		hostOfUrl,
		type EntryBehaviour,
		type PreviewContext
	} from './resolution-preview';

	/**
	 * Platform → Tenants → Tenant discovery. Three parts, top to bottom:
	 * - how a request is mapped to a tenant (the order of rules, read from the environment: the
	 *   base domain off a tenant's issuer, the shared sign-in hosts off its info);
	 * - a hostname to try, answered from the tenants and custom domains as read;
	 * - the platform's settings for the common entry (`TENANT_DISCOVERY`): how a visitor finds
	 *   their tenant, and what the tenant-finding page says.
	 * The environment is read once; a settings save reads the behaviour again so the tester
	 * answers with what is saved.
	 */
	interface Props {
		settings: SettingsClient;
		tenants: TenantsClient;
		domains: TenantDomainsClient;
		info: TenantInfoClient;
		/** Who is looking; the signed-in admin unless given (Storybook). */
		access?: AdminAccess;
	}

	let { settings, tenants, domains, info, access }: Props = $props();
	const who = $derived(access ?? adminAccess.current);
	// The tenant list and the platform's custom domains need the system administrator's reach;
	// a scoped list would make the preview wrong, so it is not shown without it.
	const canPreview = $derived(tenantsAccess(who).read);

	type Phase = 'loading' | 'ready' | 'partial' | 'failed';
	let phase = $state<Phase>('loading');
	let singleTenant = $state(false);
	const EMPTY: PreviewContext = {
		singleTenant: false,
		baseDomain: null,
		uiHosts: [],
		adminHosts: [],
		nakedDomainTenantId: null,
		tenants: [],
		tenantsKnown: false,
		domains: [],
		domainsKnown: false
	};
	/** Whether the deployment runs the login UI (tenant info); null while unread. */
	let loginUi = $state<boolean | null>(null);
	let context = $state<PreviewContext>(EMPTY);
	/** The platform's saved behaviour; null while unread or unreadable (the tester says so). */
	let behaviour = $state<EntryBehaviour | null>(null);

	async function readBehaviour(): Promise<void> {
		try {
			const read = await settings.get({ level: 'platform' }, 'login-entry');
			behaviour = entryBehaviourFrom(read.values);
		} catch {
			// The tester still names the tenant; what the visitor meets is reported as unknown.
			behaviour = null;
		}
	}

	async function load(): Promise<void> {
		phase = 'loading';
		const [tenantList, domainList] = await Promise.allSettled([tenants.list(), domains.listAll()]);
		const next: PreviewContext = { ...EMPTY };
		let failures = 0;
		if (tenantList.status === 'fulfilled') {
			singleTenant = tenantList.value.singleTenantMode;
			next.singleTenant = singleTenant;
			next.tenantsKnown = true;
			next.tenants = tenantList.value.tenants.map((tenant) => ({
				id: tenant.id,
				name: tenant.name,
				lifecycleState: tenant.lifecycleState,
				isDefault: tenant.isDefault
			}));
		} else failures++;
		if (domainList.status === 'fulfilled') {
			next.domains = domainList.value.domains.map((domain) => ({
				hostname: domain.hostname,
				tenantId: domain.tenantId,
				isActive: domain.isActive,
				status: domain.status
			}));
			next.domainsKnown = true;
		} else failures++;

		// The base domain is read off a tenant's info: an active tenant whose issuer is its own
		// subdomain gives it directly; the primary tenant on the naked domain (its issuer is the
		// bare base domain) gives it too, and says the base domain names that tenant. The shared
		// hosts, the admin host and whether the login UI runs are the same for every tenant: the
		// first read gives them. Active tenants first; others are read when there is no active one
		// (the info of any existing tenant can be read). A read that fails does not stop the rest.
		const byState = [...next.tenants].sort(
			(a, b) => Number(b.lifecycleState === 'active') - Number(a.lifecycleState === 'active')
		);
		let nakedIssuer: { tenantId: string; host: string } | null = null;
		let infoFailed = false;
		for (const tenant of byState.slice(0, 3)) {
			try {
				const read = await info.get(tenant.id);
				loginUi = read.components.loginUi;
				next.uiHosts = hosts([read.sharedLoginUrl, read.discoverUrl]);
				next.adminHosts = hosts([read.adminUrl]);
				if (singleTenant) break;
				const base = baseDomainFromIssuer(read.issuer, tenant.id);
				if (base) {
					next.baseDomain = base;
					break;
				}
				const issuerHost = hostOfUrl(read.issuer);
				if (tenant.isDefault && issuerHost) nakedIssuer = { tenantId: tenant.id, host: issuerHost };
			} catch {
				infoFailed = true;
			}
		}
		// Without a readable info the base domain (multi-tenant) or whether the login UI runs
		// (single-tenant) stays unknown: the admin is offered "Read again".
		if (infoFailed && (singleTenant || !next.baseDomain)) failures++;
		if (
			!singleTenant &&
			nakedIssuer &&
			(!next.baseDomain || next.baseDomain === nakedIssuer.host)
		) {
			// The primary tenant's issuer is the bare base domain: the base domain names it.
			next.baseDomain = nakedIssuer.host;
			next.nakedDomainTenantId = nakedIssuer.tenantId;
		}
		// The primary tenant's own issuer host stays a tenant address: the middleware exempts it
		// from the reserved hosts (shared sign-in and admin console), and only it.
		if (next.baseDomain) {
			const base = next.baseDomain;
			const primary = next.tenants.find((t) => t.isDefault)?.id;
			const primaryIssuer = primary
				? primary === next.nakedDomainTenantId
					? base
					: `${primary}.${base}`
				: null;
			// isReservedUiHost exempts the primary issuer from the login-host check, and the bare
			// base domain (naked issuer) from both checks; an admin host on the primary tenant's
			// subdomain stays reserved.
			next.uiHosts = next.uiHosts.filter((host) => host !== primaryIssuer);
			if (primaryIssuer === base) {
				next.adminHosts = next.adminHosts.filter((host) => host !== base);
			}
		}
		await readBehaviour();
		context = next;
		phase = failures === 0 ? 'ready' : tenantList.status === 'rejected' ? 'failed' : 'partial';
	}

	$effect(() => {
		if (canPreview) untrack(() => void load());
	});

	// After a save the tester answers with the saved behaviour.
	let wasSaving = false;
	function onSettingsState(state: { dirty: boolean; saving: boolean }): void {
		if (wasSaving && !state.saving) void readBehaviour();
		wasSaving = state.saving;
	}

	/** Distinct hostnames of URLs, lowercase. */
	const hosts = (urls: (string | null)[]) =>
		urls
			.map(hostOfUrl)
			.filter((host): host is string => host !== null)
			.filter((host, index, all) => all.indexOf(host) === index);

	const activeTenantCount = $derived(
		context.tenants.filter((tenant) => tenant.lifecycleState === 'active').length
	);
</script>

<Page>
	<PageHeader title={t('nav.auth.discovery')} description={t('td.page.desc')} />

	{#if !canPreview}
		<!-- The tenant list and custom domains need the system administrator's reach; the settings below have their own permissions. -->
		<Callout tone="info" title={t('td.env.noPreview.title')}>{t('td.env.noPreview.body')}</Callout>
	{:else}
		{#if phase !== 'loading' && singleTenant}
			<Callout tone="info" title={t('td.env.single.title')}>{t('td.env.single.body')}</Callout>
		{/if}
		{#if phase === 'failed' || phase === 'partial'}
			<Callout tone="warning" title={t('td.env.loadFailed.title')} live>
				{t('td.env.loadFailed.body')}
				<div class="retry"><Button size="sm" onclick={load}>{t('td.env.retry')}</Button></div>
			</Callout>
		{/if}

		<ResolutionOrder {context} loading={phase === 'loading'} {singleTenant} />

		<HostTester
			{context}
			{behaviour}
			{activeTenantCount}
			{loginUi}
			loading={phase === 'loading'}
			{singleTenant}
		/>
	{/if}

	<SettingsPage
		page={TENANT_DISCOVERY}
		client={settings}
		target={{ level: 'platform' }}
		{access}
		framed={false}
		onstate={onSettingsState}
	/>
</Page>

<style>
	.retry {
		margin-top: var(--space-related);
	}
</style>

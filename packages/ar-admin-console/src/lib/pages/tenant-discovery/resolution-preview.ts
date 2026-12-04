/**
 * How Authrim decides which tenant a request is for, replayed in the console for one hostname,
 * so an administrator can see which tenant would be chosen and why before anyone visits it.
 *
 * It follows ar-lib-core's request-context middleware (`validateHostHeader` in utils/issuer.ts,
 * `resolveTenantFromVanityHost` in services/tenant-vanity-domain-resolver.ts), in this order:
 *   1. the shared sign-in UI's own hosts never name a tenant: the visitor is on the common entry;
 *   2. the base domain itself (`auth.example.com`) names the primary tenant only where the
 *      deployment allows it (`NAKED_DOMAIN_AS_ISSUER`), which the console cannot read;
 *   3. a host under the base domain names a tenant by its first label (`acme.auth.example.com`);
 *      one more label (`x.acme.auth.example.com`) is refused, and custom domains are never
 *      consulted for a host under the base domain;
 *   4. any other host is looked up among the custom domains; only an active one counts.
 * Nothing here calls the API: the page gives it what it has read.
 */

export type TenantState = string | undefined;

export interface PreviewTenant {
	id: string;
	name: string;
	lifecycleState?: TenantState;
	/** The primary tenant (the one the base domain itself may name). */
	isDefault?: boolean;
}

export interface PreviewDomain {
	hostname: string;
	tenantId: string;
	/** Only an active domain resolves; a pending or failed one is known but does not count. */
	isActive: boolean;
	status: string;
}

export interface PreviewContext {
	/** Tenants have no addresses of their own: every host is the one tenant. */
	singleTenant: boolean;
	/**
	 * `BASE_DOMAIN` of the deployment, read off a tenant's issuer; null when it could not be
	 * (no tenant with its own subdomain was readable), in which case nothing can be told.
	 */
	baseDomain: string | null;
	/**
	 * Hosts of the shared sign-in UI (the login UI and the tenant-finding page), less the primary
	 * tenant's own issuer host, which the middleware exempts (it stays a tenant address).
	 */
	uiHosts: readonly string[];
	/** Host of the admin console (`ADMIN_UI_URL`): reserved too, and not a sign-in page. */
	adminHosts: readonly string[];
	/**
	 * The tenant the base domain itself names (`NAKED_DOMAIN_AS_ISSUER`: the primary tenant's
	 * issuer is the bare base domain); null when the console has no evidence either way.
	 */
	nakedDomainTenantId: string | null;
	tenants: readonly PreviewTenant[];
	/** The tenant list was read; false when that read failed (then none is known). */
	tenantsKnown: boolean;
	domains: readonly PreviewDomain[];
	/** The custom domains were read; false when that read failed (then none is known). */
	domainsKnown: boolean;
}

export type StepId = 'ui_host' | 'naked_domain' | 'subdomain' | 'custom_domain';

/**
 * What one step of the order did for this hostname:
 *   matched  — this step decided;
 *   passed   — looked, nothing for this host, on to the next;
 *   skipped  — not consulted for this host (custom domains under the base domain);
 *   unknown  — the step applies but the console cannot tell the outcome.
 */
export type StepOutcome = 'matched' | 'passed' | 'skipped' | 'unknown';

export interface PreviewStep {
	id: StepId;
	outcome: StepOutcome;
}

export type PreviewResult =
	/** Refused as malformed (400): `sub_subdomain` is a second label under the base domain. */
	| { kind: 'invalid'; reason: 'empty' | 'format' | 'sub_subdomain' }
	| { kind: 'single_tenant'; tenantId: string | null }
	| { kind: 'common_entry' }
	/** The admin console's own host: reserved, serves the console, never a tenant. */
	| { kind: 'admin_ui' }
	| {
			kind: 'tenant';
			tenantId: string;
			tenant: PreviewTenant | null;
			via: 'subdomain' | 'custom_domain' | 'naked_domain';
			/**
			 * The runtime resolves only an active tenant: one in another state (suspended,
			 * provisioning, deleting) is known to own the address but gets "not found".
			 */
			active: boolean;
	  }
	| { kind: 'naked_domain' }
	| {
			kind: 'not_found';
			reason: 'unknown_tenant' | 'domain_inactive' | 'no_domain';
			/** For `domain_inactive`: the domain that would resolve once active. */
			domain?: PreviewDomain;
	  }
	/**
	 * The console cannot tell: `base_domain` when no base domain could be read, `domains` when
	 * the custom domains could not be read and the host is none of the other rules'.
	 */
	| { kind: 'unknown'; reason: 'base_domain' | 'domains' };

export interface Preview {
	host: string;
	steps: PreviewStep[];
	result: PreviewResult;
}

const HOST_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

/**
 * The host as the middleware sees it: lowercase, without scheme, path, query, fragment, user
 * information or port. A URL is parsed as one; a bare host (with or without a port) as is.
 */
export function normalizeHost(input: string): string {
	let value = input.trim().toLowerCase();
	if (/^[a-z][a-z0-9+.-]*:\/\//.test(value)) {
		try {
			value = new URL(value).hostname;
		} catch {
			return '';
		}
	} else {
		value = value.split(/[/?#]/)[0] ?? '';
		value = value.split(':')[0] ?? '';
	}
	// A trailing dot is kept: the middleware's host pattern refuses it (invalid_format).
	return value;
}

export function previewHost(input: string, context: PreviewContext): Preview {
	const host = normalizeHost(input);
	const steps: PreviewStep[] = [];
	const step = (id: StepId, outcome: StepOutcome) => steps.push({ id, outcome });
	const done = (result: PreviewResult): Preview => ({ host, steps, result });

	if (!host) return done({ kind: 'invalid', reason: 'empty' });
	if (!HOST_PATTERN.test(host) || host.length > 253)
		return done({ kind: 'invalid', reason: 'format' });

	// Single-tenant mode: every host is the one tenant.
	if (context.singleTenant) {
		const only = context.tenants.find((tenant) => tenant.id === 'default') ?? context.tenants[0];
		return done({ kind: 'single_tenant', tenantId: only?.id ?? null });
	}
	// Without the base domain no rule can be applied.
	if (!context.baseDomain) return done({ kind: 'unknown', reason: 'base_domain' });
	const base = context.baseDomain.toLowerCase();
	const uiHosts = context.uiHosts.map((h) => h.toLowerCase());

	if (context.adminHosts.map((h) => h.toLowerCase()).includes(host)) {
		step('ui_host', 'matched');
		return done({ kind: 'admin_ui' });
	}
	if (uiHosts.includes(host)) {
		step('ui_host', 'matched');
		return done({ kind: 'common_entry' });
	}
	step('ui_host', 'passed');

	if (host === base) {
		if (context.nakedDomainTenantId) {
			step('naked_domain', 'matched');
			const tenant =
				context.tenants.find((candidate) => candidate.id === context.nakedDomainTenantId) ?? null;
			return done({
				kind: 'tenant',
				tenantId: context.nakedDomainTenantId,
				tenant,
				via: 'naked_domain',
				active: tenant ? isActive(tenant) : true
			});
		}
		step('naked_domain', 'unknown');
		return done({ kind: 'naked_domain' });
	}
	step('naked_domain', 'passed');

	if (host.endsWith(`.${base}`)) {
		const label = host.slice(0, -(base.length + 1));
		step('subdomain', 'matched');
		step('custom_domain', 'skipped');
		if (label.includes('.')) return done({ kind: 'invalid', reason: 'sub_subdomain' });
		const tenant = context.tenants.find((candidate) => candidate.id === label) ?? null;
		if (!tenant) return done({ kind: 'not_found', reason: 'unknown_tenant' });
		return done({
			kind: 'tenant',
			tenantId: label,
			tenant,
			via: 'subdomain',
			active: isActive(tenant)
		});
	}
	step('subdomain', 'passed');

	const matching = context.domains.filter((domain) => domain.hostname.toLowerCase() === host);
	const active = matching.find((domain) => domain.isActive && domain.status === 'active');
	if (active) {
		step('custom_domain', 'matched');
		const tenant = context.tenants.find((candidate) => candidate.id === active.tenantId) ?? null;
		return done({
			kind: 'tenant',
			tenantId: active.tenantId,
			tenant,
			via: 'custom_domain',
			// A domain is activated only for an active tenant; a tenant suspended since keeps it.
			active: tenant ? isActive(tenant) : true
		});
	}
	if (matching.length > 0) {
		step('custom_domain', 'passed');
		return done({ kind: 'not_found', reason: 'domain_inactive', domain: matching[0] });
	}
	if (!context.domainsKnown) {
		step('custom_domain', 'unknown');
		return done({ kind: 'unknown', reason: 'domains' });
	}
	step('custom_domain', 'passed');
	return done({ kind: 'not_found', reason: 'no_domain' });
}

/** The runtime's test (`lifecycle_state = 'active'`); a tenant whose state is unknown passes. */
function isActive(tenant: PreviewTenant): boolean {
	return tenant.lifecycleState === undefined || tenant.lifecycleState === 'active';
}

/**
 * The deployment's base domain, read off a tenant's issuer: `https://acme.auth.example.com` for
 * tenant `acme` gives `auth.example.com`. Null when the issuer is not the tenant's own subdomain
 * (single-tenant mode, or the primary tenant on the naked domain).
 */
export function baseDomainFromIssuer(issuer: string, tenantId: string): string | null {
	let hostname: string;
	try {
		hostname = new URL(issuer).hostname.toLowerCase();
	} catch {
		return null;
	}
	const prefix = `${tenantId.toLowerCase()}.`;
	if (!hostname.startsWith(prefix)) return null;
	const rest = hostname.slice(prefix.length);
	return rest.includes('.') ? rest : null;
}

/** The hostname of a URL, lowercase; null when it is not a URL. */
export function hostOfUrl(url: string | null | undefined): string | null {
	if (!url) return null;
	try {
		return new URL(url).hostname.toLowerCase();
	} catch {
		return null;
	}
}

// ---------------------------------------------------------------------------------------------
// What the visitor meets once the tenant is known: the common entry's behaviour (login-entry).

export type EntryMode = 'tenant_only' | 'discovery_optional' | 'discovery_required';
export type SelectionPolicy =
	| 'auto_if_single'
	| 'always_select'
	| 'select_if_multiple'
	| 'manual_only';
export type DiscoveryMethod = 'email_exact' | 'tenant_code' | 'tenant_slug' | 'wayf';

export const DISCOVERY_METHODS: readonly DiscoveryMethod[] = [
	'email_exact',
	'tenant_code',
	'tenant_slug',
	'wayf'
];

/** The entries of `login-entry.discovery_methods` (a JSON list in a string); none otherwise. */
function discoveryMethodEntries(value: unknown): string[] {
	if (typeof value !== 'string' || !value.trim()) return [];
	try {
		const parsed = JSON.parse(value) as unknown;
		return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
	} catch {
		return [];
	}
}

/** The ways the tenant-finding page offers, among the four a visitor can use. */
export function parseDiscoveryMethods(value: unknown): DiscoveryMethod[] {
	const entries = discoveryMethodEntries(value);
	return DISCOVERY_METHODS.filter((method) => entries.includes(method));
}

/**
 * The list with one way turned on or off. Entries the page does not offer (`app_hint`,
 * `invite_token`: ways an application's link names the tenant) are kept as they are, so turning
 * a checkbox does not take them away.
 */
export function toggleDiscoveryMethod(
	value: unknown,
	method: DiscoveryMethod,
	on: boolean
): string {
	const entries = discoveryMethodEntries(value).filter((entry) => entry !== method);
	if (!on) return JSON.stringify(entries);
	// The four known ways in their fixed order first, then the rest as they were.
	const known = DISCOVERY_METHODS.filter((m) => m === method || entries.includes(m));
	const others = entries.filter(
		(entry) => !(DISCOVERY_METHODS as readonly string[]).includes(entry)
	);
	return JSON.stringify([...known, ...others]);
}

export type EmailResolutionPolicy = 'exact_email_only' | 'domain_fallback' | 'disabled';

export interface EntryBehaviour {
	mode: EntryMode;
	methods: readonly DiscoveryMethod[];
	/** `disabled` takes the e-mail way off the page whatever the methods say. */
	emailResolutionPolicy: EmailResolutionPolicy;
	selectionPolicy: SelectionPolicy;
	allowManualTenantEntry: boolean;
	requireCommonDiscoveryBeforeLogin: boolean;
	redirectDefaultLoginToDiscovery: boolean;
	skipDiscoveryIfOnlyOneTenant: boolean;
}

/** The runtime's defaults (ar-lib-core `LOGIN_ENTRY_DEFAULTS`), for a value the API did not give. */
export const DEFAULT_ENTRY_BEHAVIOUR: EntryBehaviour = {
	mode: 'discovery_optional',
	methods: ['email_exact', 'tenant_code', 'tenant_slug'],
	emailResolutionPolicy: 'exact_email_only',
	selectionPolicy: 'select_if_multiple',
	allowManualTenantEntry: true,
	requireCommonDiscoveryBeforeLogin: true,
	redirectDefaultLoginToDiscovery: true,
	skipDiscoveryIfOnlyOneTenant: true
};

const readEnum = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T =>
	typeof value === 'string' && (allowed as readonly string[]).includes(value)
		? (value as T)
		: fallback;
const readFlag = (value: unknown, fallback: boolean): boolean =>
	typeof value === 'boolean' ? value : fallback;

/** The behaviour from a `login-entry` category's values (as the Settings API gives them). */
export function entryBehaviourFrom(values: Record<string, unknown>): EntryBehaviour {
	const d = DEFAULT_ENTRY_BEHAVIOUR;
	const rawMethods = values['login-entry.discovery_methods'];
	return {
		mode: readEnum(
			values['login-entry.mode'],
			['tenant_only', 'discovery_optional', 'discovery_required'],
			d.mode
		),
		methods: rawMethods === undefined ? d.methods : parseDiscoveryMethods(rawMethods),
		emailResolutionPolicy: readEnum(
			values['login-entry.email_resolution_policy'],
			['exact_email_only', 'domain_fallback', 'disabled'],
			d.emailResolutionPolicy
		),
		selectionPolicy: readEnum(
			values['login-entry.selection_policy'],
			['auto_if_single', 'always_select', 'select_if_multiple', 'manual_only'],
			d.selectionPolicy
		),
		allowManualTenantEntry: readFlag(
			values['login-entry.allow_manual_tenant_entry'],
			d.allowManualTenantEntry
		),
		requireCommonDiscoveryBeforeLogin: readFlag(
			values['login-entry.require_common_discovery_before_login'],
			d.requireCommonDiscoveryBeforeLogin
		),
		redirectDefaultLoginToDiscovery: readFlag(
			values['login-entry.redirect_default_login_to_discovery'],
			d.redirectDefaultLoginToDiscovery
		),
		skipDiscoveryIfOnlyOneTenant: readFlag(
			values['login-entry.skip_discovery_if_only_one_tenant'],
			d.skipDiscoveryIfOnlyOneTenant
		)
	};
}

/**
 * What a visitor to `/login` on this host meets, given the tenant decision:
 *   tenant_login     — the tenant's own sign-in page, directly;
 *   discover_first   — sent to the common tenant-finding page before the tenant's sign-in;
 *   discover         — the common entry's tenant-finding page;
 *   discover_skipped — the common entry goes straight on to the only tenant;
 *   error            — no tenant: the request is refused (404 / 400);
 *   no_login_ui      — the deployment runs no login UI: /login is not served (404);
 *   admin_ui         — the admin console is served, not a sign-in page;
 *   unknown          — depends on deployment settings the console cannot read;
 *   settings_unknown — the saved behaviour could not be read (`behaviour` is null).
 * `discover_skipped` is the usual case with one active tenant; the runtime still checks that the
 * tenant can be reached before skipping, which the page's wording says.
 * The behaviour is the platform's: a tenant that overrides it (`login-entry.override_enabled`)
 * on its own address may do otherwise, which the page says.
 */
export type VisitorOutcome =
	| 'tenant_login'
	| 'discover_first'
	| 'discover'
	| 'discover_skipped'
	| 'error'
	| 'no_login_ui'
	| 'admin_ui'
	| 'unknown'
	| 'settings_unknown';

export function visitorOutcome(
	result: PreviewResult,
	behaviour: EntryBehaviour | null,
	activeTenantCount: number,
	/** Whether the deployment runs the login UI (tenant info `components.loginUi`); null = unread (unknown). */
	loginUi: boolean | null = true
): VisitorOutcome {
	switch (result.kind) {
		case 'invalid':
		case 'not_found':
			return 'error';
		case 'admin_ui':
			return 'admin_ui';
		case 'naked_domain':
		case 'unknown':
			return 'unknown';
		case 'single_tenant':
			if (loginUi === null) return 'unknown';
			return loginUi === false ? 'no_login_ui' : 'tenant_login';
		case 'tenant':
			if (!result.active) return 'error';
			if (loginUi === null) return 'unknown';
			if (loginUi === false) return 'no_login_ui';
			if (!behaviour) return 'settings_unknown';
			if (behaviour.mode !== 'tenant_only' && behaviour.requireCommonDiscoveryBeforeLogin) {
				return 'discover_first';
			}
			return 'tenant_login';
		case 'common_entry':
			if (loginUi === null) return 'unknown';
			if (loginUi === false) return 'no_login_ui';
			if (!behaviour) return 'settings_unknown';
			if (behaviour.skipDiscoveryIfOnlyOneTenant && activeTenantCount === 1) {
				return 'discover_skipped';
			}
			return 'discover';
	}
}

/**
 * What is wrong with a behaviour as a whole (the Settings API checks each value alone):
 *   no_methods      — the tenant-finding page would have no way to find a tenant;
 *   manual_needs_id — "manual only" needs a tenant code, a slug or the chooser to type or pick.
 */
export type BehaviourProblem = 'no_methods' | 'manual_needs_id';

export function behaviourProblems(
	behaviour: Pick<EntryBehaviour, 'methods' | 'selectionPolicy' | 'emailResolutionPolicy'>
): BehaviourProblem[] {
	const problems: BehaviourProblem[] = [];
	// As the runtime: with e-mail resolution off, the e-mail way is taken off the page.
	const methods = behaviour.methods.filter(
		(method) => behaviour.emailResolutionPolicy !== 'disabled' || method !== 'email_exact'
	);
	if (methods.length === 0) problems.push('no_methods');
	const byIdentifier = methods.some((method) => method !== 'email_exact');
	if (behaviour.selectionPolicy === 'manual_only' && !byIdentifier)
		problems.push('manual_needs_id');
	return problems;
}

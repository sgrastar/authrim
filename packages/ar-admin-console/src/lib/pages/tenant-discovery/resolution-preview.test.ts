import { describe, expect, it } from 'vitest';
import {
	baseDomainFromIssuer,
	behaviourProblems,
	DEFAULT_ENTRY_BEHAVIOUR,
	entryBehaviourFrom,
	hostOfUrl,
	normalizeHost,
	parseDiscoveryMethods,
	previewHost,
	toggleDiscoveryMethod,
	visitorOutcome,
	type PreviewContext
} from './resolution-preview';

const context: PreviewContext = {
	singleTenant: false,
	baseDomain: 'auth.example.com',
	uiHosts: ['login.example.com'],
	adminHosts: ['admin.example.com'],
	nakedDomainTenantId: null,
	tenants: [
		{ id: 'default', name: 'Default', lifecycleState: 'active' },
		{ id: 'acme', name: 'Acme Corporation', lifecycleState: 'active' },
		{ id: 'globex', name: 'Globex', lifecycleState: 'suspended' }
	],
	domains: [
		{ hostname: 'login.acme.example', tenantId: 'acme', isActive: true, status: 'active' },
		{ hostname: 'id.acme.example', tenantId: 'acme', isActive: true, status: 'pending' }
	],
	tenantsKnown: true,
	domainsKnown: true
};

const outcomes = (host: string) =>
	previewHost(host, context).steps.map((step) => `${step.id}:${step.outcome}`);

describe('which tenant a hostname resolves to', () => {
	it('reads the host the way the middleware does: no scheme, path or port, lowercase', () => {
		expect(normalizeHost('  HTTPS://Acme.Auth.Example.com:443/login?x=1 ')).toBe(
			'acme.auth.example.com'
		);
		// A trailing dot stays: the middleware refuses such a host as malformed.
		expect(normalizeHost('acme.auth.example.com.')).toBe('acme.auth.example.com.');
		expect(previewHost('acme.auth.example.com.', context).result).toEqual({
			kind: 'invalid',
			reason: 'format'
		});
		// A URL is parsed as one: a fragment, or user information before the host, is not the host.
		expect(normalizeHost('https://acme.example#section')).toBe('acme.example');
		expect(normalizeHost('https://user:secret@acme.example:8443/x')).toBe('acme.example');
		expect(normalizeHost('acme.example:8443')).toBe('acme.example');
	});

	it('refuses an empty or malformed host before looking anything up', () => {
		expect(previewHost('', context).result).toEqual({ kind: 'invalid', reason: 'empty' });
		expect(previewHost('bad_host!', context).result).toEqual({ kind: 'invalid', reason: 'format' });
		expect(previewHost('-x.example.com', context).result).toEqual({
			kind: 'invalid',
			reason: 'format'
		});
	});

	it('sends the shared sign-in host to the common entry, before any tenant lookup', () => {
		const preview = previewHost('login.example.com', context);
		expect(preview.result).toEqual({ kind: 'common_entry' });
		expect(preview.steps).toEqual([{ id: 'ui_host', outcome: 'matched' }]);
	});

	it('names a tenant by the first label under the base domain', () => {
		const preview = previewHost('acme.auth.example.com', context);
		expect(preview.result).toMatchObject({ kind: 'tenant', tenantId: 'acme', via: 'subdomain' });
		expect(outcomes('acme.auth.example.com')).toEqual([
			'ui_host:passed',
			'naked_domain:passed',
			'subdomain:matched',
			'custom_domain:skipped'
		]);
	});

	it('names a suspended tenant as the owner, but not as resolving: the runtime wants it active', () => {
		expect(previewHost('globex.auth.example.com', context).result).toMatchObject({
			kind: 'tenant',
			active: false,
			tenant: { lifecycleState: 'suspended' }
		});
		expect(previewHost('acme.auth.example.com', context).result).toMatchObject({ active: true });
	});

	it('finds no tenant for an unknown label, and refuses a second label', () => {
		expect(previewHost('nobody.auth.example.com', context).result).toEqual({
			kind: 'not_found',
			reason: 'unknown_tenant'
		});
		// A second label is malformed (400), as validateHostHeader says, not "not found".
		expect(previewHost('x.acme.auth.example.com', context).result).toEqual({
			kind: 'invalid',
			reason: 'sub_subdomain'
		});
	});

	it('cannot tell what the base domain itself does, unless the primary tenant is known to be there', () => {
		const preview = previewHost('auth.example.com', context);
		expect(preview.result).toEqual({ kind: 'naked_domain' });
		expect(preview.steps.at(-1)).toEqual({ id: 'naked_domain', outcome: 'unknown' });
		const naked: PreviewContext = { ...context, nakedDomainTenantId: 'default' };
		expect(previewHost('auth.example.com', naked).result).toMatchObject({
			kind: 'tenant',
			tenantId: 'default',
			via: 'naked_domain',
			active: true
		});
	});

	it('names the admin console host as reserved, never a tenant', () => {
		const preview = previewHost('admin.example.com', context);
		expect(preview.result).toEqual({ kind: 'admin_ui' });
		expect(preview.steps).toEqual([{ id: 'ui_host', outcome: 'matched' }]);
		expect(visitorOutcome(preview.result, DEFAULT_ENTRY_BEHAVIOUR, 3)).toBe('admin_ui');
	});

	it('resolves an active custom domain to its tenant, after the subdomain check passes', () => {
		const preview = previewHost('login.acme.example', context);
		expect(preview.result).toMatchObject({
			kind: 'tenant',
			tenantId: 'acme',
			via: 'custom_domain'
		});
		expect(outcomes('login.acme.example')).toEqual([
			'ui_host:passed',
			'naked_domain:passed',
			'subdomain:passed',
			'custom_domain:matched'
		]);
	});

	it('does not resolve a custom domain that is not active yet, but says which one it is', () => {
		expect(previewHost('id.acme.example', context).result).toEqual({
			kind: 'not_found',
			reason: 'domain_inactive',
			domain: context.domains[1]
		});
	});

	it('finds nothing for a host no one owns', () => {
		expect(previewHost('other.example', context).result).toEqual({
			kind: 'not_found',
			reason: 'no_domain'
		});
	});

	it('matches hosts case-insensitively against the base domain and custom domains', () => {
		expect(previewHost('LOGIN.ACME.EXAMPLE', context).result).toMatchObject({ kind: 'tenant' });
		expect(previewHost('ACME.AUTH.EXAMPLE.COM', context).result).toMatchObject({
			tenantId: 'acme'
		});
	});

	it('cannot tell without the base domain, or without the custom domains for an outside host', () => {
		const noBase: PreviewContext = { ...context, baseDomain: null };
		expect(previewHost('acme.auth.example.com', noBase).result).toEqual({
			kind: 'unknown',
			reason: 'base_domain'
		});
		const noDomains: PreviewContext = { ...context, domains: [], domainsKnown: false };
		// The rules under the base domain still decide; only an outside host is open.
		expect(previewHost('acme.auth.example.com', noDomains).result).toMatchObject({
			kind: 'tenant'
		});
		const outside = previewHost('login.acme.example', noDomains);
		expect(outside.result).toEqual({ kind: 'unknown', reason: 'domains' });
		expect(outside.steps.at(-1)).toEqual({ id: 'custom_domain', outcome: 'unknown' });
	});

	it('in single-tenant mode every host is the one tenant', () => {
		const single: PreviewContext = { ...context, singleTenant: true, baseDomain: null };
		expect(previewHost('anything.example', single).result).toEqual({
			kind: 'single_tenant',
			tenantId: 'default'
		});
		expect(previewHost('anything.example', single).steps).toEqual([]);
	});
});

describe('reading the deployment from what the API gives', () => {
	it("takes the base domain off a tenant's issuer", () => {
		expect(baseDomainFromIssuer('https://acme.auth.example.com', 'acme')).toBe('auth.example.com');
		expect(baseDomainFromIssuer('https://Acme.Auth.Example.com/', 'ACME')).toBe('auth.example.com');
	});

	it('gives nothing when the issuer is not the tenant’s own subdomain', () => {
		expect(baseDomainFromIssuer('https://auth.example.com', 'default')).toBeNull();
		expect(baseDomainFromIssuer('https://acme.localhost', 'acme')).toBeNull();
		expect(baseDomainFromIssuer('not a url', 'acme')).toBeNull();
	});

	it('reads a host off a URL', () => {
		expect(hostOfUrl('https://Login.Example.com/discover')).toBe('login.example.com');
		expect(hostOfUrl(null)).toBeNull();
		expect(hostOfUrl('nope')).toBeNull();
	});
});

describe('the discovery methods setting', () => {
	it('is a JSON list in a string, in a fixed order, unknown names dropped', () => {
		expect(parseDiscoveryMethods('["wayf","email_exact","bogus"]')).toEqual([
			'email_exact',
			'wayf'
		]);
		expect(parseDiscoveryMethods('')).toEqual([]);
		expect(parseDiscoveryMethods('not json')).toEqual([]);
		expect(parseDiscoveryMethods(42)).toEqual([]);
	});

	it('turns one way on or off, keeping the ways the form does not show', () => {
		expect(toggleDiscoveryMethod('["wayf","app_hint"]', 'tenant_code', true)).toBe(
			'["tenant_code","wayf","app_hint"]'
		);
		expect(toggleDiscoveryMethod('["email_exact","app_hint","wayf"]', 'wayf', false)).toBe(
			'["email_exact","app_hint"]'
		);
		expect(toggleDiscoveryMethod(undefined, 'email_exact', true)).toBe('["email_exact"]');
		expect(toggleDiscoveryMethod('["email_exact"]', 'email_exact', false)).toBe('[]');
	});

	it('reads a behaviour from the category values, falling back to the API defaults', () => {
		expect(entryBehaviourFrom({})).toEqual(DEFAULT_ENTRY_BEHAVIOUR);
		expect(
			entryBehaviourFrom({
				'login-entry.mode': 'tenant_only',
				'login-entry.discovery_methods': '["email_exact"]',
				'login-entry.selection_policy': 'manual_only',
				'login-entry.require_common_discovery_before_login': true,
				'login-entry.skip_discovery_if_only_one_tenant': 'yes'
			})
		).toMatchObject({
			mode: 'tenant_only',
			methods: ['email_exact'],
			selectionPolicy: 'manual_only',
			requireCommonDiscoveryBeforeLogin: true,
			// Not a boolean: the runtime's default (true) applies.
			skipDiscoveryIfOnlyOneTenant: true
		});
	});

	it('names what is wrong with a behaviour as a whole', () => {
		const email = 'exact_email_only' as const;
		const problems = (
			methods: ('email_exact' | 'wayf')[],
			selectionPolicy: 'auto_if_single' | 'manual_only',
			emailResolutionPolicy: 'exact_email_only' | 'disabled' = email
		) => behaviourProblems({ methods, selectionPolicy, emailResolutionPolicy });
		expect(problems([], 'auto_if_single')).toEqual(['no_methods']);
		expect(problems(['email_exact'], 'manual_only')).toEqual(['manual_needs_id']);
		expect(problems([], 'manual_only')).toEqual(['no_methods', 'manual_needs_id']);
		expect(problems(['wayf'], 'manual_only')).toEqual([]);
		// With e-mail matching "not used" the runtime takes the e-mail way off the page.
		expect(problems(['email_exact'], 'auto_if_single', 'disabled')).toEqual(['no_methods']);
		expect(problems(['email_exact', 'wayf'], 'auto_if_single', 'disabled')).toEqual([]);
	});
});

describe('what the visitor meets at /login', () => {
	const tenant = previewHost('acme.auth.example.com', context).result;
	const common = previewHost('login.example.com', context).result;

	it('opens the tenant’s own sign-in page unless the common tenant-finding page is required first', () => {
		expect(
			visitorOutcome(
				tenant,
				{ ...DEFAULT_ENTRY_BEHAVIOUR, requireCommonDiscoveryBeforeLogin: false },
				3
			)
		).toBe('tenant_login');
		// The runtime's default requires the common tenant-finding page first.
		expect(visitorOutcome(tenant, DEFAULT_ENTRY_BEHAVIOUR, 3)).toBe('discover_first');
		// Tenant-only switches tenant finding off on tenant hosts, whatever else is set.
		expect(
			visitorOutcome(
				tenant,
				{
					...DEFAULT_ENTRY_BEHAVIOUR,
					mode: 'tenant_only',
					requireCommonDiscoveryBeforeLogin: true
				},
				3
			)
		).toBe('tenant_login');
	});

	it('shows the tenant-finding page on the common entry, or skips it for the only tenant', () => {
		expect(visitorOutcome(common, DEFAULT_ENTRY_BEHAVIOUR, 3)).toBe('discover');
		expect(visitorOutcome(common, DEFAULT_ENTRY_BEHAVIOUR, 1)).toBe('discover_skipped');
		expect(
			visitorOutcome(common, { ...DEFAULT_ENTRY_BEHAVIOUR, skipDiscoveryIfOnlyOneTenant: false }, 1)
		).toBe('discover');
	});

	it('is an error without a tenant or with one that is not active, and unknown on the naked domain', () => {
		expect(
			visitorOutcome({ kind: 'not_found', reason: 'no_domain' }, DEFAULT_ENTRY_BEHAVIOUR, 3)
		).toBe('error');
		expect(
			visitorOutcome(
				previewHost('globex.auth.example.com', context).result,
				DEFAULT_ENTRY_BEHAVIOUR,
				3
			)
		).toBe('error');
		expect(visitorOutcome({ kind: 'naked_domain' }, DEFAULT_ENTRY_BEHAVIOUR, 3)).toBe('unknown');
		expect(visitorOutcome({ kind: 'unknown', reason: 'domains' }, DEFAULT_ENTRY_BEHAVIOUR, 3)).toBe(
			'unknown'
		);
	});

	it('finds no sign-in page where the deployment runs no login UI', () => {
		expect(visitorOutcome(tenant, DEFAULT_ENTRY_BEHAVIOUR, 3, false)).toBe('no_login_ui');
		expect(visitorOutcome(common, DEFAULT_ENTRY_BEHAVIOUR, 3, false)).toBe('no_login_ui');
		// Unread: the console does not promise a page it cannot see.
		expect(visitorOutcome(tenant, DEFAULT_ENTRY_BEHAVIOUR, 3, null)).toBe('unknown');
	});

	it('cannot say what the visitor meets while the saved settings are unreadable', () => {
		expect(visitorOutcome(tenant, null, 3)).toBe('settings_unknown');
		expect(visitorOutcome(common, null, 3)).toBe('settings_unknown');
		// The decision on the host itself does not need them.
		expect(visitorOutcome({ kind: 'not_found', reason: 'no_domain' }, null, 3)).toBe('error');
	});
});

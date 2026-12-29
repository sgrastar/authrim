import { normalizeWebAuthnRelatedOrigins } from '@authrim/ar-lib-core/utils/webauthn-related-origins';
import {
	emptyFederationForm,
	federationSetupProblems,
	type FederationForm
} from './federation-model';
import type { MetadataPreviewDraft } from './metadata-draft';
import type { OidcDiscovery } from '#lib/api/external-providers.js';
import { t, type MessageKey } from '#lib/i18n/i18n.svelte.js';
import type { WizardStep } from '#lib/ui/patterns/WizardSteps.svelte';
import {
	emptySettings,
	SETTINGS_LABELS,
	SETTINGS_PARTS,
	settingsFromImport,
	settingsState,
	type ConnectionSettings
} from './connection-settings';

/**
 * What "Add connection" asks, what the connection's detail screen lays out, and when each lets
 * you go on. The wording is dummy copy for the mock; the shape (which steps follow which
 * answers) is what is being tried.
 *
 * Every word shown is a message key (`sf.*`), turned into text when it is asked for, so a change
 * of language reaches every screen; nothing here keeps a translated string.
 *
 * Two questions come first. Which way: an app or service that uses Authrim to sign people in
 * (`out`: Authrim is the identity provider) or another provider that Authrim signs people in
 * through (`in`: Authrim is the relying party). Then who, which is where the four kinds are:
 *
 * - `rp`  an OpenID Connect app, which uses Authrim as its OP (out)
 * - `sp`  a SAML service, which uses Authrim as its IdP (out)
 * - `op`  an OpenID Connect provider that Authrim signs people in through (in)
 * - `idp` a SAML identity provider that Authrim signs people in through (in)
 * - `federation` a SAML federation (an aggregate of many providers, trusted as a whole), either way
 *
 * The wizard asks only what a connection cannot start without. Everything else is a part of
 * the connection's flow, set on its detail screen, where the parts the wizard did not ask are
 * shown as not set yet.
 */
export type Direction = 'out' | 'in';
export type ConnectionKind = 'rp' | 'sp' | 'op' | 'idp' | 'federation';
export type AppType = 'web' | 'spa' | 'native';
export type ImportMode = 'url' | 'xml' | 'file' | 'manual';
/** How a person who signs in through an upstream provider is matched to an Authrim account. */
/**
 * How someone not linked yet is matched to an existing account: by a verified email address, or
 * not automatically (they link the provider from their account page, after signing in).
 */
export type LinkRule = 'verified-email' | 'manual';

export const KINDS_OF: Record<Direction, readonly ConnectionKind[]> = {
	out: ['rp', 'sp', 'federation'],
	in: ['op', 'idp', 'federation']
};

/** What reading the other side's details needs, for a SAML partner in either direction. */
export interface ImportForm {
	skipped?: boolean;
	metadataXml?: string;
	/** Live, server-validated preview state; never prototype metadata. */
	metadata?: MetadataPreviewDraft;
	importMode: ImportMode;
	metadataUrl: string;
	/** The metadata at the URL has been read (dummy). */
	fetched: boolean;
	/** How many times metadata was read (from the address or a file): each read is an event. */
	reads?: number;
	fileName: string;
	entityId: string;
	/** The partner's sign-in address: the ACS of a service, the SSO address of a provider. */
	acsUrl: string;
}

export interface RpForm {
	/**
	 * The registered scopes as typed in the live settings: separated by commas (spaces are accepted
	 * too). `scopes` below is the creation wizard's own choice.
	 */
	scopeText?: string;
	/** The live general settings' default target of access tokens (`default_resource`). */
	tokenTarget?: string;
	relatedOriginsEnabled?: boolean;
	relatedOrigins?: string[];
	skipped?: boolean;
	keySource?: 'uri' | 'inline';
	jwksUri?: string;
	publicJwks?: string;
	name: string;
	appType: AppType;
	redirectUris: string[];
	authMethod: string;
	pkce: boolean;
	scopes: string[];
	mappingSet: string;
}

export interface SpForm extends ImportForm {
	nameIdFormat: string;
	attributePreset: string;
	minAuth: string;
	consent: boolean;
	/** The test connection has been run (dummy). */
	tested: boolean;
}

export interface OpForm {
	/** Live discovery response, never inferred endpoints. */
	discovery?: OidcDiscovery;
	scopes?: string;
	requireEmailVerified?: boolean;
	trustEmail?: boolean;
	jitProvisioning?: boolean;
	/** OpenID Connect unless set. An OAuth 2.0 provider has no issuer, only its own addresses. */
	protocol?: 'oauth2';
	authorizationEndpoint?: string;
	tokenEndpoint?: string;
	userinfoEndpoint?: string;
	/** OAuth 2.0: profile claim → field of the provider's answer; empty when it is sent as is. */
	claims?: Record<string, string>;
	/** Apple only: it proves itself with a signing key, stored or not yet, and no client secret. */
	signingKey?: 'stored' | 'missing';
	teamId?: string;
	keyId?: string;
	/** A new key to replace the stored one; the stored one is never read. */
	privateKey?: string;
	name: string;
	issuer: string;
	/** The discovery document at the issuer has been read (dummy). */
	discovered: boolean;
	clientId: string;
	clientSecret: string;
	attributePreset: string;
	link: LinkRule;
	tested: boolean;
}

export interface IdpForm extends ImportForm {
	certificate?: string;
	name: string;
	attributePreset: string;
	link: LinkRule;
	tested: boolean;
}

export interface Answers {
	direction: Direction | '';
	kind: ConnectionKind | '';
	rp: RpForm;
	sp: SpForm;
	op: OpForm;
	idp: IdpForm;
	federation: FederationForm;
	/** "Activate" was pressed on the detail screen. */
	active: boolean;
	/** The optional steps of the flow that were added with its "+" (see FlowGroup.optional). */
	added: string[];
	/** The settings of the optional steps. */
	extras: ExtrasForm;
	/** How the connection itself behaves (tokens, logout, signing…): see `connection-settings`. */
	settings: ConnectionSettings;
}

/** The consent statements the tenant keeps (dummy). */
const CONSENT_STATEMENTS = [
	{ value: 'tos', label: 'sf.consent.tos' },
	{ value: 'privacy', label: 'sf.consent.privacy' },
	{ value: 'marketing', label: 'sf.consent.marketing' }
] as const satisfies readonly { value: string; label: MessageKey }[];

/** The sign-up flows the tenant has, for a connection to choose from (dummy; names are not translated). */
export const SIGNUP_FLOWS: readonly { value: string; label: string }[] = [
	{ value: 'standard', label: 'Standard sign-up' },
	{ value: 'partner-portal', label: 'Partner portal sign-up' }
];

/** The consent statements, in the current language. */
export function consentStatements(): { value: string; label: string }[] {
	return CONSENT_STATEMENTS.map((statement) => ({
		value: statement.value,
		label: t(statement.label)
	}));
}

/**
 * The settings of the steps that process what passes through the flow (mapping, additional input,
 * consent, role assignment). They come from the earlier service-flow mock: a connection may have
 * them or not, which is why they are added with the flow's "+" (mapping is there from the start
 * for a service and for a SAML provider, which cannot work without one).
 */
export interface ExtrasForm {
	/** Empty is unset: a mapping only runs with what was chosen, never with a default in the code. */
	inputSchema: string;
	outputSchema: string;
	/** The mapping set that turns the input into the output; empty until one is chosen. */
	mappingSet: string;
	/** Attributes to ask the person for when the other side did not send them. */
	additionalFields: string[];
	consentStatements: string[];
	consentPolicy: string;
	role: string;
	/** The sign-up flow people who arrive without an account go through (empty: none chosen). */
	signupFlow: string;
}

export function emptyImport(metadataUrl = ''): ImportForm {
	return {
		importMode: 'url',
		metadataUrl,
		metadataXml: '',
		fetched: false,
		fileName: '',
		entityId: '',
		acsUrl: ''
	};
}

export function emptyAnswers(live = false): Answers {
	return {
		direction: '',
		kind: '',
		active: false,
		added: [],
		settings: emptySettings(live),
		extras: {
			inputSchema: '',
			outputSchema: '',
			mappingSet: '',
			additionalFields: [],
			consentStatements: [],
			consentPolicy: '',
			role: '',
			signupFlow: ''
		},
		rp: {
			name: '',
			appType: 'web',
			redirectUris: [],
			relatedOriginsEnabled: false,
			relatedOrigins: [],
			authMethod: 'client_secret_basic',
			pkce: true,
			scopes: ['openid', 'profile'],
			// Not preselected: the mapping applies only if someone picks a set.
			mappingSet: ''
		},
		sp: {
			...emptyImport(),
			nameIdFormat: 'persistent',
			attributePreset: 'standard',
			minAuth: 'none',
			consent: false,
			tested: false
		},
		op: {
			name: '',
			issuer: '',
			discovered: false,
			clientId: '',
			clientSecret: '',
			attributePreset: 'standard',
			link: 'verified-email',
			tested: false
		},
		idp: {
			...emptyImport(),
			name: '',
			attributePreset: 'standard',
			link: 'verified-email',
			tested: false
		},
		federation: emptyFederationForm()
	};
}

/** The name of every part of a flow (and of the wizard's two questions), as a message key. */
const LABELS: Record<string, MessageKey> = {
	where: 'sf.part.where',
	kind: 'sf.part.kind',
	'rp-app': 'sf.part.rp-app',
	'rp-redirect': 'sf.part.rp-redirect',
	'rp-signin': 'sf.part.rp-signin',
	'rp-info': 'sf.part.rp-info',
	'rp-share': 'sf.part.rp-share',
	'sp-import': 'sf.part.sp-import',
	'sp-share': 'sf.part.share',
	'sp-attrs': 'sf.part.sp-attrs',
	'sp-test': 'sf.part.test',
	'op-details': 'sf.part.providerDetails',
	'op-share': 'sf.part.share',
	'op-attrs': 'sf.part.attrsTaken',
	'op-link': 'sf.part.link',
	'op-test': 'sf.part.test',
	'idp-import': 'sf.part.providerDetails',
	'idp-share': 'sf.part.share',
	'idp-attrs': 'sf.part.attrsTaken',
	'idp-link': 'sf.part.link',
	'idp-test': 'sf.part.test',
	'social-provider': 'sf.part.socialProvider',
	'social-details': 'sf.part.providerDetails',
	'federation-source': 'sf.part.federation-source',
	'mapping-schemas': 'sf.part.mapping-schemas',
	'mapping-sets': 'sf.part.mapping-sets',
	additional: 'sf.part.additional',
	'consent-statements': 'sf.part.consent-statements',
	'consent-policies': 'sf.part.consent-policies',
	role: 'sf.part.role',
	'signup-flow': 'sf.part.signup-flow',
	activate: 'sf.part.activate'
};

/**
 * What the wizard asks for each kind, after the two questions: only what it cannot start without.
 * The wizard only helps with the first input: it never tests a connection, and a provider that
 * Authrim signs in through (`op`) needs nothing more than being chosen. Everything it did not ask
 * (details, matching of people, the test) is a setting of the connection's flow, where the
 * overview shows what was entered and what is still to do.
 */
const WIZARD: Record<ConnectionKind, readonly string[]> = {
	rp: ['rp-app', 'rp-signin'],
	sp: ['sp-import', 'sp-attrs'],
	op: [],
	idp: ['idp-import'],
	// Only the aggregate and its certificate: the mapping sets are chosen on its own page, where
	// a missing one can be made (a wizard cannot open the mapping editor).
	federation: ['federation-source']
};

/** A step of a connection's flow, and the settings in it. */
export interface FlowGroup {
	id: string;
	/** Its name, as a message key: see `groupLabel`. */
	label: MessageKey;
	/** The parts (settings) the step holds, in the order they are listed. */
	parts: readonly string[];
	/** Not there at first: added with the flow's "+" and taken away again with its ×. */
	optional?: boolean;
}

/** Every step of a connection's flow, with its settings, in the order the flow draws them. */
export const FLOW_GROUPS: Record<ConnectionKind, readonly FlowGroup[]> = {
	// A connection is put into service from its general settings (under its test, if it has one),
	// so no flow ends in an "activate" step; what the other side receives is the mapping's.
	rp: [
		{ id: 'signup', label: 'sf.group.signup', parts: ['signup-flow'], optional: true },
		{ id: 'role', label: 'sf.group.role', parts: ['role'], optional: true },
		{
			id: 'consent',
			label: 'sf.group.consent',
			parts: ['consent-statements', 'consent-policies'],
			optional: true
		},
		{ id: 'mapping', label: 'sf.group.mapping', parts: ['mapping-schemas', 'mapping-sets'] }
	],
	// The sign-in response is a connection setting and the test a general one (see below).
	sp: [
		{ id: 'signup', label: 'sf.group.signup', parts: ['signup-flow'], optional: true },
		{ id: 'mapping', label: 'sf.group.mapping', parts: ['mapping-schemas', 'mapping-sets'] },
		{
			id: 'consent',
			label: 'sf.group.consent',
			parts: ['consent-statements', 'consent-policies'],
			optional: true
		},
		{ id: 'role', label: 'sf.group.role', parts: ['role'], optional: true }
	],
	// Coming in, in the order a person is handled: what the provider sends is first taken into
	// Authrim's profile (mapping), then matched, signed up, asked for what is missing, asked to
	// consent, and given a role last (on settled attributes, never without consent). The test is
	// a general setting.
	op: [
		{ id: 'mapping', label: 'sf.group.mapping', parts: ['mapping-schemas', 'mapping-sets'] },
		{ id: 'accounts', label: 'sf.group.accounts', parts: ['op-link'] },
		{ id: 'signup', label: 'sf.group.signup', parts: ['signup-flow'], optional: true },
		{ id: 'additional', label: 'sf.group.additional', parts: ['additional'], optional: true },
		{
			id: 'consent',
			label: 'sf.group.consent',
			parts: ['consent-statements', 'consent-policies'],
			optional: true
		},
		{ id: 'role', label: 'sf.group.role', parts: ['role'], optional: true }
	],
	idp: [
		{ id: 'mapping', label: 'sf.group.mapping', parts: ['mapping-schemas', 'mapping-sets'] },
		{ id: 'accounts', label: 'sf.group.accounts', parts: ['idp-link'] },
		{ id: 'signup', label: 'sf.group.signup', parts: ['signup-flow'], optional: true },
		{ id: 'additional', label: 'sf.group.additional', parts: ['additional'], optional: true },
		{
			id: 'consent',
			label: 'sf.group.consent',
			parts: ['consent-statements', 'consent-policies'],
			optional: true
		},
		{ id: 'role', label: 'sf.group.role', parts: ['role'], optional: true }
	],
	// A federation is set on its own page (its roles, exceptions and entities), not as a flow.
	federation: []
};

/**
 * What Authrim gives the other side to register on theirs (its issuer and addresses, its
 * metadata). It is not a step of the flow, so it is not drawn in it: the detail screen shows it
 * below the overview, as a frame of its own.
 */
export const SHARE_PART: Record<ConnectionKind, string> = {
	rp: 'rp-share',
	sp: 'sp-share',
	op: 'op-share',
	idp: 'idp-share',
	federation: 'sp-share'
};

/**
 * The settings of a connection that are not a step of its flow: what the other side is (an
 * app's details and redirect addresses, how it proves itself, a service's or provider's
 * details). They are shown at the top of the connection's settings, in a frame of their own, and
 * not drawn in the flow, which holds what Authrim does with the people who pass through
 * (matching, mapping, consent, role, the test).
 */
export const GENERAL_PARTS: Record<ConnectionKind, readonly string[]> = {
	rp: ['rp-app', 'rp-redirect', 'rp-signin'],
	sp: ['sp-import', 'sp-test'],
	op: ['op-details', 'op-test'],
	idp: ['idp-import', 'idp-test'],
	federation: []
};

/**
 * Connection settings shown open, at the top of the connection's detailed settings, rather than
 * folded away in a section of their own.
 */
export const OPEN_SETTINGS_PARTS: Record<ConnectionKind, readonly string[]> = {
	rp: [],
	sp: ['sp-attrs'],
	op: [],
	idp: [],
	federation: []
};

/** The name of a step of the flow, in the current language. */
export function groupLabel(group: FlowGroup): string {
	return t(group.label);
}

/** The parts that belong to the processing steps (mapping, additional input, consent, role). */
export const EXTRA_PARTS: readonly string[] = [
	'mapping-schemas',
	'mapping-sets',
	'additional',
	'consent-statements',
	'consent-policies',
	'role',
	'signup-flow'
];

/** Every part of a connection's flow, flat. */
export const FLOW: Record<ConnectionKind, readonly string[]> = {
	rp: FLOW_GROUPS.rp.flatMap((group) => group.parts),
	sp: FLOW_GROUPS.sp.flatMap((group) => group.parts),
	op: FLOW_GROUPS.op.flatMap((group) => group.parts),
	idp: FLOW_GROUPS.idp.flatMap((group) => group.parts),
	federation: []
};

const KIND_PROTOCOL: Record<ConnectionKind, MessageKey> = {
	rp: 'sf.protocol.rp',
	sp: 'sf.protocol.sp',
	op: 'sf.protocol.op',
	idp: 'sf.protocol.idp',
	federation: 'sf.protocol.federation'
};

/** What a kind is, as protocol and role, for the line above the step count. */
export function kindProtocol(kind: ConnectionKind): string {
	return t(KIND_PROTOCOL[kind]);
}

/** Nothing has been entered yet: leaving costs nothing. */
export function isPristine(a: Answers): boolean {
	return JSON.stringify(a) === JSON.stringify(emptyAnswers());
}

/** What the person is told before leaving a wizard that has answers in it. */
export function leaveDialog(): { title: string; body: string; confirm: string; keep: string } {
	return {
		title: t('sf.leave.title'),
		body: t('sf.leave.body'),
		confirm: t('sf.leave.confirm'),
		keep: t('sf.leave.keep')
	};
}

/**
 * Which side Authrim is on, in words, for every screen of a connection. The kind names (RP, SP,
 * OP, IdP) say who the other side is; this says what Authrim does for it.
 */
export function kindRole(kind: ConnectionKind): { badge: string; line: string } {
	const keys: Record<ConnectionKind, { badge: MessageKey; line: MessageKey }> = {
		rp: { badge: 'sf.role.out.badge', line: 'sf.role.rp.line' },
		sp: { badge: 'sf.role.out.badge', line: 'sf.role.sp.line' },
		op: { badge: 'sf.role.in.badge', line: 'sf.role.in.line' },
		idp: { badge: 'sf.role.in.badge', line: 'sf.role.in.line' },
		federation: { badge: 'sf.role.fed.badge', line: 'sf.blurb.federation' }
	};
	return { badge: t(keys[kind].badge), line: t(keys[kind].line) };
}

/** The short name of each kind, as a mark beside its name. */
export const KIND_MARK: Record<ConnectionKind, string> = {
	rp: 'RP',
	sp: 'SP',
	op: 'OP',
	idp: 'IdP',
	federation: 'Fed'
};

export function labelOf(stepId: string): string {
	const key = LABELS[stepId] ?? SETTINGS_LABELS[stepId];
	return key ? t(key) : stepId;
}

/** The kind, if it is one that goes with the direction chosen. */
function kindOf(a: Pick<Answers, 'direction' | 'kind'>): ConnectionKind | '' {
	return a.direction && a.kind && KINDS_OF[a.direction].includes(a.kind) ? a.kind : '';
}

/** The wizard's steps for the answers so far: the two questions, then the chosen kind's own. */
export function stepsFor(answers: Pick<Answers, 'direction' | 'kind'>): WizardStep[] {
	const kind = kindOf(answers);
	const ids = ['where', 'kind', ...(kind ? WIZARD[kind] : [])];
	return ids.map((id) => ({ id, label: labelOf(id) }));
}

/** App types that cannot keep a secret use no client secret and always use PKCE. */
export function defaultsForAppType(appType: AppType): Pick<RpForm, 'authMethod' | 'pkce'> {
	return appType === 'web'
		? { authMethod: 'client_secret_basic', pkce: true }
		: { authMethod: 'none', pkce: true };
}

/** The scopes of a typed list: split at commas and whitespace, without repeats. */
export function scopeList(value: string | null | undefined): string[] {
	return [...new Set((value ?? '').split(/[\s,]+/u).filter((scope) => scope !== ''))];
}

/** The scopes of a stored `scope` string: split at whitespace only, as the server reads it. */
export function storedScopeList(value: string | null | undefined): string[] {
	return [...new Set((value ?? '').split(/\s+/u).filter((scope) => scope !== ''))];
}

/**
 * Whether stored scopes can be shown and typed back with commas between them: a stored token that
 * itself holds a comma would come back as two scopes.
 */
export function scopesTypable(stored: string | null | undefined): boolean {
	return storedScopeList(stored).every((scope) => !scope.includes(','));
}

/** The same scopes, in any order. */
export function sameScopes(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((scope) => b.includes(scope));
}

/**
 * A problem with the typed scopes, or nothing. `stored` is what the client has registered: a list
 * that still names the same scopes is never a problem (it is not an edit, and an older client may
 * hold scopes this form would not accept), and clearing stored scopes is refused, because that
 * would hand the choice back to the server's default. `openidRequired`: the client signs people in
 * (authorization code), so its scopes must include `openid`.
 */
export function scopesProblem(
	value: string | undefined,
	stored: string | null | undefined = null,
	openidRequired = true
): string | undefined {
	const scopes = scopeList(value);
	if (sameScopes(scopes, storedScopeList(stored))) return undefined;
	if (scopes.length === 0) return t('sf.error.scopesRequired');
	// RFC 6749 scope-token: printable ASCII without space, double quote and backslash (and, here,
	// without the comma that separates them). The Admin API takes at most 8192 characters for the
	// whole space-separated string.
	if (
		scopes.length > 100 ||
		scopes.join(' ').length > 8192 ||
		scopes.some((scope) => !/^[\x21\x23-\x5B\x5D-\x7E]{1,256}$/u.test(scope))
	)
		return t('sf.error.scopes');
	if (openidRequired && !scopes.includes('openid')) return t('sf.error.scopesOpenid');
	return undefined;
}

/**
 * A problem with the default target of access tokens, or nothing. Empty is allowed (the app then
 * names the target itself), and so is the stored value, whatever it is: only an edit is checked.
 * As the server reads it, a target is an absolute URI without a fragment (RFC 8707); it need not
 * be a web address. `allowed`: when the client lists the targets its tokens may have, a target
 * outside the list would be refused at sign-in, so it is refused here. `fallback`: the default
 * audience the client will have, which takes over when the target is cleared.
 */
export function tokenTargetProblem(
	value: string | undefined,
	stored: string | null | undefined = null,
	allowed: readonly string[] = [],
	fallback: unknown = undefined
): string | undefined {
	const target = (value ?? '').trim();
	if (target === (stored ?? '')) return undefined;
	if (target === '') {
		// Clearing hands the choice to the default audience (`fallback`): one outside the list
		// would be refused at sign-in just the same.
		// Compared as it is stored: the server matches the audience exactly, untrimmed.
		const audience = typeof fallback === 'string' ? fallback : '';
		return allowed.length > 0 && audience.trim() !== '' && !allowed.includes(audience)
			? t('sf.error.tokenTargetNotAllowed', { allowed: allowed.join(', ') })
			: undefined;
	}
	let absolute = true;
	try {
		new URL(target);
	} catch {
		absolute = false;
	}
	if (!absolute || target.includes('#') || /\s/u.test(target) || target.length > 2048)
		return t('sf.error.tokenTarget');
	if (allowed.length > 0 && !allowed.includes(target))
		return t('sf.error.tokenTargetNotAllowed', { allowed: allowed.join(', ') });
	return undefined;
}

const HTTP_LOOPBACK_REDIRECT_RE = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i;

export function isHttpLoopbackRedirectUri(value: string): boolean {
	return HTTP_LOOPBACK_REDIRECT_RE.test(value.trim());
}

/** True when the Admin API refused `http://` loopback redirect URIs under `security.https_redirect_only`. */
export function isRedirectHttpsOnlyPolicyError(error: {
	status: number;
	code: string;
	message: string;
}): boolean {
	return (
		error.status === 400 &&
		error.code === 'invalid_request' &&
		/security\.https_redirect_only|http redirect_uris are allowed only on a loopback host/i.test(
			error.message
		)
	);
}

/** A problem with one redirect URI, or nothing. */
export function redirectUriProblem(value: string): string | undefined {
	if (/[*#]/.test(value)) return t('sf.error.wildcard');
	if (/^https:\/\/[^/\s]+/.test(value)) return undefined;
	if (HTTP_LOOPBACK_REDIRECT_RE.test(value)) return undefined;
	if (/^[a-z][a-z0-9+.-]*\.[a-z0-9+.-]*:\/[^\s]*$/i.test(value)) return undefined;
	return t('sf.error.redirect');
}

export function httpsUrlProblem(value: string): string | undefined {
	return /^https:\/\/[^/\s]+/.test(value) ? undefined : t('sf.error.https');
}

export function entityIdProblem(value: string): string | undefined {
	return /^(https:\/\/|urn:)\S+$/.test(value) ? undefined : t('sf.error.entityId');
}

/** What reading a metadata address would give, made up from the address (dummy). */
export function dummyMetadata(url: string): {
	entityId: string;
	acsUrl: string;
	certificate: string;
} {
	const host = /^https:\/\/([^/\s]+)/.exec(url)?.[1] ?? 'partner.example';
	return {
		entityId: `https://${host}/saml/metadata`,
		acsUrl: `https://${host}/saml/acs`,
		certificate: 'SHA-256 7C:1A:9E:44:B2:0D:F3:58 …'
	};
}

/** Whether the other side's details are complete, by the way they were given. */
export function importReady(form: ImportForm): boolean {
	if (form.importMode === 'url') return !httpsUrlProblem(form.metadataUrl) && form.fetched;
	if (form.importMode === 'file') return form.fileName !== '';
	if (form.importMode === 'xml')
		return (
			!!form.metadata?.preview &&
			!form.metadata.pending &&
			!form.metadata.error &&
			form.metadata.sourceXml === form.metadataXml
		);
	return !entityIdProblem(form.entityId) && !httpsUrlProblem(form.acsUrl);
}

function opReady(a: Answers): boolean {
	const f = a.op;
	// With FAPI 2.0 Authrim proves itself with its key (private_key_jwt), not a secret.
	const credentials = f.clientId.trim() !== '' && (a.settings.op.fapi2 || f.clientSecret !== '');
	// An OAuth 2.0 provider has no discovery: its own addresses are what Authrim needs, and they
	// are checked where they are entered (`op-endpoints`).
	if (a.settings.op.protocol === 'oauth2') return credentials;
	return !httpsUrlProblem(f.issuer) && f.discovered && credentials;
}

/** Callback paths do not become origins. Native custom-scheme callbacks have no web origin. */
export function callbackOrigins(values: string[]): string[] {
	return [
		...new Set(
			values.flatMap((value) => {
				try {
					const url = new URL(value);
					return ['https:', 'http:'].includes(url.protocol)
						? normalizeWebAuthnRelatedOrigins([url.origin])
						: [];
				} catch {
					return [];
				}
			})
		)
	];
}
export function relatedOriginProblem(value: string): string | undefined {
	try {
		normalizeWebAuthnRelatedOrigins([value]);
		return undefined;
	} catch {
		return t('sf.rp.relatedOriginInvalid');
	}
}
export function rpRelatedOriginsReady(form: RpForm): boolean {
	if (!form.relatedOriginsEnabled) return true;
	try {
		return normalizeWebAuthnRelatedOrigins(form.relatedOrigins).length > 0;
	} catch {
		return false;
	}
}

/** Whether the person may leave this step of the wizard. */
export function canProceed(stepId: string, a: Answers): boolean {
	switch (stepId) {
		case 'where':
			return a.direction !== '';
		case 'kind':
			return kindOf(a) !== '';
		case 'rp-app':
			return a.rp.name.trim() !== '';
		case 'sp-import':
			return importReady(a.sp);
		case 'sp-test':
			return a.sp.tested;
		case 'op-details':
			return opReady(a);
		case 'op-test':
			return a.op.tested;
		case 'idp-import':
			return importReady(a.idp);
		case 'idp-test':
			return a.idp.tested;
		case 'federation-source':
			return federationSetupProblems(a.federation).length === 0;
		default:
			return true;
	}
}

/** The tenant's own issuer: fixed, not entered anywhere; the app is told it in the RP's details. */
export const TENANT_ISSUER = 'https://acme.authrim.example';

export interface SchemaOption {
	value: string;
	label: string;
}

/**
 * The schemas to choose from. Going out (an app or a service signs in through Authrim) the input is
 * the Authrim user and the output is what the other side receives; coming in it is the other way
 * round. None is preselected.
 */
export function schemaOptions(outbound: boolean): {
	inputs: readonly SchemaOption[];
	outputs: readonly SchemaOption[];
} {
	const authrim: SchemaOption[] = [
		{ value: 'authrim', label: t('sf.schema.authrim') },
		{ value: 'extended', label: t('sf.schema.authrimExtended') }
	];
	return outbound
		? {
				inputs: authrim,
				outputs: [
					{ value: 'standard', label: t('sf.schema.serviceReceives') },
					{ value: 'extended', label: t('sf.schema.standardPlusCustom') }
				]
			}
		: {
				inputs: [
					{ value: 'standard', label: t('sf.schema.providerStandard') },
					{ value: 'extended', label: t('sf.schema.standardPlusCustom') }
				],
				outputs: authrim
			};
}

/**
 * The stored choice if this direction offers it, otherwise empty. There is no default to fall
 * back on: a mapping only works with what was explicitly chosen.
 */
export function validSchema(stored: string, options: readonly SchemaOption[]): string {
	return options.some((option) => option.value === stored) ? stored : '';
}

/** Every kind's flow has a mapping and cannot be used without a mapping set: what is sent or taken is the mapping's. */
const MAPPING_REQUIRED: readonly ConnectionKind[] = ['rp', 'sp', 'op', 'idp'];

/** How far a part of the flow has got, as the detail screen shows it. */
export type PartState = 'done' | 'required' | 'todo';

export function partState(stepId: string, a: Answers): PartState {
	switch (stepId) {
		case 'rp-app':
			return a.rp.name.trim() !== '' ? 'done' : 'required';
		case 'rp-redirect':
			return rpRelatedOriginsReady(a.rp) &&
				a.rp.redirectUris.length > 0 &&
				a.rp.redirectUris.every((u) => !redirectUriProblem(u))
				? 'done'
				: 'required';
		case 'rp-info':
			return a.rp.scopes.includes('openid') ? 'done' : 'required';
		case 'sp-import':
			return importReady(a.sp) ? 'done' : 'required';
		case 'sp-test':
			return a.sp.tested ? 'done' : 'todo';
		case 'op-details':
			return opReady(a) ? 'done' : 'required';
		case 'op-test':
			return a.op.tested ? 'done' : 'todo';
		case 'idp-import':
			return importReady(a.idp) ? 'done' : 'required';
		case 'idp-test':
			return a.idp.tested ? 'done' : 'todo';
		case 'mapping-schemas': {
			// Both have to be chosen; a value this direction does not offer counts as not chosen.
			const { inputs, outputs } = schemaOptions(!KINDS_OF.in.includes(a.kind as ConnectionKind));
			return validSchema(a.extras.inputSchema, inputs) &&
				validSchema(a.extras.outputSchema, outputs)
				? 'done'
				: MAPPING_REQUIRED.includes(a.kind as ConnectionKind)
					? 'required'
					: 'todo';
		}
		case 'mapping-sets':
			// A service and a SAML provider cannot work without a set; elsewhere it is optional.
			return a.extras.mappingSet
				? 'done'
				: MAPPING_REQUIRED.includes(a.kind as ConnectionKind)
					? 'required'
					: 'todo';
		case 'additional':
			return a.extras.additionalFields.length > 0 ? 'done' : 'todo';
		case 'consent-statements':
			return a.extras.consentStatements.length > 0 ? 'done' : 'todo';
		case 'consent-policies':
			return a.extras.consentPolicy ? 'done' : 'todo';
		case 'role':
			return a.extras.role ? 'done' : 'todo';
		case 'signup-flow':
			return a.extras.signupFlow ? 'done' : 'todo';
		case 'activate':
			return a.active ? 'done' : 'todo';
		default:
			// Sign-in method, attributes, matching and the connection settings start with a
			// sensible default; a setting is required only when a choice in it needs more.
			return settingsState(stepId, a.settings, a.rp.appType);
	}
}

/** The steps of the flow as it is now: the fixed ones and the optional ones that were added. */
export function visibleGroups(a: Answers): FlowGroup[] {
	const kind = kindOf(a);
	return kind
		? FLOW_GROUPS[kind].filter((group) => !group.optional || a.added.includes(group.id))
		: [];
}

function visibleParts(a: Answers): string[] {
	const kind = kindOf(a);
	return [
		...(kind ? GENERAL_PARTS[kind] : []),
		...(kind ? OPEN_SETTINGS_PARTS[kind] : []),
		...(kind ? SETTINGS_PARTS[kind] : []),
		...visibleGroups(a).flatMap((group) => group.parts)
	];
}

/** How far a whole step of the flow has got, from its settings. */
export function groupState(group: FlowGroup, a: Answers): 'done' | 'partial' | 'todo' | 'required' {
	const states = group.parts.map((id) => partState(id, a));
	if (states.includes('required')) return 'required';
	if (states.every((state) => state === 'done')) return 'done';
	return states.includes('done') ? 'partial' : 'todo';
}

/** The settings of the flow still to be done, required ones first (activating is not one). */
export function stillToDo(a: Answers): { id: string; label: string; state: PartState }[] {
	const kind = kindOf(a);
	if (!kind) return [];
	const open = visibleParts(a)
		.filter((id) => id !== 'activate')
		.map((id) => ({ id, label: labelOf(id), state: partState(id, a) }))
		.filter((part) => part.state !== 'done');
	return [
		...open.filter((p) => p.state === 'required'),
		...open.filter((p) => p.state !== 'required')
	];
}

/** The parts of the flow that are still required, by name. */
export function missingParts(a: Answers): string[] {
	const kind = kindOf(a);
	if (!kind) return [];
	return visibleParts(a)
		.filter((id) => partState(id, a) === 'required')
		.map(labelOf);
}

/** A connection may be activated once nothing required is missing and its test has passed. */
export function canActivate(a: Answers): boolean {
	const kind = kindOf(a);
	if (!kind) return false;
	const tested = {
		rp: true,
		sp: a.sp.tested,
		op: a.op.tested,
		idp: a.idp.tested,
		federation: true
	}[kind];
	return missingParts(a).length === 0 && tested;
}

/** The name the connection goes by on the detail screen. */
export function nameOf(a: Answers): string {
	switch (kindOf(a)) {
		case 'rp':
			return a.rp.name || t('sf.name.newApp');
		case 'sp':
			return entityOf(a.sp).replace(/^https:\/\/|\/saml\/metadata$/g, '');
		case 'op':
			return a.op.name || t('sf.name.newProvider');
		case 'idp':
			return a.idp.name || t('sf.name.newProvider');
		case 'federation':
			return a.federation.name || t('sf.name.newFederation');
		default:
			return t('sf.name.newConnection');
	}
}

export interface ReviewRow {
	label: string;
	value: string;
}

/** The name of each app type, as a message key (the wizard's cards use the same names). */
export const APP_TYPES: Record<AppType, MessageKey> = {
	web: 'sf.appType.web',
	spa: 'sf.appType.spa',
	native: 'sf.appType.native'
};

const LINKS: Record<LinkRule, MessageKey> = {
	'verified-email': 'sf.link.verified-email',
	manual: 'sf.link.manual'
};

/** The text of a stored choice, in the language on screen; an id with no text stands for itself. */
function choiceText(texts: Record<string, MessageKey>, id: string): string {
	return id in texts ? t(texts[id]) : id;
}

const NAME_ID_TEXT: Record<string, MessageKey> = {
	persistent: 'sf.sp.nameId.persistent',
	transient: 'sf.sp.nameId.transient',
	email: 'sf.sp.nameId.email',
	unspecified: 'sf.sp.nameId.unspecified'
};
const SP_ATTRS_TEXT: Record<string, MessageKey> = {
	minimal: 'sf.set.minimal',
	standard: 'sf.sp.attrs.standard',
	academic: 'sf.sp.attrs.academic',
	custom: 'sf.sp.attrs.custom'
};
const MIN_AUTH_TEXT: Record<string, MessageKey> = {
	none: 'sf.sp.minAuth.none',
	password: 'sf.sp.minAuth.password',
	aal2: 'sf.sp.minAuth.aal2'
};
const SET_TEXT: Record<string, MessageKey> = {
	'tenant-default': 'sf.set.tenantDefault',
	staff: 'sf.set.staff',
	none: 'sf.set.none',
	minimal: 'sf.set.minimal'
};
const ROLE_TEXT: Record<string, MessageKey> = {
	member: 'sf.extra.role.member',
	editor: 'sf.extra.role.editor',
	admin: 'sf.extra.role.admin'
};

function importedFrom(f: ImportForm): string {
	return f.importMode === 'url'
		? f.metadataUrl
		: f.importMode === 'file'
			? f.fileName
			: f.importMode === 'xml'
				? t('sf.import.mode.xml')
				: t('sf.value.byHand');
}

function consentLabel(id: string): string {
	const statement = CONSENT_STATEMENTS.find((candidate) => candidate.value === id);
	return statement ? t(statement.label) : id;
}

function entityOf(f: ImportForm): string {
	return f.importMode === 'manual' ? f.entityId : dummyMetadata(f.metadataUrl).entityId;
}

/** What the activate part lists back. */
export function reviewRows(a: Answers): ReviewRow[] {
	const kind = kindOf(a);
	const rows: ReviewRow[] = [];
	if (kind === 'rp') {
		rows.push(
			{ label: t('sf.row.kind'), value: t('sf.row.kind.rp') },
			{ label: t('sf.row.name'), value: a.rp.name },
			{ label: t('sf.row.appType'), value: t(APP_TYPES[a.rp.appType]) },
			{
				label: t('sf.part.rp-redirect'),
				value: a.rp.redirectUris.join(', ') || t('sf.value.notSet')
			},
			{ label: t('sf.row.clientAuth'), value: a.rp.authMethod },
			{
				label: t('sf.row.pkce'),
				value: a.rp.pkce ? t('sf.value.required') : t('sf.value.notRequired')
			},
			{ label: t('sf.row.scopes'), value: a.rp.scopes.join(', ') },
			{ label: t('sf.part.rp-info'), value: choiceText(SET_TEXT, a.rp.mappingSet) }
		);
	}
	if (kind === 'sp') {
		rows.push(
			{ label: t('sf.row.kind'), value: t('sf.row.kind.sp') },
			{ label: t('sf.row.importedFrom'), value: importedFrom(a.sp) },
			{ label: t('sf.row.entityId'), value: entityOf(a.sp) },
			{ label: t('sf.row.identifier'), value: choiceText(NAME_ID_TEXT, a.sp.nameIdFormat) },
			{ label: t('sf.row.attributes'), value: choiceText(SP_ATTRS_TEXT, a.sp.attributePreset) },
			{ label: t('sf.row.minAuth'), value: choiceText(MIN_AUTH_TEXT, a.sp.minAuth) },
			{ label: t('sf.row.askConsent'), value: a.sp.consent ? t('sf.value.yes') : t('sf.value.no') },
			{ label: t('sf.row.test'), value: a.sp.tested ? t('sf.value.passed') : t('sf.value.notRun') }
		);
	}
	if (kind === 'op') {
		rows.push(
			{ label: t('sf.row.kind'), value: t('sf.row.kind.op') },
			{ label: t('sf.row.name'), value: a.op.name },
			{ label: t('sf.row.issuer'), value: a.op.issuer || t('sf.value.issuerFromConfig') },
			{ label: t('sf.row.clientId'), value: a.op.clientId },
			{ label: t('sf.part.link'), value: t(LINKS[a.op.link]) },
			{ label: t('sf.row.test'), value: a.op.tested ? t('sf.value.passed') : t('sf.value.notRun') }
		);
	}
	if (kind === 'idp') {
		rows.push(
			{ label: t('sf.row.kind'), value: t('sf.row.kind.idp') },
			{ label: t('sf.row.name'), value: a.idp.name },
			{ label: t('sf.row.importedFrom'), value: importedFrom(a.idp) },
			{ label: t('sf.row.entityId'), value: entityOf(a.idp) },
			{ label: t('sf.part.link'), value: t(LINKS[a.idp.link]) },
			{ label: t('sf.row.test'), value: a.idp.tested ? t('sf.value.passed') : t('sf.value.notRun') }
		);
	}
	if (visibleGroups(a).some((group) => group.id === 'mapping'))
		rows.push({
			label: t('sf.row.mappingSet'),
			value: choiceText(SET_TEXT, a.extras.mappingSet)
		});
	if (visibleGroups(a).some((group) => group.id === 'additional'))
		rows.push({ label: t('sf.group.additional'), value: a.extras.additionalFields.join(', ') });
	if (visibleGroups(a).some((group) => group.id === 'consent'))
		rows.push({
			label: t('sf.group.consent'),
			value: a.extras.consentStatements.map((id) => consentLabel(id)).join(', ')
		});
	if (visibleGroups(a).some((group) => group.id === 'signup'))
		rows.push({
			label: t('sf.group.signup'),
			value: SIGNUP_FLOWS.find((flow) => flow.value === a.extras.signupFlow)?.label ?? ''
		});
	if (visibleGroups(a).some((group) => group.id === 'role'))
		rows.push({ label: t('sf.row.role'), value: choiceText(ROLE_TEXT, a.extras.role) });
	// A value that was not entered is said so, not left blank.
	return rows.map((row) => ({ ...row, value: row.value || t('sf.value.notSet') }));
}

/**
 * Answers filled in for a kind, so a story or the mock can open with something to show.
 * `wizard` is what the wizard itself leaves behind: the parts only the detail screen asks are
 * still unset. `complete` has everything, including the parts the wizard never asked.
 */
export function sampleAnswers(
	kind: ConnectionKind,
	upTo: 'wizard' | 'complete' = 'complete'
): Answers {
	const a = emptyAnswers();
	const full = upTo === 'complete';
	a.direction = KINDS_OF.out.includes(kind) ? 'out' : 'in';
	a.kind = kind;
	if (kind === 'rp') {
		a.rp.name = 'Employee portal';
		if (full) {
			a.rp.redirectUris = ['https://reading.example.com/callback'];
		}
	}
	if (kind === 'sp') {
		Object.assign(a.sp, {
			metadataUrl: 'https://hr.example/saml/metadata',
			fetched: true
		});
		a.sp.tested = full;
	}
	if (kind === 'op' && full) {
		Object.assign(a.op, {
			name: 'Acme Directory',
			issuer: 'https://login.acme.example',
			discovered: true,
			clientId: 'authrim-acme',
			clientSecret: 'dummy-secret',
			tested: true
		});
	}
	if (kind === 'idp') {
		Object.assign(a.idp, {
			name: 'Corporate sign-in',
			metadataUrl: 'https://idp.corp.example/saml/metadata',
			fetched: true
		});
		settingsFromImport(a.settings, a.idp.importMode);
		a.idp.tested = full;
	}
	if (kind === 'federation') {
		Object.assign(a.federation, {
			name: 'Test federation',
			metadataUrl: 'https://metadata.test-federation.example/federation/aggregate.xml',
			spRole: a.direction === 'out',
			idpRole: a.direction === 'in'
		});
		if (full) {
			a.federation.spMappingSetId = a.federation.spRole ? 'tenant-default' : '';
			a.federation.idpMappingSetId = a.federation.idpRole ? 'tenant-default' : '';
		}
	}
	// A mapping set is the one thing a service and a SAML provider cannot do without.
	if (full) {
		const { inputs, outputs } = schemaOptions(!KINDS_OF.in.includes(kind));
		a.extras.inputSchema = inputs[0].value;
		a.extras.outputSchema = outputs[0].value;
		a.extras.mappingSet = 'tenant-default';
	}
	return a;
}

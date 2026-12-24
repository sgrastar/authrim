/**
 * A role assignment rule between the API's shape and the page's form.
 *
 * The API compares `email_verified`, `provider_id`, `user_type` and claims from the external
 * provider (`idp_claim` with a path), combined with `and` / `or`. The page adds one convenience:
 * "email domain" is a regular expression on the `email` claim that takes either case
 * (`@[eE][xX]…\.[cC][oO][mM]$`; see `domainPattern`). The API also compares a hash of the email domain, which the console cannot compute; such a rule, and anything
 * else the condition builder cannot draw, is shown as it is and left unchanged.
 */
import { ApiError } from '#lib/api/api-error.js';
import type { RoleRule, RoleRuleAction, RoleRuleInput } from '#lib/api/role-assignment-rules.js';
import type { RoleScopeType } from '#lib/api/end-user-groups.js';
import type { MessageKey } from '#lib/i18n/i18n.svelte.js';
import {
	describe as describeCondition,
	nextId,
	takesNoValue,
	type ConditionField,
	type ConditionGroup,
	type ConditionNode,
	type ConditionRule,
	type ConditionValue,
	type Operator,
	type Wording
} from '#lib/ui/patterns/condition-model.js';
import { fromInputValue, toInputValue } from '#lib/ui/patterns/date-range.js';
import type { PickerItem } from '#lib/ui/patterns/EntityPicker.svelte';
import { sameValue } from '#lib/ui/save/draft.svelte.js';
import type { TimeZoneMode } from '#lib/ui/time/format-time.js';
import { refusalText } from './authz-errors';
import { scopeTarget, scopeTargetProblem } from './group-model';

/** The server refuses (never matches) a longer regular expression. */
export const MAX_PATTERN = 256;

export interface ClaimField {
	path: string;
	kind: 'text' | 'list';
}

const EMAIL_DOMAIN = 'email_domain';
const CLAIM = 'claim:';
export const claimKey = (path: string) => `${CLAIM}${path}`;

/** Claims offered before the admin adds their own. */
export const PRESET_CLAIMS: readonly ClaimField[] = [
	{ path: 'groups', kind: 'list' },
	{ path: 'email', kind: 'text' }
];

/**
 * ASCII only, in either case: an internationalized domain is entered in its `xn--` form. (Without
 * the `u` flag, `i` never takes a non-ASCII letter for an ASCII one.)
 */
const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i;
/** Every regex metacharacter, backslash included; a valid domain only ever has the dot. */
const escapeDomain = (domain: string) => domain.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const eitherCase = (domain: string) =>
	escapeDomain(domain).replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`);
const anchored = (bodies: readonly string[]) =>
	bodies.length === 1 ? `@${bodies[0]}$` : `@(${bodies.join('|')})$`;

/**
 * Addresses at exactly these domains, in either case. The server runs `new RegExp(value)` on the
 * claim as the provider sent it and takes no flags, so each letter is written in both cases.
 */
export function domainPattern(domains: readonly string[]): string {
	const lower = domains.map((domain) => domain.toLowerCase());
	return anchored(lower.filter((domain, at) => lower.indexOf(domain) === at).map(eitherCase));
}

/**
 * The domains of a pattern `domainPattern` writes, or of the lower-case-only form
 * (`@example\.com$`) rules made elsewhere may hold; null for any other pattern.
 */
export function domainsOf(pattern: string): string[] | null {
	const match = /^@(?:\((.+)\)|([^()|]+))\$$/.exec(pattern);
	if (!match) return null;
	const domains = (match[1] ?? match[2])
		.split('|')
		.map((part) => part.replace(/\[([a-z])[A-Z]\]/g, '$1').replace(/\\\./g, '.'));
	// Written back it must be the same pattern, so nothing else is taken for a list of domains.
	return domains.every((domain) => DOMAIN.test(domain)) &&
		(domainPattern(domains) === pattern || anchored(domains.map(escapeDomain)) === pattern)
		? domains
		: null;
}

/** An email domain comparison read from a rule, with the pattern it was read from. */
interface StoredDomainRule extends ConditionRule {
	stored?: string;
}

/** A claim path the server can follow: names joined by dots (a dot always steps inside). */
export function claimPathProblem(path: string): 'rr.claim.invalid' | undefined {
	const value = path.trim();
	return /^[^\s.]+(\.[^\s.]+)*$/.test(value) && !value.includes('://')
		? undefined
		: 'rr.claim.invalid';
}

export interface FieldWords {
	emailDomain: string;
	emailVerified: string;
	provider: string;
	userType: string;
	claim: (path: string) => string;
}

function usedFields(node: ConditionNode, found = new Set<string>()): Set<string> {
	if (node.kind === 'rule') found.add(node.field);
	else node.children.forEach((child) => usedFields(child, found));
	return found;
}

/** The presets and the admin's own claims; the admin's shape of a preset wins. */
const claimsByPath = (claims: readonly ClaimField[]) =>
	new Map([...PRESET_CLAIMS, ...claims].map((claim) => [claim.path, claim]));

/**
 * Whether a list claim is compared with "contains". The server looks for the exact member only
 * when the provider sends a list; in a single text it looks for a part of it ("admin" is in
 * "not-admin"). No operator means "member, or equal", so the page can only warn.
 */
export function usesListContains(group: ConditionGroup, claims: readonly ClaimField[]): boolean {
	const known = claimsByPath(claims);
	const holds = (node: ConditionNode): boolean =>
		node.kind === 'group'
			? node.children.some(holds)
			: node.operator === 'contains' &&
				node.field.startsWith(CLAIM) &&
				known.get(node.field.slice(CLAIM.length))?.kind === 'list';
	return holds(group);
}

/** What the builder compares: the fixed fields, then the claims (presets and the admin's own). */
export function ruleFields(
	claims: readonly ClaimField[],
	providers: readonly { id: string; name: string }[] | null,
	condition: ConditionGroup | null,
	words: FieldWords
): ConditionField[] {
	const used = condition ? usedFields(condition) : new Set<string>();
	const known = new Map((providers ?? []).map((provider) => [provider.id, provider.name]));
	const usedProviders = new Set<string>();
	const walk = (node: ConditionNode) => {
		if (node.kind === 'group') node.children.forEach(walk);
		else if (node.field === 'provider_id') {
			for (const value of Array.isArray(node.value) ? node.value : [node.value])
				if (typeof value === 'string' && value) usedProviders.add(value);
		}
	};
	if (condition) walk(condition);
	for (const id of usedProviders) if (!known.has(id)) known.set(id, id);

	const all = claimsByPath(claims);

	return [
		{
			key: EMAIL_DOMAIN,
			label: words.emailDomain,
			type: 'string',
			operators: ['eq', 'in'],
			accepts: (value) => DOMAIN.test(String(value))
		},
		{ key: 'email_verified', label: words.emailVerified, type: 'boolean' },
		providers && known.size > 0
			? {
					key: 'provider_id',
					label: words.provider,
					type: 'enum',
					options: [...known].map(([value, label]) => ({ value, label }))
				}
			: {
					key: 'provider_id',
					label: words.provider,
					type: 'string',
					operators: ['eq', 'ne', 'in', 'not_in']
				},
		...(used.has('user_type')
			? [
					{
						key: 'user_type',
						label: words.userType,
						type: 'string' as const,
						operators: ['eq', 'ne', 'in', 'not_in'] as const
					}
				]
			: []),
		...[...all.values()].map(
			(claim): ConditionField => ({
				key: claimKey(claim.path),
				label: words.claim(claim.path),
				type: claim.kind === 'list' ? 'string[]' : 'string',
				operators:
					claim.kind === 'list'
						? ['contains', 'exists', 'not_exists']
						: ['eq', 'ne', 'in', 'not_in', 'contains', 'regex', 'exists', 'not_exists']
			})
		)
	];
}

type Row = Record<string, unknown>;
const OPERATORS: readonly Operator[] = [
	'eq',
	'ne',
	'in',
	'not_in',
	'contains',
	'exists',
	'not_exists',
	'regex'
];

function decodeRule(source: Row): ConditionRule | null {
	const { field, operator, value } = source;
	if (typeof field !== 'string' || typeof operator !== 'string') return null;
	if (!OPERATORS.includes(operator as Operator)) return null;
	const op = operator as Operator;
	let key: string;
	let out: ConditionValue;
	let asOp = op;
	if (field === 'email_verified') {
		if (op !== 'eq' || (value !== true && value !== false)) return null;
		key = field;
		out = value;
	} else if (field === 'provider_id' || field === 'user_type') {
		if (!['eq', 'ne', 'in', 'not_in'].includes(op)) return null;
		key = field;
		const list = op === 'in' || op === 'not_in';
		if (list !== Array.isArray(value)) return null;
		out = Array.isArray(value) ? value.map(String) : String(value);
	} else if (field === 'idp_claim') {
		const path = source.claim_path;
		if (typeof path !== 'string' || claimPathProblem(path)) return null;
		const domains =
			path === 'email' && op === 'regex' && typeof value === 'string' ? domainsOf(value) : null;
		if (domains) {
			key = EMAIL_DOMAIN;
			asOp = domains.length === 1 ? 'eq' : 'in';
			out = domains.length === 1 ? domains[0] : domains;
		} else {
			key = claimKey(path);
			if (takesNoValue(op)) out = null;
			else if (op === 'in' || op === 'not_in') {
				if (!Array.isArray(value)) return null;
				out = value.map(String);
			} else {
				if (Array.isArray(value) || value === undefined || value === null) return null;
				out = String(value);
			}
		}
	} else return null;
	const rule: StoredDomainRule = {
		id: nextId('rule'),
		kind: 'rule',
		field: key,
		operator: asOp,
		value: out
	};
	if (key === EMAIL_DOMAIN) rule.stored = String(value);
	return rule;
}

function decodeNode(source: unknown): ConditionNode | null {
	if (!source || typeof source !== 'object') return null;
	const row = source as Row;
	if (row.type === 'and' || row.type === 'or') {
		if (!Array.isArray(row.conditions)) return null;
		const children = row.conditions.map(decodeNode);
		if (children.some((child) => child === null)) return null;
		return {
			id: nextId('group'),
			kind: 'group',
			match: row.type === 'and' ? 'all' : 'any',
			children: children as ConditionNode[]
		};
	}
	return decodeRule(row);
}

/** The rule's condition for the builder (a group at the top), or null when it cannot draw it. */
export function decodeCondition(
	source: unknown
): { group: ConditionGroup; claims: ClaimField[] } | null {
	const node = decodeNode(source);
	if (!node) return null;
	const group: ConditionGroup =
		node.kind === 'group'
			? node
			: { id: nextId('group'), kind: 'group', match: 'all', children: [node] };
	const operators = new Map<string, Set<Operator>>();
	const walk = (n: ConditionNode) => {
		if (n.kind === 'group') return n.children.forEach(walk);
		if (!n.field.startsWith(CLAIM)) return;
		const path = n.field.slice(CLAIM.length);
		operators.set(path, (operators.get(path) ?? new Set()).add(n.operator));
	};
	walk(group);
	const claims = [...operators].map(([path, used]): ClaimField => {
		const preset = PRESET_CLAIMS.find((claim) => claim.path === path);
		const listOnly = [...used].every((op) => ['contains', 'exists', 'not_exists'].includes(op));
		return {
			path,
			kind: listOnly && (preset?.kind === 'list' || used.has('contains')) ? 'list' : 'text'
		};
	});
	return { group, claims };
}

function encodeRule(rule: ConditionRule): Row {
	const value = takesNoValue(rule.operator) ? true : rule.value;
	if (rule.field === EMAIL_DOMAIN) {
		const domains = Array.isArray(value) ? value : [String(value)];
		// Domains the admin did not change keep the pattern they were read from.
		const { stored } = rule as StoredDomainRule;
		const kept = stored !== undefined && sameValue(domainsOf(stored), [...domains]);
		return {
			field: 'idp_claim',
			claim_path: 'email',
			operator: 'regex',
			value: kept ? stored : domainPattern(domains)
		};
	}
	if (rule.field.startsWith(CLAIM))
		return {
			field: 'idp_claim',
			claim_path: rule.field.slice(CLAIM.length),
			operator: rule.operator,
			value
		};
	return { field: rule.field, operator: rule.operator, value };
}

export function encodeCondition(node: ConditionNode): Row {
	if (node.kind === 'rule') return encodeRule(node);
	if (node.children.length === 1) return encodeCondition(node.children[0]);
	return {
		type: node.match === 'any' ? 'or' : 'and',
		conditions: node.children.map(encodeCondition)
	};
}

/**
 * What stops the condition from being saved, beyond what the builder itself flags: a group with
 * nothing in it (an empty `and` matches everyone) and a pattern the server would never match.
 */
export function conditionProblem(
	node: ConditionNode
): 'rr.condition.empty' | 'rr.condition.tooLong' | undefined {
	if (node.kind === 'rule') {
		const encoded = encodeRule(node);
		return encoded.operator === 'regex' && String(encoded.value).length > MAX_PATTERN
			? 'rr.condition.tooLong'
			: undefined;
	}
	if (node.children.length === 0) return 'rr.condition.empty';
	for (const child of node.children) {
		const problem = conditionProblem(child);
		if (problem) return problem;
	}
	return undefined;
}

/** The roles the picker edits, and the actions it leaves as they are. */
export function splitActions(rule: Pick<RoleRule, 'actions' | 'role_id'>): {
	roleIds: string[];
	others: RoleRuleAction[];
} {
	const roleIds: string[] = [];
	const others: RoleRuleAction[] = [];
	for (const action of rule.actions) {
		if (action.type === 'assign_role' && !action.scope_type && action.scope_target === undefined) {
			const id = action.role_id ?? rule.role_id;
			if (id && !roleIds.includes(id)) roleIds.push(id);
		} else others.push(action);
	}
	return { roleIds, others };
}

export interface RoleRuleDraft {
	name: string;
	description: string;
	/** Null: the condition cannot be drawn, and is not sent. */
	condition: ConditionGroup | null;
	claims: ClaimField[];
	roles: PickerItem[];
	scope_type: RoleScopeType;
	/** The group (group scope). */
	group: PickerItem[];
	/** The resource (resource scope). */
	resource: string;
	priority: number | null;
	enabled: boolean;
	stop_processing: boolean;
	/** `datetime-local` values; empty: no limit. */
	validFrom: string;
	validUntil: string;
}

export const emptyDraft = (): RoleRuleDraft => ({
	name: '',
	description: '',
	condition: { id: nextId('group'), kind: 'group', match: 'all', children: [] },
	claims: [],
	roles: [],
	scope_type: 'global',
	group: [],
	resource: '',
	priority: 0,
	enabled: true,
	stop_processing: false,
	validFrom: '',
	validUntil: ''
});

const inputTime = (ms: number | null, zone: TimeZoneMode) =>
	ms === null ? '' : toInputValue(new Date(ms).toISOString(), zone);

export function draftOf(
	rule: RoleRule,
	zone: TimeZoneMode,
	names: { role: (id: string) => string; group: (id: string) => string }
): RoleRuleDraft {
	const decoded = decodeCondition(rule.condition);
	const groupId = rule.scope_type === 'group' ? rule.scope_target.replace(/^group:/, '') : '';
	return {
		name: rule.name,
		description: rule.description,
		condition: decoded?.group ?? null,
		claims: decoded?.claims ?? [],
		roles: splitActions(rule).roleIds.map((id) => ({ value: id, label: names.role(id) })),
		scope_type: rule.scope_type,
		group: groupId ? [{ value: groupId, label: names.group(groupId) }] : [],
		resource: rule.scope_type === 'resource' ? rule.scope_target.replace(/^resource:/, '') : '',
		priority: rule.priority,
		enabled: rule.enabled,
		stop_processing: rule.stop_processing,
		validFrom: inputTime(rule.valid_from, zone),
		validUntil: inputTime(rule.valid_until, zone)
	};
}

export type RoleRuleProblems = Partial<{
	name: 'rr.name.required';
	condition: 'rr.condition.empty' | 'rr.condition.tooLong';
	roles: 'rr.roles.required';
	target: 'az.scope.groupRequired' | 'az.scope.resourceInvalid';
	priority: 'rr.priority.invalid';
	validUntil: 'rr.valid.order';
}>;

const targetOf = (draft: RoleRuleDraft) =>
	scopeTarget(
		draft.scope_type,
		draft.scope_type === 'group'
			? (draft.group[0]?.value ?? '')
			: draft.scope_type === 'resource'
				? draft.resource
				: ''
	);

/**
 * `others`: the actions kept as they are (a rule that already does something else needs no role
 * of its own).
 */
export function draftProblems(
	draft: RoleRuleDraft,
	others: readonly RoleRuleAction[],
	zone: TimeZoneMode
): RoleRuleProblems {
	const problems: RoleRuleProblems = {};
	if (!draft.name.trim()) problems.name = 'rr.name.required';
	if (draft.condition) {
		const problem = conditionProblem(draft.condition);
		if (problem) problems.condition = problem;
	}
	if (draft.roles.length === 0 && others.length === 0) problems.roles = 'rr.roles.required';
	const target = scopeTargetProblem(draft.scope_type, targetOf(draft));
	if (target) problems.target = target;
	if (draft.priority === null || !Number.isInteger(draft.priority))
		problems.priority = 'rr.priority.invalid';
	const from = fromInputValue(draft.validFrom, zone);
	const until = fromInputValue(draft.validUntil, zone);
	if (from && until && until <= from) problems.validUntil = 'rr.valid.order';
	return problems;
}

const msOfInput = (value: string, zone: TimeZoneMode): number | null => {
	const iso = fromInputValue(value, zone);
	return iso ? new Date(iso).getTime() : null;
};

/**
 * The rule's own role after an edit. An `assign_role` action without a role gives this one, so
 * while a kept action relies on it, or the picker still holds it, it stays. Otherwise nothing
 * gives it any more and it follows the picker: the server checks that the admin may grant it on
 * every save, so a removed role left here could refuse all later saves.
 */
function ownRole(rule: RoleRule | null, roleIds: string[], others: RoleRuleAction[]): string {
	const first = roleIds[0] ?? '';
	if (!rule?.role_id) return first;
	const relied = others.some(
		(action) => action.type === 'assign_role' && (action.role_id ?? null) === null
	);
	return relied || roleIds.includes(rule.role_id) ? rule.role_id : first || rule.role_id;
}

/**
 * The draft as the API takes it. `rule` is the rule being edited (its untouched parts — a
 * condition the builder cannot draw, other actions, its own role — are kept); null for a new one.
 */
export function inputOf(
	draft: RoleRuleDraft,
	rule: RoleRule | null,
	zone: TimeZoneMode
): RoleRuleInput {
	const kept = rule ? splitActions(rule).others : [];
	const roleIds = draft.roles.map((item) => item.value);
	const tenantTarget = rule?.scope_type === 'tenant' ? rule.scope_target : '';
	const scope_target = draft.scope_type === 'tenant' ? tenantTarget : targetOf(draft);
	// A kept action that leaves out half of its scope takes that half from the rule: when the
	// rule's scope changes, it is written out so the action still gives what it gave.
	const others =
		rule && (draft.scope_type !== rule.scope_type || scope_target !== rule.scope_target)
			? kept.map((action) =>
					action.type === 'assign_role'
						? {
								...action,
								scope_type: action.scope_type ?? rule.scope_type,
								scope_target: action.scope_target ?? rule.scope_target
							}
						: action
				)
			: kept;
	return {
		name: draft.name.trim(),
		description: draft.description.trim(),
		// The API asks for one even when the rule gives none (it only joins groups, or refuses).
		role_id: ownRole(rule, roleIds, kept),
		scope_type: draft.scope_type,
		scope_target,
		condition: draft.condition ? encodeCondition(draft.condition) : rule?.condition,
		actions: [
			...roleIds.map((role_id): RoleRuleAction => ({ type: 'assign_role', role_id })),
			...others
		],
		priority: draft.priority ?? 0,
		enabled: draft.enabled,
		stop_processing: draft.stop_processing,
		valid_from: msOfInput(draft.validFrom, zone),
		valid_until: msOfInput(draft.validUntil, zone)
	};
}

/** Only what the admin changed, so what the page cannot show in full is not rewritten. */
export function changesOf(
	saved: RoleRuleDraft,
	draft: RoleRuleDraft,
	rule: RoleRule,
	zone: TimeZoneMode
): Partial<RoleRuleInput> {
	const before = inputOf(saved, rule, zone);
	const after = inputOf(draft, rule, zone);
	const changes = Object.fromEntries(
		(Object.keys(after) as (keyof RoleRuleInput)[])
			.filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]))
			.map((key) => [key, after[key]])
	) as Partial<RoleRuleInput>;
	// The API checks the scope and its target together.
	if (changes.scope_type !== undefined || changes.scope_target !== undefined) {
		changes.scope_type = after.scope_type;
		changes.scope_target = after.scope_target;
	}
	return changes;
}

/**
 * Whether the rule was changed since it was read. `updated_at` alone does not tell: it counts
 * whole seconds.
 */
export const ruleChanged = (before: RoleRule, now: RoleRule): boolean => !sameValue(before, now);

/** Whether the rule's period holds now. */
export function periodState(
	rule: Pick<RoleRule, 'valid_from' | 'valid_until'>,
	now = Date.now()
): 'current' | 'upcoming' | 'ended' {
	if (rule.valid_from !== null && rule.valid_from > now) return 'upcoming';
	if (rule.valid_until !== null && rule.valid_until < now) return 'ended';
	return 'current';
}

/** The words the condition is read back in, from the console's condition strings. */
export function conditionWording(translate: (key: MessageKey) => string): Wording {
	return {
		say: Object.fromEntries(
			[...OPERATORS, 'not_contains', 'lt', 'lte', 'gt', 'gte'].map((op) => [
				op,
				translate(`cond.say.${op}` as MessageKey)
			])
		) as Wording['say'],
		and: translate('cond.andWord'),
		or: translate('cond.orWord'),
		none: translate('cond.say.none'),
		yes: translate('cond.yes'),
		no: translate('cond.no'),
		listSeparator: translate('cond.listSep'),
		empty: translate('cond.emptyValue')
	};
}

/** A rule's condition in words; null when it is one the builder cannot draw. */
export function conditionSummary(
	condition: unknown,
	providers: readonly { id: string; name: string }[] | null,
	fieldWords: FieldWords,
	wording: Wording
): string | null {
	const decoded = decodeCondition(condition);
	if (!decoded) return null;
	return describeCondition(
		decoded.group,
		ruleFields(decoded.claims, providers, decoded.group, fieldWords),
		wording
	);
}

/** What to tell the admin when saving or removing a rule is refused. */
export function ruleRefusal(error: unknown, translate: (key: MessageKey) => string): string {
	if (error instanceof ApiError) {
		const description =
			typeof error.body.error_description === 'string'
				? error.body.error_description
				: error.message;
		if (error.status === 409 && /Rule with name/i.test(description))
			return translate('rr.error.nameTaken');
		if (error.status === 409 && /rule changed/i.test(description))
			return translate('rr.error.changed');
		if (error.body.error === 'role_not_assignable') return translate('rr.error.notAssignable');
	}
	return refusalText(error, translate);
}

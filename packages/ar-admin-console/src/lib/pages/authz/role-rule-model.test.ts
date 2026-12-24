import { describe, expect, it } from 'vitest';
import { ApiError, ConflictError } from '#lib/api/api-error.js';
import { sampleRule } from '#lib/api/fake/role-assignment-rules-fake.js';
import {
	ruleProblem,
	type ConditionGroup,
	type ConditionNode
} from '#lib/ui/patterns/condition-model.js';
import {
	changesOf,
	claimPathProblem,
	conditionProblem,
	decodeCondition,
	domainPattern,
	domainsOf,
	draftOf,
	draftProblems,
	emptyDraft,
	encodeCondition,
	inputOf,
	periodState,
	ruleChanged,
	ruleFields,
	ruleRefusal,
	splitActions,
	usesListContains
} from './role-rule-model';

const names = { role: (id: string) => id, group: (id: string) => id };

describe('email domain patterns', () => {
	it('round-trips one and several domains', () => {
		expect(domainPattern(['ab-1.com'])).toBe('@[aA][bB]-1\\.[cC][oO][mM]$');
		expect(domainsOf(domainPattern(['example.com']))).toEqual(['example.com']);
		expect(domainsOf(domainPattern(['a.com', 'b.co.jp']))).toEqual(['a.com', 'b.co.jp']);
	});

	it('leaves other patterns to the claim', () => {
		expect(domainsOf('.*@example\\.com')).toBeNull();
		expect(domainsOf('@example.com$')).toBeNull();
		expect(domainsOf('@[eE]xample\\.com$')).toBeNull();
		expect(domainsOf('@[eX]xample\\.com$')).toBeNull();
	});

	it('reads the lower-case-only form too', () => {
		expect(domainsOf('@example\\.com$')).toEqual(['example.com']);
		expect(domainsOf('@(a\\.com|b\\.co\\.jp)$')).toEqual(['a.com', 'b.co.jp']);
	});

	it('matches the domain in either case, and only that domain', () => {
		// As the server runs it: no flags.
		for (const domains of [['Example.COM'], ['example.com', 'other.org']]) {
			const pattern = new RegExp(domainPattern(domains));
			for (const email of ['a@example.com', 'alice@EXAMPLE.COM', 'Bob@eXample.Com'])
				expect(pattern.test(email), email).toBe(true);
			for (const email of [
				'a@evil-example.com',
				'a@x.com.example.com',
				'a@example.com.evil.org',
				'a@examplexcom',
				'example.com'
			])
				expect(pattern.test(email), email).toBe(false);
		}
	});

	it('lower-cases what was typed and drops repeats', () => {
		expect(domainsOf(domainPattern(['Example.COM', 'example.com']))).toEqual(['example.com']);
	});

	it('refuses a domain that is not ASCII; its xn-- form is taken', () => {
		const words = {
			emailDomain: '',
			emailVerified: '',
			provider: '',
			userType: '',
			claim: () => ''
		};
		const fields = ruleFields([], null, null, words);
		const problem = (value: string) =>
			ruleProblem({ id: 'r', kind: 'rule', field: 'email_domain', operator: 'eq', value }, fields);
		expect(problem('例え.jp')).toBe('invalidValue');
		// The Kelvin sign, which lower-cases to an ASCII k.
		expect(problem('\u212Aite.com')).toBe('invalidValue');
		expect(problem('XN--R8JZ45G.jp')).toBeNull();
	});
});

describe('conditions', () => {
	it('draws what the server compares and writes it back', () => {
		const source = {
			type: 'and',
			conditions: [
				{ field: 'email_verified', operator: 'eq', value: true },
				{ field: 'idp_claim', claim_path: 'email', operator: 'regex', value: '@example\\.com$' },
				{ field: 'idp_claim', claim_path: 'groups', operator: 'contains', value: 'x' }
			]
		};
		const decoded = decodeCondition(source)!;
		expect(decoded.group.children.map((c) => c.kind === 'rule' && c.field)).toEqual([
			'email_verified',
			'email_domain',
			'claim:groups'
		]);
		expect(decoded.claims).toEqual([{ path: 'groups', kind: 'list' }]);
		expect(encodeCondition(decoded.group)).toEqual(source);
	});

	it('rewrites a lower-case-only domain only when that domain is edited', () => {
		const old = {
			field: 'idp_claim',
			claim_path: 'email',
			operator: 'regex',
			value: '@example\\.com$'
		};
		const source = {
			type: 'or',
			conditions: [old, { ...old, value: '@other\\.org$' }]
		};
		const { group } = decodeCondition(source)!;
		const [first, second] = group.children;
		// The builder replaces a rule with a changed copy.
		const edited = { ...group, children: [{ ...first, value: 'new.com' }, second] };
		expect(encodeCondition(edited as typeof group)).toEqual({
			type: 'or',
			conditions: [{ ...old, value: domainPattern(['new.com']) }, source.conditions[1]]
		});
	});

	it('keeps an old list of domains too long to be written in either case', () => {
		const domains = Array.from({ length: 10 }, (_, i) => `domain${i}\\.example\\.com`);
		const value = `@(${domains.join('|')})$`;
		const { group } = decodeCondition({
			field: 'idp_claim',
			claim_path: 'email',
			operator: 'regex',
			value
		})!;
		expect(conditionProblem(group)).toBeUndefined();
		expect(encodeCondition(group).value).toBe(value);
	});

	it('sends a single comparison without a group', () => {
		const single = { field: 'provider_id', operator: 'eq', value: 'google' };
		expect(encodeCondition(decodeCondition(single)!.group)).toEqual(single);
	});

	it('does not draw what it cannot write back', () => {
		expect(decodeCondition({ field: 'email_domain_hash', operator: 'eq', value: 'a' })).toBeNull();
		expect(
			decodeCondition({ type: 'and', conditions: [{ type: 'not', conditions: [] }] })
		).toBeNull();
		expect(decodeCondition({ source: 'x' })).toBeNull();
		expect(decodeCondition(null)).toBeNull();
	});

	it('refuses an empty group and a pattern the server would not match', () => {
		expect(conditionProblem(emptyDraft().condition!)).toBe('rr.condition.empty');
		const domains = Array.from({ length: 30 }, (_, i) => `domain${i}.example.com`);
		expect(
			conditionProblem({
				id: 'r',
				kind: 'rule',
				field: 'email_domain',
				operator: 'in',
				value: domains
			})
		).toBe('rr.condition.tooLong');
	});

	it('tells when a list claim is compared with "contains"', () => {
		const node = (path: string, operator: 'contains' | 'eq' | 'exists') => ({
			id: path,
			kind: 'rule' as const,
			field: `claim:${path}`,
			operator,
			value: 'admin'
		});
		const group = (...children: ConditionNode[]): ConditionGroup => ({
			id: 'g',
			kind: 'group',
			match: 'all',
			children
		});
		// `groups` is a list without the admin adding it.
		expect(usesListContains(group(node('groups', 'contains')), [])).toBe(true);
		expect(usesListContains(group(group(node('groups', 'contains'))), [])).toBe(true);
		expect(
			usesListContains(group(node('teams', 'contains')), [{ path: 'teams', kind: 'list' }])
		).toBe(true);

		expect(usesListContains(group(), [])).toBe(false);
		expect(usesListContains(group(node('groups', 'exists')), [])).toBe(false);
		expect(usesListContains(group(node('email', 'eq'), node('email', 'contains')), [])).toBe(false);
		// The admin gave the preset another shape.
		expect(
			usesListContains(group(node('groups', 'contains')), [{ path: 'groups', kind: 'text' }])
		).toBe(false);
	});

	it('takes claim paths without spaces or URLs', () => {
		expect(claimPathProblem('address.country')).toBeUndefined();
		expect(claimPathProblem('a b')).toBe('rr.claim.invalid');
		expect(claimPathProblem('https://x.test/groups')).toBe('rr.claim.invalid');
	});
});

describe('drafts and saving', () => {
	const rule = sampleRule('r', {
		actions: [{ type: 'assign_role' }, { type: 'deny', deny_description: 'no' }]
	});

	it('keeps the actions the page does not edit', () => {
		expect(splitActions(rule)).toEqual({
			roleIds: ['role_editor'],
			others: [{ type: 'deny', deny_description: 'no' }]
		});
		const draft = draftOf(rule, 'utc', names);
		expect(inputOf(draft, rule, 'utc').actions).toEqual([
			{ type: 'assign_role', role_id: 'role_editor' },
			{ type: 'deny', deny_description: 'no' }
		]);
	});

	it('sends only what changed, and leaves an undrawable condition alone', () => {
		const hidden = sampleRule('h', {
			condition: { field: 'email_domain_hash', operator: 'eq', value: 'abc' }
		});
		const saved = draftOf(hidden, 'utc', names);
		expect(saved.condition).toBeNull();
		expect(changesOf(saved, { ...saved, priority: 5 }, hidden, 'utc')).toEqual({ priority: 5 });
		expect(changesOf(saved, saved, hidden, 'utc')).toEqual({});
	});

	const reader = { value: 'reader', label: 'reader' };
	const editor = { value: 'editor', label: 'editor' };
	const scoped = { type: 'assign_role', scope_type: 'group', scope_target: 'group:g1' } as const;
	const relying = sampleRule('relying', {
		role_id: 'reader',
		actions: [{ type: 'assign_role' }, scoped]
	});

	it('never changes the role a kept action takes from the rule', () => {
		const saved = draftOf(relying, 'utc', names);
		expect(saved.roles).toEqual([reader]);
		for (const roles of [[reader, editor], [editor, reader], [editor]]) {
			expect(inputOf({ ...saved, roles }, relying, 'utc').role_id).toBe('reader');
			// `role_id` is not sent, so the rule keeps it.
			expect(changesOf(saved, { ...saved, roles }, relying, 'utc')).toEqual({
				actions: [...roles.map(({ value }) => ({ type: 'assign_role', role_id: value })), scoped]
			});
		}
	});

	it('moves the own role only when nothing gives it any more', () => {
		const plain = sampleRule('plain', {
			role_id: 'reader',
			actions: [{ type: 'assign_role' }, { ...scoped, role_id: 'other' }]
		});
		const saved = draftOf(plain, 'utc', names);
		const role = (roles: (typeof reader)[]) => inputOf({ ...saved, roles }, plain, 'utc').role_id;
		expect(role([editor, reader])).toBe('reader');
		expect(role([])).toBe('reader');
		expect(role([editor])).toBe('editor');
	});

	it('writes out the scope a kept action takes from the rule when that scope changes', () => {
		const half = sampleRule('half', {
			role_id: 'reader',
			scope_type: 'group',
			scope_target: 'group:g1',
			actions: [{ type: 'assign_role', scope_type: 'group' }]
		});
		const saved = draftOf(half, 'utc', names);
		expect(changesOf(saved, { ...saved, scope_type: 'global' }, half, 'utc')).toEqual({
			scope_type: 'global',
			scope_target: '',
			actions: [scoped]
		});
	});

	it('sees a change made elsewhere, also within the same second', () => {
		expect(ruleChanged(rule, structuredClone(rule))).toBe(false);
		expect(ruleChanged(rule, { ...rule, updated_at: 1 })).toBe(true);
		expect(ruleChanged(rule, { ...rule, actions: [...rule.actions, { type: 'deny' }] })).toBe(true);
		expect(ruleChanged(rule, { ...rule, enabled: false })).toBe(true);
	});

	it('sends the scope with its target', () => {
		const saved = draftOf(rule, 'utc', names);
		expect(
			changesOf(
				saved,
				{ ...saved, scope_type: 'group', group: [{ value: 'g1', label: 'G' }] },
				rule,
				'utc'
			)
		).toEqual({ scope_type: 'group', scope_target: 'group:g1' });
	});

	it('reads the period and checks its order', () => {
		const draft = {
			...emptyDraft(),
			validFrom: '2026-01-02T00:00',
			validUntil: '2026-01-01T00:00'
		};
		expect(draftProblems(draft, [], 'utc').validUntil).toBe('rr.valid.order');
		expect(inputOf(draft, null, 'utc').valid_from).toBe(Date.UTC(2026, 0, 2));
		expect(periodState({ valid_from: null, valid_until: 1 })).toBe('ended');
		expect(periodState({ valid_from: Date.now() + 1000, valid_until: null })).toBe('upcoming');
	});

	it('asks for a role unless the rule does something else', () => {
		expect(draftProblems(emptyDraft(), [], 'utc').roles).toBe('rr.roles.required');
		expect(draftProblems(emptyDraft(), [{ type: 'deny' }], 'utc').roles).toBeUndefined();
	});

	it('says why a save was refused', () => {
		const t = (key: string) => key;
		expect(
			ruleRefusal(
				new ConflictError('Rule with name "a" already exists', {
					error_description: 'Rule with name "a" already exists'
				}),
				t
			)
		).toBe('rr.error.nameTaken');
		expect(ruleRefusal(new ApiError(403, 'x', 'no', { error: 'role_not_assignable' }), t)).toBe(
			'rr.error.notAssignable'
		);
	});
});

/**
 * In-memory role assignment rules for Storybook and tests, with the refusals the page answers to:
 * a name already used (409), a missing rule (404).
 */
import { ApiError, ConflictError } from '../api-error';
import {
	byPriority,
	type RoleRule,
	type RoleRuleInput,
	type RoleRuleOutcome,
	type RoleRulePerson,
	type RoleRulesClient
} from '../role-assignment-rules';

export interface FakeRoleRulesOptions {
	rules?: RoleRule[];
	delay?: number;
	failOn?: Partial<Record<'list' | 'update' | 'create' | 'remove' | 'evaluate', 403 | 409 | 500>>;
	/** What the try-out answers. */
	outcome?: RoleRuleOutcome;
}

const NOW = Date.UTC(2026, 10, 20, 3, 0, 0);
const DAY = 86_400_000;

export const sampleRule = (id: string, extra: Partial<RoleRule> = {}): RoleRule => ({
	id,
	name: id,
	description: '',
	role_id: 'role_editor',
	scope_type: 'global',
	scope_target: '',
	condition: {
		field: 'idp_claim',
		claim_path: 'email',
		operator: 'regex',
		value: '@example\\.com$'
	},
	actions: [{ type: 'assign_role', role_id: 'role_editor' }],
	priority: 0,
	enabled: true,
	stop_processing: false,
	valid_from: null,
	valid_until: null,
	updated_at: NOW - DAY,
	...extra
});

export function sampleRules(): RoleRule[] {
	return [
		sampleRule('rar_company', {
			name: 'Company staff are editors',
			description: 'Addresses of the company domain.',
			priority: 100,
			condition: {
				type: 'and',
				conditions: [
					{ field: 'email_verified', operator: 'eq', value: true },
					{
						field: 'idp_claim',
						claim_path: 'email',
						operator: 'regex',
						value: '@example\\.com$'
					}
				]
			}
		}),
		sampleRule('rar_finance', {
			name: 'Finance group approves invoices',
			priority: 50,
			role_id: 'role_billing',
			condition: {
				field: 'idp_claim',
				claim_path: 'groups',
				operator: 'contains',
				value: 'finance'
			},
			actions: [
				{ type: 'assign_role', role_id: 'role_billing' },
				{ type: 'join_group', group_id: 'grp_eng' }
			]
		}),
		sampleRule('rar_old', {
			name: 'Former contractors (off)',
			priority: 1,
			enabled: false,
			valid_until: NOW - DAY,
			condition: {
				field: 'email_domain_hash',
				operator: 'eq',
				value: '3f2a9c0d1e'
			}
		})
	];
}

export function createFakeRoleRules(options: FakeRoleRulesOptions = {}): RoleRulesClient {
	let rules = structuredClone(options.rules ?? sampleRules());
	let created = 0;
	const wait = () => new Promise((done) => setTimeout(done, options.delay ?? 0));
	const fail = (call: keyof NonNullable<FakeRoleRulesOptions['failOn']>) => {
		const status = options.failOn?.[call];
		if (!status) return;
		throw status === 409
			? new ConflictError('The rule changed; read it again', {
					error: 'conflict',
					error_description: 'The rule changed; read it again'
				})
			: new ApiError(status, status === 403 ? 'forbidden' : 'server_error', 'fake failure');
	};
	const find = (id: string) => {
		const found = rules.find((rule) => rule.id === id);
		if (!found) throw new ApiError(404, 'not_found', 'Rule not found');
		return found;
	};
	const same = (rule: RoleRule, expected?: number | null) => {
		if (expected && expected !== rule.updated_at)
			throw new ConflictError('The rule changed; read it again', {
				error: 'conflict',
				reason: 'version_conflict',
				error_description: 'The rule changed; read it again'
			});
	};
	const unique = (name: string, except?: string) => {
		if (rules.some((rule) => rule.name === name && rule.id !== except))
			throw new ConflictError(`Rule with name "${name}" already exists`, {
				error: 'conflict',
				error_description: `Rule with name "${name}" already exists`
			});
	};

	return {
		async list() {
			await wait();
			fail('list');
			return structuredClone(rules).sort(byPriority);
		},
		async get(id) {
			await wait();
			fail('list');
			return structuredClone(find(id));
		},
		async create(input: RoleRuleInput) {
			await wait();
			fail('create');
			unique(input.name);
			const id = `rar_new${++created}`;
			rules.push({ ...structuredClone(input), id, updated_at: NOW });
			return { id };
		},
		async update(id, changes, expected) {
			await wait();
			fail('update');
			const rule = find(id);
			same(rule, expected);
			if (changes.name !== undefined) unique(changes.name, id);
			// As the server: every write moves `updated_at` forward.
			const updated_at = Math.max(NOW, (rule.updated_at ?? 0) + 1000);
			Object.assign(rule, structuredClone(changes), { updated_at });
			return { updated_at };
		},
		async remove(id, expected) {
			await wait();
			fail('remove');
			same(find(id), expected);
			rules = rules.filter((rule) => rule.id !== id);
		},
		async evaluate(person: RoleRulePerson) {
			await wait();
			fail('evaluate');
			if (options.outcome) return structuredClone(options.outcome);
			const match = (person.email ?? '').endsWith('@example.com');
			return {
				matched_rules: match ? ['rar_company'] : [],
				roles: match ? [{ role_id: 'role_editor', scope_type: 'global', scope_target: '' }] : [],
				groups: [],
				denied: false,
				deny_description: ''
			};
		}
	};
}

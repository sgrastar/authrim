/**
 * In-memory admin policies for Storybook and tests. Follows the Admin API's rules the pages react
 * to: a name is used once (409), a system policy refuses every change (404), a new policy starts
 * active, and the list is highest priority first.
 */
import type { AdminPoliciesClient, AdminPolicy } from '../admin-policies';
import { ApiError, ConflictError } from '../api-error';

export type FakeAdminPolicyCall = keyof AdminPoliciesClient;

export interface FakeAdminPoliciesOptions {
	policies?: AdminPolicy[];
	delay?: number;
	failOn?: Partial<Record<FakeAdminPolicyCall, 403 | 404 | 500>>;
}

const NOW = Date.UTC(2026, 10, 14, 2, 0, 0);

export function sampleAdminPolicies(): AdminPolicy[] {
	const policy = (over: Partial<AdminPolicy> & { id: string; name: string }): AdminPolicy => ({
		displayName: null,
		description: null,
		effect: 'allow',
		priority: 0,
		resourcePattern: '*',
		actions: ['*'],
		conditions: {},
		active: true,
		system: false,
		createdAt: NOW,
		updatedAt: NOW,
		...over
	});
	return [
		policy({
			id: 'pol_system',
			name: 'system_super_admin',
			displayName: 'Super administrators',
			description: 'Built in.',
			priority: 1000,
			conditions: { roles: ['super_admin'] },
			system: true
		}),
		policy({
			id: 'pol_delete',
			name: 'deny_user_delete',
			displayName: 'No user deletion',
			description: 'Support staff cannot delete users.',
			effect: 'deny',
			priority: 100,
			resourcePattern: 'admin:users:*',
			actions: ['delete'],
			conditions: { roles: ['support'], condition_type: 'all' }
		}),
		policy({
			id: 'pol_read',
			name: 'audit_read',
			priority: 10,
			resourcePattern: 'admin:audit:*',
			actions: ['read'],
			active: false
		})
	];
}

export function fakeAdminPolicies(options: FakeAdminPoliciesOptions = {}): AdminPoliciesClient {
	const policies = options.policies ?? sampleAdminPolicies();
	let created = 0;

	async function answer(call: FakeAdminPolicyCall): Promise<void> {
		if (options.delay) await new Promise((resolve) => setTimeout(resolve, options.delay));
		const status = options.failOn?.[call];
		if (status) throw new ApiError(status, 'fake', `fake ${status}`);
	}
	const copy = (policy: AdminPolicy): AdminPolicy => structuredClone(policy);
	const missing = () => new ApiError(404, 'not_found', 'Policy not found');
	function find(id: string): AdminPolicy {
		const found = policies.find((policy) => policy.id === id);
		if (!found) throw missing();
		return found;
	}
	function changeable(id: string): AdminPolicy {
		const found = find(id);
		if (found.system) throw missing();
		return found;
	}

	return {
		async list(query) {
			await answer('list');
			const matching = policies
				.filter((policy) => !query.activeOnly || policy.active)
				.sort((a, b) => b.priority - a.priority);
			return {
				items: matching.slice(query.offset, query.offset + query.limit).map(copy),
				total: matching.length
			};
		},
		async get(policyId) {
			await answer('get');
			return copy(find(policyId));
		},
		async create(input) {
			await answer('create');
			if (policies.some((policy) => policy.name === input.name)) {
				throw new ConflictError('Policy with this name already exists', {});
			}
			const policy: AdminPolicy = {
				...structuredClone(input),
				id: `pol_new_${++created}`,
				displayName: input.displayName || null,
				description: input.description || null,
				active: true,
				system: false,
				createdAt: NOW,
				updatedAt: NOW
			};
			policies.push(policy);
			return copy(policy);
		},
		async update(policyId, patch) {
			await answer('update');
			const policy = changeable(policyId);
			Object.assign(policy, structuredClone(patch));
			policy.displayName ||= null;
			policy.description ||= null;
			return copy(policy);
		},
		async setActive(policyId, active) {
			await answer('setActive');
			const policy = changeable(policyId);
			policy.active = active;
			return copy(policy);
		},
		async remove(policyId) {
			await answer('remove');
			policies.splice(policies.indexOf(changeable(policyId)), 1);
		}
	};
}

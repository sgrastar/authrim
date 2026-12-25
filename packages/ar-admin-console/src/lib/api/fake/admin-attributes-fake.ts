/**
 * In-memory admin attribute definitions for Storybook and tests. Follows the API's rules the page
 * reacts to: a name is used once (409), and a system attribute cannot be changed or deleted (404).
 */
import { ApiError, ConflictError } from '../api-error';
import type { AdminAttributeDefinition, AdminAttributesClient } from '../admin-attributes';

export interface FakeAdminAttributesOptions {
	attributes?: AdminAttributeDefinition[];
	delay?: number;
	failOn?: Partial<Record<keyof AdminAttributesClient, 403 | 404 | 500>>;
}

const attribute = (
	id: string,
	name: string,
	over: Partial<AdminAttributeDefinition> = {}
): AdminAttributeDefinition => ({
	id,
	name,
	displayName: null,
	description: null,
	type: 'string',
	allowedValues: [],
	minValue: null,
	maxValue: null,
	regexPattern: null,
	required: false,
	multiValued: false,
	system: false,
	...over
});

export function sampleAdminAttributes(): AdminAttributeDefinition[] {
	return [
		attribute('attr_clearance', 'clearance_level', {
			displayName: 'Clearance level',
			type: 'number',
			minValue: 1,
			maxValue: 5,
			required: true
		}),
		attribute('attr_department', 'department', {
			displayName: 'Department',
			description: 'The department the administrator works in.',
			type: 'enum',
			allowedValues: ['engineering', 'finance', 'support'],
			multiValued: true
		}),
		attribute('attr_system', 'employment_type', {
			displayName: 'Employment type',
			type: 'enum',
			allowedValues: ['employee', 'contractor'],
			system: true
		})
	];
}

export function fakeAdminAttributes(
	options: FakeAdminAttributesOptions = {}
): AdminAttributesClient {
	let attributes = structuredClone(options.attributes ?? sampleAdminAttributes());
	let next = 1;

	async function call<T>(name: keyof AdminAttributesClient, run: () => T): Promise<T> {
		if (options.delay) await new Promise((resolve) => setTimeout(resolve, options.delay));
		const status = options.failOn?.[name];
		if (status !== undefined) {
			throw new ApiError(status, status === 404 ? 'not_found' : 'error', `Failed (${status})`);
		}
		return run();
	}
	const changeable = (id: string) => {
		const found = attributes.find((item) => item.id === id);
		if (!found || found.system) throw new ApiError(404, 'not_found', 'Attribute not found');
		return found;
	};
	/** A copy without the page's reactive wrappers, as a request body would be. */
	const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

	return {
		list: () => call('list', () => structuredClone(attributes)),
		create: (input) =>
			call('create', () => {
				if (attributes.some((item) => item.name === input.name)) {
					throw new ConflictError('Attribute already exists', {});
				}
				const created = attribute(`attr_new_${next++}`, input.name, plain(input));
				attributes.push(created);
				return structuredClone(created);
			}),
		update: (id, patch) =>
			call('update', () => {
				const found = changeable(id);
				Object.assign(found, plain(patch));
				return structuredClone(found);
			}),
		remove: (id) =>
			call('remove', () => {
				changeable(id);
				attributes = attributes.filter((item) => item.id !== id);
			})
	};
}

import {
	buildRegistrationFlowEditor,
	defaultRegistrationFlowSpec,
	readRegistrationFlowEditor
} from '@authrim/ar-lib-core/types/registration-flow-graph';
import { describe, it, expect } from 'vitest';
import {
	buildLoginFlowEditor,
	defaultLoginFlowSpec
} from '@authrim/ar-lib-core/types/login-flow-graph';
import {
	rpServiceFlowDefinition,
	rpRegistrationServiceFlowDefinition
} from './rp-service-flow-definition';
describe('the RP service definition', () => {
	it('preserves registration policy, explicit screen and layout on an editable definition', () => {
		const spec = defaultRegistrationFlowSpec();
		spec.policy.eligibility = 'domain';
		spec.policy.allowed_domains = ['example.com'];
		const existing = buildRegistrationFlowEditor(spec);
		existing.nodes[0].position = { x: 10, y: 20 };
		const value = rpRegistrationServiceFlowDefinition(existing, spec, 'rp-signup');
		expect(readRegistrationFlowEditor(value)?.policy).toEqual(spec.policy);
		expect(readRegistrationFlowEditor(value)?.screenKey).toBe('rp-signup');
		expect(value.nodes[0].position).toEqual({ x: 10, y: 20 });
		expect(existing.nodes.find((node) => node.type === 'registration')?.config?.screen_ref).toBe(
			'registration'
		);
		expect(() => rpRegistrationServiceFlowDefinition(existing, spec, '')).toThrow();
	});

	it('uses the RP screen and profiles and preserves all saved steps and routes', () => {
		const spec = defaultLoginFlowSpec();
		const editor = buildLoginFlowEditor(spec);
		const before = structuredClone(editor);
		const value = rpServiceFlowDefinition(
			editor,
			{ ...spec, profileRef: 'members', sessionProfileRef: 'short' },
			'rp-login'
		);
		expect(value.edges).toEqual(before.edges);
		expect(editor).toEqual(before);
		expect(value.nodes.find((n) => n.type === 'authentication')?.config).toMatchObject({
			screen_ref: 'rp-login',
			authentication_profile_ref: 'members',
			session_profile_ref: 'short'
		});
	});
	it('requires a screen rather than silently selecting one', () => {
		expect(() => rpServiceFlowDefinition(null, defaultLoginFlowSpec(), '')).toThrow();
	});
});

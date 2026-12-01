import { describe, expect, it } from 'vitest';
import type { AdminUserProfile, UserProfileField } from '#lib/api/admin-users.js';
import { profileDraft, profileSubmission } from './profile-editor';

export function field(key: string, overrides: Partial<UserProfileField> = {}): UserProfileField {
	return {
		field_key: key,
		display_label: key,
		field_type: 'string',
		cardinality: 'single',
		is_required: false,
		is_pii: false,
		read_only: false,
		validation_rules: null,
		description: null,
		value: null,
		...overrides
	};
}

describe('schema-generated end user edits', () => {
	it('keeps false, zero, and separate multi-values, sending only changed fields', () => {
		const profile: AdminUserProfile = {
			fields: [
				field('email', { value: 'old@example.test' }),
				field('amount', { field_type: 'number', value: 0 }),
				field('enabled', { field_type: 'boolean', value: false }),
				field('tags', { cardinality: 'multi', value: ['a,b', 'c'] })
			]
		};
		const draft = profileDraft(profile);
		expect(profileSubmission(profile, draft)).toEqual({ change: {}, errors: {} });
		draft.email = 'new@example.test';
		draft.amount = '42';
		draft.enabled = 'true';
		draft.tags = ['a,b', 'd'];
		expect(profileSubmission(profile, draft)).toEqual({
			change: {
				email: 'new@example.test',
				amount: 42,
				enabled: true,
				tags: ['a,b', 'd']
			},
			errors: {}
		});
	});

	it('supports clearing optional values while refusing required fields and invalid typed values', () => {
		const profile = {
			fields: [
				field('code', { is_required: true, value: 'X' }),
				field('amount', { field_type: 'number', value: 5, validation_rules: { min: 0, max: 10 } }),
				field('tier', {
					field_type: 'enum',
					value: 'a',
					validation_rules: { enum_values: ['a', 'b'] }
				}),
				field('tags', { cardinality: 'multi', value: ['old'] })
			]
		};
		const draft = profileDraft(profile);
		draft.code = '';
		draft.amount = '11';
		draft.tier = 'unknown';
		draft.tags = [];
		expect(profileSubmission(profile, draft).errors).toEqual({
			code: 'usr.d.edit.required',
			amount: 'usr.d.edit.invalidValue',
			tier: 'usr.d.edit.invalidValue'
		});
		draft.code = 'X';
		draft.amount = '';
		draft.tier = '';
		expect(profileSubmission(profile, draft)).toEqual({
			change: { amount: null, tier: null, tags: [] },
			errors: {}
		});
	});

	it('does not send protected verification flags or modify untouched whitespace', () => {
		const profile = {
			fields: [
				field('email_verified', { field_type: 'boolean', read_only: true, value: true }),
				field('note', { value: '  original  ' })
			]
		};
		const draft = profileDraft(profile);
		draft.email_verified = 'false';
		expect(profileSubmission(profile, draft)).toEqual({ change: {}, errors: {} });
	});
});

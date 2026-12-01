import type {
	AdminUserProfile,
	AdminUserProfileChange,
	UserProfileField
} from '#lib/api/admin-users.js';
import type { MessageKey } from '#lib/i18n/i18n.svelte.js';
import { phoneProblem } from './user-model';

export type ProfileDraft = Record<string, string | string[]>;

export function profileDraft(profile: AdminUserProfile): ProfileDraft {
	return Object.fromEntries(
		profile.fields.map((field) => [
			field.field_key,
			field.cardinality === 'multi'
				? Array.isArray(field.value)
					? field.value.map(String)
					: []
				: field.value === null
					? ''
					: String(field.value)
		])
	);
}

function scalarProblem(field: UserProfileField, value: string): MessageKey | null {
	const rules = field.validation_rules ?? {};
	if (field.field_key === 'phone_number' && phoneProblem(value)) return 'usr.d.edit.phoneInvalid';
	if (field.field_key === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value))
		return 'usr.new.emailInvalid';
	if (field.field_type === 'number') {
		const n = Number(value);
		if (
			!Number.isFinite(n) ||
			(rules.min !== undefined && n < rules.min) ||
			(rules.max !== undefined && n > rules.max)
		)
			return 'usr.d.edit.invalidValue';
	}
	if (field.field_type === 'boolean' && value !== 'true' && value !== 'false')
		return 'usr.d.edit.invalidValue';
	if (
		field.field_type === 'date' &&
		(!/^\d{4}-\d{2}-\d{2}$/.test(value) ||
			!Number.isFinite(Date.parse(value)) ||
			(rules.min_date && value < rules.min_date) ||
			(rules.max_date && value > rules.max_date))
	)
		return 'usr.d.edit.invalidValue';
	if (
		field.field_type === 'enum' &&
		rules.enum_values?.length &&
		!rules.enum_values.includes(value)
	)
		return 'usr.d.edit.invalidValue';
	if (rules.min_length !== undefined && value.length < rules.min_length)
		return 'usr.d.edit.invalidValue';
	if (rules.max_length !== undefined && value.length > rules.max_length)
		return 'usr.d.edit.invalidValue';
	if (rules.pattern) {
		try {
			if (!new RegExp(rules.pattern).test(value)) return 'usr.d.edit.invalidValue';
		} catch {
			return 'usr.d.edit.invalidValue';
		}
	}
	return null;
}

export function profileSubmission(
	profile: AdminUserProfile,
	draft: ProfileDraft
): {
	change: AdminUserProfileChange;
	errors: Record<string, MessageKey>;
} {
	const saved = profileDraft(profile);
	const change: AdminUserProfileChange = {};
	const errors: Record<string, MessageKey> = {};
	for (const field of profile.fields) {
		if (field.read_only) continue;
		const raw = draft[field.field_key];
		const values = (Array.isArray(raw) ? raw : [raw ?? '']).map((v) => v.trim()).filter(Boolean);
		if (field.is_required && values.length === 0) errors[field.field_key] = 'usr.d.edit.required';
		for (const value of values) {
			const problem = scalarProblem(field, value);
			if (problem) errors[field.field_key] = problem;
		}
		if (JSON.stringify(raw) === JSON.stringify(saved[field.field_key])) continue;
		if (field.field_key === 'email' && values.length === 0)
			errors[field.field_key] = 'usr.new.emailRequired';
		const typed = values.map((v) =>
			field.field_type === 'number' ? Number(v) : field.field_type === 'boolean' ? v === 'true' : v
		);
		change[field.field_key] = field.cardinality === 'multi' ? typed : (typed[0] ?? null);
	}
	return { change, errors };
}

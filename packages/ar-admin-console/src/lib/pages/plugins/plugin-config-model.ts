/**
 * The configuration form of a plugin, read from its JSON Schema: which fields there are, what is
 * wrong with what was typed, and what to send. Kept apart from the form so it can be tested.
 *
 * A stored secret is never here: its field starts empty, and empty means "keep it".
 */
import { isSecretName, type PluginDetail } from '#lib/api/plugins.js';

export type FieldKind =
	| 'text'
	| 'email'
	| 'url'
	| 'number'
	| 'boolean'
	| 'choice'
	| 'secret'
	/** A list or an object: shown as not editable here. */
	| 'unsupported';

export interface ConfigField {
	/** Its place in the draft. Not the key, which may hold dots (a draft path splits on them). */
	id: string;
	key: string;
	kind: FieldKind;
	required: boolean;
	/** A secret that is set. */
	stored: boolean;
	description: string;
	min?: number;
	max?: number;
	decimal: boolean;
	minLength: number;
	maxLength?: number;
	choices: string[];
	default: unknown;
}

export type FieldValue = string | number | boolean | null;
export interface ConfigDraft {
	values: Record<string, FieldValue>;
}

export type FieldProblem =
	| 'required'
	| 'reenter'
	| 'email'
	| 'url'
	| 'tooShort'
	| 'cannotClear'
	| 'blank';

const numberOr = (value: unknown): number | undefined =>
	typeof value === 'number' ? value : undefined;

function kindOf(key: string, schema: Record<string, unknown>, external: boolean): FieldKind {
	// Every setting of an external plugin is a credential.
	if (external || isSecretName(key)) return 'secret';
	if (Array.isArray(schema.enum)) {
		return schema.enum.every((choice) => typeof choice === 'string') ? 'choice' : 'unsupported';
	}
	if (schema.type === 'boolean') return 'boolean';
	if (schema.type === 'number' || schema.type === 'integer') return 'number';
	if (schema.type !== 'string') return 'unsupported';
	if (schema.format === 'email') return 'email';
	if (schema.format === 'uri') return 'url';
	return 'text';
}

export function fieldsOf(plugin: PluginDetail): ConfigField[] {
	if (!plugin.schema) return [];
	const { properties, required } = plugin.schema;
	return Object.entries(properties)
		.filter(([, schema]) => !('const' in schema)) // Only one value is possible: nothing to set.
		.map(([key, schema], index) => ({
			id: `f${index}`,
			key,
			kind: kindOf(key, schema, plugin.kind === 'external'),
			required: required.includes(key),
			stored: plugin.secretsSet.includes(key),
			description: typeof schema.description === 'string' ? schema.description : '',
			min: numberOr(schema.minimum),
			max: numberOr(schema.maximum),
			decimal: schema.type === 'number',
			minLength: numberOr(schema.minLength) ?? 0,
			maxLength: numberOr(schema.maxLength),
			choices: Array.isArray(schema.enum) ? schema.enum.map(String) : [],
			default: schema.default
		}));
}

/** The values in effect; a setting never set shows its default. */
export function draftOf(fields: readonly ConfigField[], plugin: PluginDetail): ConfigDraft {
	const values: Record<string, FieldValue> = {};
	for (const field of fields) {
		const held = plugin.config[field.key] ?? field.default;
		if (field.kind === 'number') values[field.id] = typeof held === 'number' ? held : null;
		else if (field.kind === 'boolean') values[field.id] = held === true;
		else if (field.kind === 'secret') values[field.id] = '';
		else if (field.kind !== 'unsupported') values[field.id] = typeof held === 'string' ? held : '';
	}
	return { values };
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const empty = (value: FieldValue) => value === null || value === '';

/** What keeps a field from being saved, by field id. */
export function problemsOf(
	fields: readonly ConfigField[],
	saved: ConfigDraft,
	draft: ConfigDraft,
	external: boolean
): Record<string, FieldProblem> {
	const problems: Record<string, FieldProblem> = {};
	// The API replaces all of an external plugin's credentials at once: one left out is removed,
	// so every one that is set has to be entered again.
	const replacing = external && fields.some((field) => !empty(draft.values[field.id] ?? null));
	for (const field of fields) {
		if (field.kind === 'unsupported' || field.kind === 'boolean') continue;
		const value = draft.values[field.id] ?? null;
		if (field.kind === 'secret') {
			if (typeof value === 'string' && value !== '' && value.trim() === '')
				problems[field.id] = 'blank';
			else if (!empty(value)) continue;
			else if (replacing && field.stored) problems[field.id] = 'reenter';
			else if (field.required && !field.stored) problems[field.id] = 'required';
			continue;
		}
		if (empty(value)) {
			if (field.required) problems[field.id] = 'required';
			// The API has no way to unset one setting; only free text may be saved empty.
			else if (
				!empty(saved.values[field.id] ?? null) &&
				(field.kind !== 'text' || field.minLength > 0)
			)
				problems[field.id] = 'cannotClear';
			continue;
		}
		if (typeof value !== 'string') continue;
		if (field.required && value.trim() === '') problems[field.id] = 'required';
		else if (field.kind === 'email' && !EMAIL.test(value)) problems[field.id] = 'email';
		else if (field.kind === 'url' && !URL.canParse(value)) problems[field.id] = 'url';
		else if (value.length < field.minLength) problems[field.id] = 'tooShort';
	}
	return problems;
}

/** The settings to send, by key: only what changed. A secret left empty is not among them. */
export function changesOf(
	fields: readonly ConfigField[],
	saved: ConfigDraft,
	draft: ConfigDraft
): Record<string, unknown> {
	return Object.fromEntries(
		fields
			.filter((field) => field.kind !== 'unsupported')
			.filter((field) => draft.values[field.id] !== saved.values[field.id])
			.map((field) => [field.key, draft.values[field.id]])
	);
}

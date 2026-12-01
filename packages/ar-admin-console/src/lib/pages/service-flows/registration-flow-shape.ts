import {
	buildRegistrationFlowEditor,
	readRegistrationFlowEditor
} from '@authrim/ar-lib-core/types/registration-flow-graph';
import { MAX_FLOW_CONSENT_STEPS } from '@authrim/ar-lib-core/types/flow-step-condition';
/** JSON with its object keys in order, to compare two graphs by what they hold. */
function stable(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
	if (value && typeof value === 'object') {
		return `{${Object.keys(value as Record<string, unknown>)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${stable((value as Record<string, unknown>)[key])}`)
			.join(',')}}`;
	}
	return JSON.stringify(value);
}

/** What a graph runs by: its steps (kind and config, in order) and its edges. */
function runShape(editor: unknown): string {
	const graph = (editor ?? {}) as { nodes?: unknown[]; edges?: unknown[] };
	const nodes = (graph.nodes ?? []).map((node) => {
		const { id, type, config } = node as Record<string, unknown>;
		return { id, type, config: config ?? {} };
	});
	const edges = (graph.edges ?? [])
		.map((edge) => {
			const { source, source_handle, target } = edge as Record<string, unknown>;
			return { source, source_handle: source_handle ?? null, target };
		})
		.sort((a, b) => stable(a).localeCompare(stable(b)));
	return stable({ nodes, edges });
}

/**
 * The sign-up Flow every tenant was first given (before this page), as seeded: its steps, their
 * settings and edges exactly. One changed in the Flow editor since is not it.
 */
const SEEDED_SIGN_UP = (() => {
	const outputs = [
		{ id: 'mail_otp', label: 'Email OTP' },
		{ id: 'totp', label: 'Authenticator app' },
		{ id: 'passkey', label: 'Passkey' },
		{ id: 'facebook', label: 'Facebook' }
	];
	return runShape({
		nodes: [
			{ id: 'request', type: 'entry', config: { ui_kind: 'start' } },
			{
				id: 'registration-method',
				type: 'registration',
				config: {
					ui_kind: 'registration',
					authentication_profile_ref: 'default',
					screen_ref: 'registration',
					outputs
				}
			},
			{ id: 'account-create', type: 'account_action', config: { ui_kind: 'account' } },
			{ id: 'output', type: 'complete', config: { ui_kind: 'end' } }
		],
		edges: [
			{ source: 'request', source_handle: 'next', target: 'registration-method' },
			...outputs.map((output) => ({
				source: 'registration-method',
				source_handle: output.id,
				target: 'account-create'
			})),
			{ source: 'account-create', source_handle: 'completed', target: 'output' }
		]
	});
})();

function isSeededSignUp(editor: unknown): boolean {
	return runShape(editor) === SEEDED_SIGN_UP;
}

/**
 * Whether a saved Flow graph is one this page can show and save back without losing anything:
 * one it made (rebuilt from what it reads, it runs the same), or the sign-up every tenant was
 * first given. One with steps or settings made in the Flow editor is shown, not saved.
 */
export function isConsoleShaped(editor: unknown): boolean {
	if (isSeededSignUp(editor)) return true;
	const spec = readRegistrationFlowEditor(editor);
	// More consent steps than the console builds (made in the Flow editor): not its own.
	if (spec === null || spec.consents.length > MAX_FLOW_CONSENT_STEPS) return false;
	return runShape(buildRegistrationFlowEditor(spec)) === runShape(editor);
}

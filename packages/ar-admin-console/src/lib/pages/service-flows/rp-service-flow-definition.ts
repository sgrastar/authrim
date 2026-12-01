import {
	buildRegistrationFlowEditor,
	type RegistrationFlowSpec
} from '@authrim/ar-lib-core/types/registration-flow-graph';
import { isConsoleShaped } from './registration-flow-shape';
import {
	applyLoginFlowSpec,
	buildLoginFlowEditor,
	type LoginFlowSpec
} from '@authrim/ar-lib-core/types/login-flow-graph';
import type { FlowEditorState } from '@authrim/ar-lib-core';
/** Compile the settings edited on this RP; preserve existing screens, edges and conditions. */
export function rpServiceFlowDefinition(
	existing: FlowEditorState | null,
	spec: LoginFlowSpec,
	screenRef: string
): FlowEditorState {
	if (!screenRef.trim()) throw new Error('A sign-in screen is required');
	const editor = existing ? applyLoginFlowSpec(existing, spec) : buildLoginFlowEditor(spec);
	if (!editor) throw new Error('This service flow cannot be edited by this form');
	const auth = editor.nodes.filter((node) => node.type === 'authentication');
	if (auth.length !== 1) throw new Error('A single authentication step is required');
	auth[0].config = { ...auth[0].config, screen_ref: screenRef };
	return editor;
}

/** Registration is authored explicitly on the RP; never created while signing in. */
export function rpRegistrationServiceFlowDefinition(
	existing: FlowEditorState | null,
	spec: RegistrationFlowSpec,
	screenRef: string
): FlowEditorState {
	if (!screenRef.trim()) throw new Error('A registration screen is required');
	if (existing && !isConsoleShaped(existing))
		throw new Error('This service flow cannot be edited by this form');
	const next = buildRegistrationFlowEditor({ ...spec, screenKey: screenRef });
	return {
		...existing,
		...next,
		nodes: next.nodes.map((node) => ({
			...node,
			position:
				existing?.nodes.find((previous) => previous.id === node.id)?.position ?? node.position
		}))
	};
}

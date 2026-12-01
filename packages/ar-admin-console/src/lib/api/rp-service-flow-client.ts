import { errorFromResponse } from './api-error';
export type RpServiceFlowKind = 'login' | 'registration';
export interface RpServiceFlowDefinition {
	flowId?: string;
	readOnly?: boolean;
	canManageProtection?: boolean;
	editor: unknown;
	versionId: string | null;
	active: boolean;
}
export interface RpServiceFlowClient {
	setProtection?(flowId: string, readOnly: boolean): Promise<void>;
	get(
		clientId: string,
		signal?: AbortSignal,
		kind?: RpServiceFlowKind
	): Promise<RpServiceFlowDefinition | null>;
	save(
		clientId: string,
		editor: unknown,
		expectedVersionId: string | null,
		kind?: RpServiceFlowKind
	): Promise<RpServiceFlowDefinition>;
}
type Requester = (
	url: string,
	init?: RequestInit & { includeJsonContentType?: boolean }
) => Promise<Response>;
async function read(response: Response): Promise<RpServiceFlowDefinition | null> {
	if (!response.ok) throw await errorFromResponse(response);
	const body = (await response.json()) as {
		service_flow: null | {
			editor: unknown;
			version_id: string | null;
			active: boolean;
			flow_id?: string;
			read_only?: boolean;
			can_manage_protection?: boolean;
		};
	};
	if (body.service_flow === null) return null;
	const value = body.service_flow;
	if (
		!value ||
		typeof value !== 'object' ||
		typeof value.active !== 'boolean' ||
		!(value.version_id === null || typeof value.version_id === 'string')
	)
		throw new Error('Invalid service flow response');
	return {
		editor: value.editor,
		versionId: value.version_id,
		active: value.active,
		...(typeof value.flow_id === 'string' ? { flowId: value.flow_id } : {}),
		...(typeof value.read_only === 'boolean' ? { readOnly: value.read_only } : {}),
		...(typeof value.can_manage_protection === 'boolean'
			? { canManageProtection: value.can_manage_protection }
			: {})
	};
}
/** The RP definition is saved directly. No flow catalogue, selector or tenant fallback. */
export function createRpServiceFlowClient(request: Requester, base = ''): RpServiceFlowClient {
	const url = (id: string, kind: RpServiceFlowKind = 'login') =>
		`${base}/api/admin/clients/${encodeURIComponent(id)}/service-flow${kind === 'registration' ? '?kind=registration' : ''}`;
	return {
		async setProtection(id, readOnly) {
			const response = await request(
				`${base}/api/admin/flows/${encodeURIComponent(id)}/protection`,
				{
					method: 'PATCH',
					includeJsonContentType: true,
					body: JSON.stringify({ read_only: readOnly })
				}
			);
			if (!response.ok) throw await errorFromResponse(response);
		},
		get: async (id, signal, kind) => read(await request(url(id, kind), { signal })),
		save: async (id, editor, expectedVersionId, kind) => {
			const value = await read(
				await request(url(id, kind), {
					method: 'PUT',
					includeJsonContentType: true,
					body: JSON.stringify({ editor, expected_version_id: expectedVersionId })
				})
			);
			if (!value) throw new Error('Missing saved service flow');
			return value;
		}
	};
}

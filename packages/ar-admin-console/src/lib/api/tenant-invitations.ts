/**
 * Invitations to sign up to a tenant as an end user (`/api/admin/tenants/:id/invitations`): a
 * link, for one address or for whoever has it, that can carry a role or a group of the tenant.
 * Not the invitations of administrators (`admin-team.ts`).
 *
 * The API lists one tenant at a time, keeps no record of a cancelled one (the row is deleted) and
 * cannot send one again (its link is shown once, when it is made).
 */
import { API_BASE_URL, adminFetch } from './admin-request';
import { errorFromResponse } from './api-error';
import { stepUpHeaders, withStepUp } from './admin-step-up';

export interface TenantInvitation {
	id: string;
	tenantId: string;
	/** Null: anyone with the link can use it. */
	email: string | null;
	roleId: string | null;
	groupId: string | null;
	/** Null: no limit. */
	maxUses: number | null;
	useCount: number;
	/** Epoch ms. */
	expiresAt: number;
	createdAt: number;
}

export interface TenantInvitationList {
	/** The newest ones, `TENANT_INVITATIONS_LIMIT` at most. */
	invitations: TenantInvitation[];
	/** How many there are. */
	total: number;
}

export interface TenantInvitationsClient {
	list(
		tenantId: string,
		includeExpired: boolean,
		signal?: AbortSignal
	): Promise<TenantInvitationList>;
	/** The link stops working; the invitation is deleted. */
	cancel(tenantId: string, invitationId: string): Promise<void>;
}

/** The most the API lists at once. */
export const TENANT_INVITATIONS_LIMIT = 100;

type Row = Record<string, unknown>;

const record = (value: unknown): Row =>
	value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {};
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const textOrNull = (value: unknown): string | null =>
	typeof value === 'string' && value !== '' ? value : null;
const count = (value: unknown): number =>
	typeof value === 'number' && Number.isFinite(value) ? value : 0;

/** The API's times are in seconds; -1 uses means no limit. */
export function tenantInvitationFromRow(value: unknown, tenantId: string): TenantInvitation {
	const row = record(value);
	return {
		id: text(row.id),
		tenantId: text(row.tenant_id) || tenantId,
		email: textOrNull(row.invited_email),
		roleId: textOrNull(row.role_id),
		groupId: textOrNull(row.group_id),
		maxUses: row.max_uses === -1 ? null : count(row.max_uses),
		useCount: count(row.use_count),
		expiresAt: count(row.expires_at) * 1000,
		createdAt: count(row.created_at) * 1000
	};
}

export const httpTenantInvitations: TenantInvitationsClient = {
	async list(tenantId, includeExpired, signal) {
		const params = new URLSearchParams({
			limit: String(TENANT_INVITATIONS_LIMIT),
			...(includeExpired ? { include_expired: 'true' } : {})
		});
		const response = await adminFetch(`${invitationsUrl(tenantId)}?${params}`, {
			signal,
			tenantId
		});
		if (!response.ok) throw await errorFromResponse(response);
		const body = record(await response.json());
		return {
			invitations: (Array.isArray(body.items) ? body.items : []).map((item) =>
				tenantInvitationFromRow(item, tenantId)
			),
			total: count(body.total)
		};
	},
	async cancel(tenantId, invitationId) {
		await withStepUp(async (receipt) => {
			const response = await adminFetch(
				`${invitationsUrl(tenantId)}/${encodeURIComponent(invitationId)}`,
				{ method: 'DELETE', tenantId, headers: stepUpHeaders(receipt) }
			);
			if (!response.ok) throw await errorFromResponse(response);
		});
	}
};

function invitationsUrl(tenantId: string): string {
	return `${API_BASE_URL}/api/admin/tenants/${encodeURIComponent(tenantId)}/invitations`;
}

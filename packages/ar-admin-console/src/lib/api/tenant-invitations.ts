/**
 * Invitations to sign up to a tenant as an end user (`/api/admin/tenants/:id/invitations`): a
 * link, for one address or for whoever has it, that can carry a role or a group of the tenant.
 * Not the invitations of administrators (`admin-team.ts`).
 *
 * The API lists one tenant at a time, keeps no record of a cancelled one (the row is deleted) and
 * cannot send one again (its link is shown once, when it is made). An invitation addressed to an
 * e-mail address is mailed as it is made. The link holds a secret: never log it.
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

export interface NewTenantInvitation {
	/** Null: anyone with the link can use it, and nothing is mailed. */
	email: string | null;
	roleId: string | null;
	groupId: string | null;
	/** Null: no limit. */
	maxUses: number | null;
	/** 1 to `TENANT_INVITATION_MAX_HOURS`. */
	expiresInHours: number;
}

export interface CreatedTenantInvitation {
	id: string;
	/** Given once, here: the API keeps it to itself afterwards. */
	inviteUrl: string;
	/** Epoch ms. */
	expiresAt: number;
	/** The invitation was mailed to the address (always false without one). */
	emailSent: boolean;
}

export interface TenantInvitationsClient {
	list(
		tenantId: string,
		includeExpired: boolean,
		signal?: AbortSignal
	): Promise<TenantInvitationList>;
	/**
	 * A role or a group outside the admin's reach answers 403; a role that cannot be given or a
	 * group that is not active 400; an address while admin-sent e-mail is off 403.
	 */
	create(tenantId: string, input: NewTenantInvitation): Promise<CreatedTenantInvitation>;
	/** The link stops working; the invitation is deleted. */
	cancel(tenantId: string, invitationId: string): Promise<void>;
}

/** The most the API lists at once. */
export const TENANT_INVITATIONS_LIMIT = 100;
/** The API's limits on a new invitation. */
export const TENANT_INVITATION_MAX_HOURS = 720;
export const TENANT_INVITATION_MAX_USES = 1000;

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
	async create(tenantId, input) {
		return withStepUp(
			async (receipt) => {
				const response = await adminFetch(invitationsUrl(tenantId), {
					method: 'POST',
					tenantId,
					headers: stepUpHeaders(receipt),
					includeJsonContentType: true,
					body: JSON.stringify({
						invited_email: input.email,
						role_id: input.roleId,
						group_id: input.groupId,
						max_uses: input.maxUses ?? -1,
						expires_in_hours: input.expiresInHours
					})
				});
				if (!response.ok) throw await errorFromResponse(response);
				const body = record(await response.json());
				return {
					id: text(body.id),
					inviteUrl: text(body.invite_url),
					expiresAt: count(body.expires_at) * 1000,
					emailSent: body.email_sent === true
				};
			},
			undefined,
			{ tenantId }
		);
	},
	async cancel(tenantId, invitationId) {
		await withStepUp(
			async (receipt) => {
				const response = await adminFetch(
					`${invitationsUrl(tenantId)}/${encodeURIComponent(invitationId)}`,
					{ method: 'DELETE', tenantId, headers: stepUpHeaders(receipt) }
				);
				if (!response.ok) throw await errorFromResponse(response);
			},
			undefined,
			{ tenantId }
		);
	}
};

function invitationsUrl(tenantId: string): string {
	return `${API_BASE_URL}/api/admin/tenants/${encodeURIComponent(tenantId)}/invitations`;
}

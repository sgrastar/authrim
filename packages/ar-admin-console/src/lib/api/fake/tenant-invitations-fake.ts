/**
 * In-memory sign-up invitations of tenants for Storybook and tests. As the Admin API: one tenant
 * at a time, expired ones on request, the newest first, and a cancelled one is gone.
 */
import { ApiError } from '../api-error';
import {
	TENANT_INVITATIONS_LIMIT,
	type TenantInvitation,
	type TenantInvitationsClient
} from '../tenant-invitations';

export interface FakeTenantInvitationsOptions {
	invitations?: TenantInvitation[];
	delay?: number;
	/** Reading these tenants' invitations fails with this status. */
	failOn?: Record<string, 403 | 500>;
	failCancel?: 403 | 404 | 500;
}

const HOUR = 3_600_000;

export function sampleTenantInvitations(now = Date.now()): TenantInvitation[] {
	const invitation = (
		partial: Partial<TenantInvitation> & Pick<TenantInvitation, 'id' | 'tenantId'>
	): TenantInvitation => ({
		email: null,
		roleId: null,
		groupId: null,
		maxUses: 1,
		useCount: 0,
		expiresAt: now + 48 * HOUR,
		createdAt: now - 24 * HOUR,
		...partial
	});
	return [
		invitation({
			id: 'ti_1',
			tenantId: 'acme',
			email: 'riku.abe@example.com',
			roleId: 'role_editor'
		}),
		invitation({
			id: 'ti_2',
			tenantId: 'acme-staging',
			maxUses: null,
			useCount: 12,
			createdAt: now - 30 * HOUR
		}),
		invitation({
			id: 'ti_3',
			tenantId: 'acme',
			email: 'joined@example.com',
			useCount: 1,
			createdAt: now - 40 * HOUR
		}),
		invitation({
			id: 'ti_4',
			tenantId: 'acme',
			email: 'late@example.com',
			expiresAt: now - 5 * HOUR,
			createdAt: now - 80 * HOUR
		})
	];
}

export function fakeTenantInvitations(
	options: FakeTenantInvitationsOptions = {}
): TenantInvitationsClient {
	const invitations = structuredClone(options.invitations ?? sampleTenantInvitations());
	const wait = () => new Promise((resolve) => setTimeout(resolve, options.delay ?? 0));
	return {
		async list(tenantId, includeExpired) {
			await wait();
			const status = options.failOn?.[tenantId];
			if (status) throw new ApiError(status, '', `Fake failure ${status}`);
			const found = invitations
				.filter(
					(item) => item.tenantId === tenantId && (includeExpired || item.expiresAt > Date.now())
				)
				.sort((a, b) => b.createdAt - a.createdAt);
			return {
				invitations: structuredClone(found.slice(0, TENANT_INVITATIONS_LIMIT)),
				total: found.length
			};
		},
		async cancel(tenantId, invitationId) {
			await wait();
			if (options.failCancel)
				throw new ApiError(options.failCancel, '', `Fake failure ${options.failCancel}`);
			const index = invitations.findIndex(
				(item) => item.id === invitationId && item.tenantId === tenantId
			);
			if (index < 0) throw new ApiError(404, 'not_found', 'No such invitation');
			invitations.splice(index, 1);
		}
	};
}

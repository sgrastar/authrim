import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from './api-error';
import { httpTenantInvitations, tenantInvitationFromRow } from './tenant-invitations';

afterEach(() => vi.unstubAllGlobals());

const answer = (body: unknown, status = 200) => {
	const fetchMock = vi.fn(async () => Response.json(body, { status }));
	vi.stubGlobal('fetch', fetchMock);
	return fetchMock;
};
const lastCall = (fetchMock: ReturnType<typeof answer>) =>
	fetchMock.mock.calls.at(-1) as unknown as [string, RequestInit];

describe('tenant invitations', () => {
	it('reads times in seconds and -1 uses as no limit', () => {
		expect(
			tenantInvitationFromRow(
				{ id: 'i', max_uses: -1, use_count: 3, expires_at: 20, created_at: 10 },
				'acme'
			)
		).toEqual({
			id: 'i',
			tenantId: 'acme',
			email: null,
			roleId: null,
			groupId: null,
			maxUses: null,
			useCount: 3,
			expiresAt: 20_000,
			createdAt: 10_000
		});
	});

	it('lists a tenant’s, the expired ones on request, as that tenant', async () => {
		const fetchMock = answer({ items: [{ id: 'i' }], total: 140 });
		await expect(httpTenantInvitations.list('acme', true)).resolves.toMatchObject({ total: 140 });
		const [url, init] = lastCall(fetchMock);
		expect(url).toBe('/api/admin/tenants/acme/invitations?limit=100&include_expired=true');
		expect(new Headers(init.headers).get('X-Tenant-Id')).toBe('acme');
	});

	it('cancels one, and passes a refusal on', async () => {
		const fetchMock = answer({ success: true });
		await httpTenantInvitations.cancel('acme', 'i 1');
		const [url, init] = lastCall(fetchMock);
		expect(url).toBe('/api/admin/tenants/acme/invitations/i%201');
		expect(init.method).toBe('DELETE');
		answer({ error: 'access_denied' }, 403);
		await expect(httpTenantInvitations.cancel('acme', 'i')).rejects.toBeInstanceOf(ApiError);
	});
});

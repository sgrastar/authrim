import { describe, it, expect, vi } from 'vitest';
import { createRpServiceFlowClient } from './rp-service-flow-client';
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
describe('RP service-definition HTTP contract', () => {
	it('addresses registration separately on read and save', async () => {
		const request = vi.fn(async () =>
			response({ service_flow: { editor: {}, version_id: 'reg-v1', active: true } })
		);
		const client = createRpServiceFlowClient(request);
		await client.get('rp/a', undefined, 'registration');
		expect(request).toHaveBeenLastCalledWith(
			'/api/admin/clients/rp%2Fa/service-flow?kind=registration',
			expect.anything()
		);
		await client.save('rp/a', { registration: true }, null, 'registration');
		expect(request).toHaveBeenLastCalledWith(
			'/api/admin/clients/rp%2Fa/service-flow?kind=registration',
			expect.objectContaining({ method: 'PUT' })
		);
	});

	it('loads only the named RP and writes its definition with a version precondition', async () => {
		const request = vi.fn(async (_url: string, _init?: RequestInit) =>
			response({
				service_flow: { editor: { nodes: [], edges: [] }, version_id: 'v2', active: true }
			})
		);
		const client = createRpServiceFlowClient(request);
		expect(await client.get('rp/a')).toEqual({
			editor: { nodes: [], edges: [] },
			versionId: 'v2',
			active: true
		});
		await client.save('rp/a', { nodes: [], edges: [] }, 'v1');
		expect(request).toHaveBeenLastCalledWith(
			'/api/admin/clients/rp%2Fa/service-flow',
			expect.objectContaining({
				method: 'PUT',
				body: JSON.stringify({ editor: { nodes: [], edges: [] }, expected_version_id: 'v1' })
			})
		);
		expect(
			request.mock.calls.every(
				([url]) => !url.includes('/flow-assignments') && !url.includes('/flows?')
			)
		).toBe(true);
	});
	it('distinguishes unconfigured, failed reads and rejected saves', async () => {
		expect(
			await createRpServiceFlowClient(async () => response({ service_flow: null })).get('rp')
		).toBeNull();
		const denied = createRpServiceFlowClient(async () => response({ error: 'forbidden' }, 403));
		await expect(denied.get('rp')).rejects.toThrow();
		await expect(denied.save('rp', {}, null)).rejects.toThrow();
		await expect(createRpServiceFlowClient(async () => response({})).get('rp')).rejects.toThrow();
	});
});

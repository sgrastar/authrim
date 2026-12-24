import { afterEach, describe, expect, it, vi } from 'vitest';
import { httpPlatformBackup, type BackupSelection } from './platform-backup';

afterEach(() => vi.unstubAllGlobals());

const SELECTION: BackupSelection = {
	settings: true,
	users: false,
	admin: false,
	artifacts: false,
	logs: { audit: false, other: false, sensitive: false, period: 30 }
};
const PASSPHRASE = 'correct horse battery staple';

/** Answers like the API; `failAt` makes one step refuse. */
async function api(failAt?: string) {
	const pair = await crypto.subtle.generateKey(
		{
			name: 'RSA-OAEP',
			modulusLength: 2048,
			publicExponent: new Uint8Array([1, 0, 1]),
			hash: 'SHA-256'
		},
		true,
		['encrypt', 'decrypt']
	);
	const publicKey = await crypto.subtle.exportKey('jwk', pair.publicKey);
	const calls: { path: string; tenant: string | null; body: string }[] = [];
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url: string, init: RequestInit) => {
			const path = url.slice(url.indexOf('/tenant-backups') + '/tenant-backups'.length);
			calls.push({
				path,
				tenant: new Headers(init.headers).get('X-Tenant-Id'),
				body: String(init.body ?? '')
			});
			if (failAt && path.endsWith(failAt)) {
				return Response.json({ error: 'backup_key_service_unavailable' }, { status: 503 });
			}
			if (path === '/exports') return Response.json({ id: 'op1', revision: 1 }, { status: 201 });
			if (path.endsWith('/key-challenges')) {
				return Response.json({
					publicKey,
					context: {
						tenantId: 'acme',
						operationId: 'op1',
						requestDigest: 'a'.repeat(64),
						challengeId: 'ch1',
						expiresAt: Date.now() + 600_000
					}
				});
			}
			return Response.json({ id: 'op1', state: 'queued' }, { status: 202 });
		})
	);
	return calls;
}

describe('tenant backup export', () => {
	it('registers, hands over the sealed key and starts, for the named tenant', async () => {
		const calls = await api();
		await httpPlatformBackup.startExport('acme', SELECTION, PASSPHRASE);
		expect(calls.map((call) => call.path)).toEqual([
			'/exports',
			'/op1/key-challenges',
			'/op1/key-challenges/ch1/accept',
			'/op1/start'
		]);
		expect(calls.every((call) => call.tenant === 'acme')).toBe(true);
		const accepted = JSON.parse(calls[2].body) as { envelope: string; handoff: string };
		expect(accepted.envelope).toMatch(/^[0-9a-f]{186}$/);
		expect(accepted.handoff).toMatch(/^[0-9a-f]{512}$/);
		expect(JSON.parse(calls[3].body)).toEqual({ revision: 1, challengeId: 'ch1' });
		// The passphrase never leaves the browser.
		expect(calls.some((call) => call.body.includes(PASSPHRASE))).toBe(false);
	});

	it('stops the registered export when a later step fails, and reports that failure', async () => {
		const calls = await api('/start');
		await expect(
			httpPlatformBackup.startExport('acme', SELECTION, PASSPHRASE)
		).rejects.toMatchObject({ status: 503 });
		expect(calls.at(-1)?.path).toBe('/op1/cancel');
	});
});

describe('tenant backup stop', () => {
	/** Serves one operation and records what is sent. */
	function operation(values: { id?: string; kind: string; state: string }) {
		const sent: string[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string, init: RequestInit) => {
				sent.push(`${init.method ?? 'GET'} ${url.slice(url.indexOf('/tenant-backups'))}`);
				return Response.json({ id: 'op1', ...values });
			})
		);
		return sent;
	}

	it('reads the export again, then cancels it', async () => {
		const sent = operation({ kind: 'export', state: 'running' });
		await httpPlatformBackup.stopExport('acme', 'op1');
		expect(sent).toEqual(['GET /tenant-backups/op1', 'POST /tenant-backups/op1/cancel']);
	});

	it.each([
		['a restore', { kind: 'import', state: 'waiting' }],
		['a finished export', { kind: 'export', state: 'completed' }],
		['another operation', { id: 'op2', kind: 'export', state: 'running' }]
	])('sends no cancel for %s', async (_, values) => {
		const sent = operation(values);
		await expect(httpPlatformBackup.stopExport('acme', 'op1')).rejects.toMatchObject({
			status: 409
		});
		expect(sent).toEqual(['GET /tenant-backups/op1']);
	});
});

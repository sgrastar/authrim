import { describe, expect, it } from 'vitest';
import type { TenantInfo, TenantInfoClient } from '#lib/api/tenant-info.js';
import { issuerForNewApp, loadTenantIssuer } from './tenant-issuer';

const info = (issuer: string): TenantInfoClient =>
	({ get: async () => ({ issuer }) as TenantInfo }) as unknown as TenantInfoClient;

describe('the tenant issuer suggested as the target of access tokens', () => {
	it('is the issuer the tenant info names', async () => {
		expect(await loadTenantIssuer(info('https://id.example.com'), 'tenant')).toBe(
			'https://id.example.com'
		);
	});

	it('is null without a tenant, for a value that is not a web address, and on a failed read', async () => {
		expect(await loadTenantIssuer(info('https://id.example.com'), null)).toBeNull();
		expect(await loadTenantIssuer(info(''), 'tenant')).toBeNull();
		const failing = {
			get: () => Promise.reject(new Error('forbidden'))
		} as unknown as TenantInfoClient;
		expect(await loadTenantIssuer(failing, 'tenant')).toBeNull();
	});
});

describe('the issuer for an app about to be created', () => {
	it('is the issuer of the tenant in view', async () => {
		expect(await issuerForNewApp(info('https://id.example.com'), () => 'a')).toBe(
			'https://id.example.com'
		);
	});

	it('stops the creation when the tenant in view changed while it was read', async () => {
		let tenant = 'a';
		const switching = {
			get: async () => {
				tenant = 'b';
				return { issuer: 'https://a.example.com' } as TenantInfo;
			}
		} as unknown as TenantInfoClient;
		await expect(issuerForNewApp(switching, () => tenant)).rejects.toThrow();
	});
});

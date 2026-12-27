import { describe, expect, it } from 'vitest';
import { NO_ACCESS, type AdminAccess } from '#lib/access/access.js';
import { ApiError } from '#lib/api/api-error.js';
import { sampleEmailPlugins, sampleEmailProviders } from '#lib/api/fake/email-settings-fake.js';
import {
	chosenOrder,
	emailSettingsAccess,
	emailSettingsErrorKey,
	moveProvider,
	unavailableProviders
} from './email-settings-model';

const admin: AdminAccess = {
	platform: false,
	roles: [],
	permissions: ['admin:settings:read', 'admin:settings:write']
};

describe('access', () => {
	it('mirrors the permissions and the capability', () => {
		expect(emailSettingsAccess(admin)).toMatchObject({ read: true, write: true });
		expect(emailSettingsAccess({ ...admin, permissions: ['admin:settings:read'] })).toMatchObject({
			read: true,
			write: false
		});
		expect(
			emailSettingsAccess({ ...admin, disabledCapabilities: ['email_provider_config'] })
		).toEqual({ read: true, write: false, capabilityOff: true });
		expect(emailSettingsAccess(NO_ACCESS).read).toBe(false);
		expect(emailSettingsAccess(null)).toEqual({
			read: false,
			write: false,
			capabilityOff: false
		});
	});
});

describe('the order', () => {
	it('keeps only providers that can be chosen, once each', () => {
		const providers = sampleEmailProviders();
		expect(
			chosenOrder({
				providers,
				order: ['gone', 'notifier-cloudflare', 'notifier-cloudflare']
			})
		).toEqual(['notifier-cloudflare']);
	});

	it('moves one place and stops at the ends', () => {
		expect(moveProvider(['a', 'b', 'c'], 'b', -1)).toEqual(['b', 'a', 'c']);
		expect(moveProvider(['a', 'b', 'c'], 'b', 1)).toEqual(['a', 'c', 'b']);
		expect(moveProvider(['a', 'b'], 'a', -1)).toEqual(['a', 'b']);
		expect(moveProvider(['a', 'b'], 'b', 1)).toEqual(['a', 'b']);
		expect(moveProvider(['a'], 'z', 1)).toEqual(['a']);
	});

	it('lists the email plugins that are not offered, with the reason', () => {
		const found = unavailableProviders(
			[
				...sampleEmailPlugins(),
				{ ...sampleEmailPlugins()[0], id: 'notifier-console' },
				{ ...sampleEmailPlugins()[0], id: 'sms', capabilities: ['notifier.sms'] }
			],
			{ order: [], providers: sampleEmailProviders() }
		);
		expect(found.map((item) => [item.plugin.id, item.reason])).toEqual([
			['notifier-acme', 'missing'],
			['notifier-legacy', 'off']
		]);
	});
});

describe('refusals', () => {
	it('names what the API said', () => {
		expect(emailSettingsErrorKey(new ApiError(403, 'capability_disabled', ''))).toBe(
			'es.error.capabilityOff'
		);
		expect(emailSettingsErrorKey(new ApiError(403, 'forbidden', ''))).toBe('es.error.forbidden');
		expect(emailSettingsErrorKey(new ApiError(400, 'invalid_provider', ''))).toBe(
			'es.error.invalidProvider'
		);
		expect(emailSettingsErrorKey(new Error('x'))).toBe('es.error.generic');
	});
});

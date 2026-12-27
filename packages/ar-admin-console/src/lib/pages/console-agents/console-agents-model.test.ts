import { describe, expect, it } from 'vitest';
import { ApiError, ConflictError, ReleasePausedError } from '#lib/api/api-error.js';
import { sampleAgentSettings } from '#lib/api/fake/console-agents-fake.js';
import {
	actorName,
	consoleAgentsAccess,
	consoleAgentsErrorKey,
	settingsDraft,
	settingsProblems,
	settingsToSave,
	shownStatus
} from './console-agents-model';

const access = (...permissions: string[]) =>
	consoleAgentsAccess({ platform: true, roles: [], permissions });

describe('access', () => {
	it('shows nothing without a session or a permission', () => {
		expect(Object.values(consoleAgentsAccess(null))).not.toContain(true);
		expect(Object.values(access())).not.toContain(true);
	});

	it('needs the write permission as well to revoke', () => {
		expect(access('admin:agent_grants:read', 'admin:agent_grants:revoke').revoke).toBe(false);
		expect(access('admin:agent_grants:*')).toMatchObject({ read: true, write: true, revoke: true });
	});

	it('keeps grants and settings apart', () => {
		expect(access('admin:agent_settings:read')).toMatchObject({
			read: false,
			settingsRead: true,
			settingsWrite: false
		});
	});
});

describe('how a grant stands', () => {
	it('is expired only while the API still calls it active', () => {
		expect(shownStatus({ status: 'active', expiresAt: 10 }, 10)).toBe('expired');
		expect(shownStatus({ status: 'active', expiresAt: 11 }, 10)).toBe('active');
		expect(shownStatus({ status: 'active', expiresAt: null }, 10)).toBe('active');
		expect(shownStatus({ status: 'suspended', expiresAt: 1 }, 10)).toBe('suspended');
	});
});

describe('names', () => {
	it('names administrators and leaves other callers as they are', () => {
		const names = new Map([['adm_1', 'Aiko']]);
		expect(actorName(names, 'admin_user:adm_1')).toBe('Aiko');
		expect(actorName(names, 'admin_user:adm_9')).toBe('adm_9');
		expect(actorName(names, 'client:adm_1')).toBe('client:adm_1');
	});
});

describe('settings', () => {
	const loaded = sampleAgentSettings();
	const draft = settingsDraft(loaded);

	it('saves the draft over everything that was read', () => {
		expect(settingsToSave(loaded, { ...draft, enabled: false, rateLimitPerMinute: 60 })).toEqual({
			...loaded,
			enabled: false,
			rateLimitPerMinute: 60
		});
	});

	it('refuses an empty, broken or out-of-range number', () => {
		for (const value of [null, 59, 901, 60.5]) {
			const changed = { ...draft, maxTokenTtlSeconds: value };
			expect(settingsProblems(changed)).toEqual({ maxTokenTtlSeconds: 'range' });
			expect(settingsToSave(loaded, changed)).toBeNull();
		}
	});

	it('holds the inner limits under the outer ones', () => {
		expect(
			settingsProblems({
				...draft,
				requestRateLimitPerMinute: 20,
				sessionInitializationRateLimitPerMinute: 21
			})
		).toEqual({ sessionInitializationRateLimitPerMinute: 'overRequests' });
		expect(
			settingsProblems({
				...draft,
				rateLimitPerMinute: 5,
				publicClientStandardRateLimitPerMinute: 6
			})
		).toEqual({ publicClientStandardRateLimitPerMinute: 'overActions' });
	});
});

describe('refusals', () => {
	it('reads the code of a conflict from its body', () => {
		const conflict = (error: string) => new ConflictError(error, { error });
		expect(consoleAgentsErrorKey(conflict('AGENT_GRANT_ALREADY_EXISTS'))).toBe('cag.error.exists');
		expect(consoleAgentsErrorKey(conflict('AGENT_GRANT_NOT_ACTIVE'))).toBe('cag.error.changed');
	});

	it('tells "turned off" from "not found", though both are 404', () => {
		expect(consoleAgentsErrorKey(new ApiError(404, 'AGENT_MCP_DISABLED', ''))).toBe(
			'cag.error.off'
		);
		expect(consoleAgentsErrorKey(new ApiError(404, 'AGENT_GRANT_NOT_FOUND', ''))).toBe(
			'cag.error.notFound'
		);
	});

	it('falls back by status', () => {
		expect(consoleAgentsErrorKey(new ApiError(403, 'x', ''))).toBe('cag.error.forbidden');
		expect(consoleAgentsErrorKey(new ApiError(400, 'x', ''))).toBe('cag.error.refused');
		expect(consoleAgentsErrorKey(new ApiError(503, 'x', ''))).toBe('cag.error.generic');
		expect(consoleAgentsErrorKey(new ReleasePausedError(409, 'x', ''))).toBe('cag.error.paused');
		expect(consoleAgentsErrorKey(new Error('x'))).toBe('cag.error.generic');
	});
});

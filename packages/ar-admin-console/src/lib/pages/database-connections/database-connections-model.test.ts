import { describe, expect, it } from 'vitest';
import type { AdminAccess } from '#lib/access/access.js';
import { ApiError } from '#lib/api/api-error.js';
import { sampleDatabaseConnections } from '#lib/api/fake/database-connections-fake.js';
import {
	configEntries,
	credentialFrom,
	credentialKind,
	databaseConnectionsAccess,
	databaseErrorKey,
	draftOf,
	newConfig,
	patchOf,
	withoutAddresses
} from './database-connections-model';

const who = (permissions: string[], platform = true): AdminAccess => ({
	platform,
	roles: [],
	permissions
});

describe('access', () => {
	it('needs a global assignment', () => {
		expect(databaseConnectionsAccess(who(['*'], false))).toMatchObject({
			list: false,
			read: false,
			remove: false
		});
		expect(databaseConnectionsAccess(who(['*']))).toMatchObject({
			list: true,
			replaceCredential: true,
			test: true,
			unrestricted: true
		});
	});

	it('asks for the update permission to test and to replace a credential', () => {
		const partial = databaseConnectionsAccess(
			who([
				'admin:database_connections:test',
				'admin:database_connections:credentials:write',
				'admin:database_connections:read'
			])
		);
		expect(partial).toMatchObject({ test: false, replaceCredential: false, unrestricted: false });
	});
});

describe('configuration and credentials', () => {
	const [, , archive] = sampleDatabaseConnections();

	it('builds only the fields the provider reads', () => {
		const values = { bindingRef: ' HD ', dialect: 'mysql' as const };
		expect(newConfig('hyperdrive', values)).toEqual({ bindingRef: 'HD', dialect: 'mysql' });
		expect(newConfig('d1', values)).toEqual({ bindingRef: 'HD' });
		expect(newConfig('custom', values)).toEqual({});
	});

	it('keeps what it does not edit, and sends the config only when it changed', () => {
		const connection = { ...archive, config: { binding: 'OLD', pool: 'p' } };
		const saved = draftOf(connection);
		expect(saved.bindingRef).toBe('OLD');
		expect(patchOf(connection, saved, { ...saved, displayName: 'New' })).toEqual({
			displayName: 'New'
		});
		expect(patchOf(connection, saved, { ...saved, bindingRef: 'NEW', enabled: true })).toEqual({
			status: 'active',
			config: { pool: 'p', bindingRef: 'NEW' }
		});
	});

	it('reads a credential by provider', () => {
		expect(credentialKind('d1')).toBeNull();
		expect(credentialFrom('connectionString', ' dummy ')).toEqual({ connectionString: 'dummy' });
		expect(credentialFrom('json', '{"token":"dummy"}')).toEqual({ token: 'dummy' });
		expect(credentialFrom('json', '[1]')).toBeNull();
		expect(credentialFrom('json', 'nope')).toBeNull();
	});

	it('does not show values that may hold a secret', () => {
		const connection = {
			...archive,
			provider: 'custom' as const,
			config: { connectionString: 'x', host: 'db://a:b@c', note: 'ok' }
		};
		expect(configEntries(connection, false)).toEqual([
			{ key: 'connectionString', value: null },
			{ key: 'host', value: null },
			{ key: 'note', value: 'ok' }
		]);
		expect(withoutAddresses('failed: postgres://u:p@h/db now')).toBe('failed: … now');
	});
});

describe('refusals', () => {
	it('names the approval refusal', () => {
		expect(databaseErrorKey(new ApiError(403, 'approval_required', ''))).toBe('dbc.error.approval');
		expect(databaseErrorKey(new ApiError(403, 'access_denied', ''))).toBe('dbc.error.forbidden');
		expect(databaseErrorKey(new Error())).toBe('dbc.error.generic');
	});
});

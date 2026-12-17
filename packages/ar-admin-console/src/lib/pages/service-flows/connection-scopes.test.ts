// The registered scopes of an app in its live general settings: read from the stored
// space-separated string, typed with commas, and sent back only when the set itself changed.
import { describe, expect, it } from 'vitest';
import type { ClientDetail, ClientSettingsClient } from '#lib/api/clients.js';
import {
	basicSettingsAnswers,
	clientBasicUpdate,
	clientUpdateChanges
} from './connection-basic-settings';
import { emptyAnswers, tokenTargetProblem } from './connection-model';

const detail: ClientDetail = {
	id: 'app',
	name: 'App',
	enabled: false,
	redirectUris: ['https://app.example.com/callback'],
	enableBlockers: [],
	applicationType: 'web',
	authMethod: 'client_secret_basic',
	pkce: true,
	scope: 'openid profile'
};
const answersOf = (source: ClientDetail) =>
	basicSettingsAnswers({ kind: 'rp', detail: source, client: {} as ClientSettingsClient });

describe('registered scopes in the live general settings', () => {
	it('shows the stored scopes separated by commas', () => {
		expect(answersOf(detail).rp.scopeText).toBe('openid, profile');
		expect(answersOf({ ...detail, scope: null }).rp.scopeText).toBe('');
	});

	it('sends nothing while the set is the same, however it is typed', () => {
		const answers = answersOf(detail);
		expect(clientBasicUpdate(detail, answers)).not.toHaveProperty('scope');
		answers.rp.scopeText = ' openid,profile ,';
		expect(clientBasicUpdate(detail, answers)).not.toHaveProperty('scope');
	});

	it('sends a changed set space-separated', () => {
		const answers = answersOf(detail);
		answers.rp.scopeText = 'openid, profile, email';
		expect(clientBasicUpdate(detail, answers).scope).toBe('openid profile email');
	});

	it('refuses a list without openid, an invalid token and clearing stored scopes', () => {
		const answers = answersOf(detail);
		for (const typed of ['profile', 'openid, pro"file', '']) {
			answers.rp.scopeText = typed;
			expect(() => clientBasicUpdate(detail, answers)).toThrow('Invalid scopes');
		}
	});

	it('leaves an empty field alone when nothing is stored', () => {
		const source = { ...detail, scope: null };
		expect(clientBasicUpdate(source, answersOf(source))).not.toHaveProperty('scope');
	});

	it('leaves stored scopes alone for a form that never showed the field', () => {
		const answers = emptyAnswers(true);
		answers.rp.name = detail.name;
		answers.rp.redirectUris = [...detail.redirectUris];
		answers.rp.authMethod = 'client_secret_basic';
		expect(answers.rp.scopeText).toBeUndefined();
		expect(clientBasicUpdate(detail, answers)).not.toHaveProperty('scope');
	});

	it('saves other settings of a client whose stored scopes this form would not accept', () => {
		const source = {
			...detail,
			scope: 'api:read',
			advanced: { grant_types: ['client_credentials'] },
			updatedAt: 5
		};
		const answers = answersOf(source);
		answers.rp.name = 'Renamed';
		expect(clientBasicUpdate(source, answers)).toEqual({
			client_name: 'Renamed',
			expected_updated_at: 5
		});
		answers.rp.scopeText = 'api:read, api:write';
		expect(clientBasicUpdate(source, answers).scope).toBe('api:read api:write');
	});

	it('has nothing to send for an edit that changes no stored value', () => {
		const source = { ...detail, updatedAt: 5 };
		const answers = answersOf(source);
		answers.rp.scopeText = 'openid,profile';
		const update = clientBasicUpdate(source, answers);
		expect(update).toEqual({ expected_updated_at: 5 });
		expect(clientUpdateChanges(update)).toBe(false);
		expect(clientUpdateChanges({ ...update, scope: 'openid' })).toBe(true);
	});

	it('sends nothing for a reordered list', () => {
		const answers = answersOf(detail);
		answers.rp.scopeText = 'profile, openid';
		expect(clientBasicUpdate(detail, answers)).not.toHaveProperty('scope');
	});

	it('never rewrites a stored scope that holds a comma', () => {
		const source = { ...detail, scope: 'openid api,read' };
		const answers = answersOf(source);
		expect(answers.rp.scopeText).toBeUndefined();
		answers.rp.name = 'Renamed';
		expect(clientBasicUpdate(source, answers)).not.toHaveProperty('scope');
	});

	it('judges openid by the grant types the save will leave', () => {
		const source = { ...detail, scope: 'openid api:read' };
		const answers = answersOf(source);
		answers.rp.scopeText = 'api:read';
		expect(() => clientBasicUpdate(source, answers)).toThrow('Invalid scopes');
		expect(clientBasicUpdate(source, answers, ['client_credentials']).scope).toBe('api:read');
	});
});

describe('default target of access tokens in the live general settings', () => {
	it('shows the stored target, or nothing', () => {
		expect(answersOf(detail).rp.tokenTarget).toBe('');
		expect(answersOf({ ...detail, defaultResource: 'https://id.example.com' }).rp.tokenTarget).toBe(
			'https://id.example.com'
		);
	});

	it('sends a new target trimmed, and nothing while it is unchanged', () => {
		const answers = answersOf(detail);
		expect(clientBasicUpdate(detail, answers)).not.toHaveProperty('default_resource');
		answers.rp.tokenTarget = ' https://id.example.com ';
		expect(clientBasicUpdate(detail, answers).default_resource).toBe('https://id.example.com');
	});

	it('clears a stored target with null', () => {
		const source = { ...detail, defaultResource: 'https://id.example.com' };
		const answers = answersOf(source);
		answers.rp.tokenTarget = '  ';
		expect(clientBasicUpdate(source, answers).default_resource).toBeNull();
	});

	it('refuses an edit that is not an absolute URI, but leaves an older value alone', () => {
		const answers = answersOf(detail);
		for (const bad of ['id.example.com', 'https://a.example/#x', 'https://a b.example']) {
			answers.rp.tokenTarget = bad;
			expect(() => clientBasicUpdate(detail, answers)).toThrow('Invalid token target');
		}
		// Not only web addresses: the server takes any absolute URI without a fragment.
		answers.rp.tokenTarget = 'svc://wallet-api';
		expect(clientBasicUpdate(detail, answers).default_resource).toBe('svc://wallet-api');
		const source = { ...detail, defaultResource: 'not a uri' };
		const kept = answersOf(source);
		kept.rp.name = 'Renamed';
		expect(clientBasicUpdate(source, kept)).not.toHaveProperty('default_resource');
		expect(tokenTargetProblem('not a uri', 'not a uri')).toBeUndefined();
	});

	it('refuses a target outside the list the client is limited to', () => {
		const source = { ...detail, allowedTokenTargets: ['https://api.example.com'] };
		const answers = answersOf(source);
		answers.rp.tokenTarget = 'https://id.example.com';
		expect(() => clientBasicUpdate(source, answers)).toThrow('Invalid token target');
		answers.rp.tokenTarget = 'https://api.example.com';
		expect(clientBasicUpdate(source, answers).default_resource).toBe('https://api.example.com');
	});

	it('refuses clearing the target when the default audience that takes over is outside the list', () => {
		const source = {
			...detail,
			defaultResource: 'https://api.example.com',
			allowedTokenTargets: ['https://api.example.com']
		};
		const answers = answersOf(source);
		answers.rp.tokenTarget = '';
		expect(clientBasicUpdate(source, answers).default_resource).toBeNull();
		expect(() =>
			clientBasicUpdate(source, answers, undefined, 'https://other.example.com')
		).toThrow('Invalid token target');
		expect(
			clientBasicUpdate(source, answers, undefined, 'https://api.example.com').default_resource
		).toBeNull();
	});
});

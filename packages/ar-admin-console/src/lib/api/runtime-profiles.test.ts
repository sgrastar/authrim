import { describe, expect, it } from 'vitest';
import { runtimeProfilesFrom } from './runtime-profiles';

describe('runtimeProfilesFrom', () => {
	const list = {
		profiles: {
			audit: [
				{
					id: 'audit-siem',
					label: 'SIEM',
					primary: null,
					sinks: [{ type: 'http', url: 'https://secret.example', headers: { a: 'b' } }],
					retention: { eventLogRetentionDays: 30, piiLogRetentionDays: null }
				}
			],
			residency: [{ id: 'eu', builtin: true, jurisdiction: 'eu', locationHint: 'weur' }]
		},
		activation_status: {
			audit: { 'audit-siem': { activatable: false, blockingReasons: ['missing'] } }
		}
	};

	it('keeps only what the page shows', () => {
		const state = runtimeProfilesFrom(list, {
			defaults: { auditProfileId: 'audit-siem', residencyProfileId: 'eu' }
		});
		expect(state.audit).toEqual([
			{
				id: 'audit-siem',
				label: 'SIEM',
				builtin: false,
				store: null,
				archive: null,
				sinks: ['http'],
				eventDays: 30,
				piiDays: null,
				blocked: ['missing']
			}
		]);
		expect(JSON.stringify(state)).not.toContain('secret.example');
		// A profile without a label goes by its id.
		expect(state.residency[0]).toMatchObject({ label: 'eu', builtin: true, jurisdiction: 'eu' });
		expect(state.defaults).toEqual({ audit: 'audit-siem', residency: 'eu' });
	});

	it('reads an empty answer as nothing', () => {
		expect(runtimeProfilesFrom({}, {})).toEqual({
			audit: [],
			residency: [],
			defaults: { audit: '', residency: '' }
		});
	});
});

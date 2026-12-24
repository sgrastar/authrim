import { describe, expect, it } from 'vitest';
import { cacheModeFrom } from './cache-mode';

const info = {
	modes: {
		fixed: { ttl_config: { discovery: 300, tenant: 1800, policy: 300, jwks: 86400 } },
		maintenance: { ttl_config: { discovery: 30, tenant: 30 } }
	}
};

describe('cacheModeFrom', () => {
	it('reads the mode, whether it is saved, and the times that apply', () => {
		expect(cacheModeFrom({ mode: null, effective: 'fixed' }, info)).toEqual({
			effective: 'fixed',
			saved: false,
			ttl: {
				fixed: { discovery: 300, tenant: 1800, policy: 300 },
				maintenance: { discovery: 30, tenant: 30, policy: null }
			}
		});
		expect(cacheModeFrom({ mode: 'maintenance', effective: 'maintenance' }, info).saved).toBe(true);
	});

	it('refuses an answer without a known mode', () => {
		expect(() => cacheModeFrom({}, info)).toThrow();
	});
});

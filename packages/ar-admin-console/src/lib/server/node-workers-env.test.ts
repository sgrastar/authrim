import { afterEach, describe, expect, it } from 'vitest';
import { env } from './node-workers-env.js';

describe('node-workers-env', () => {
	afterEach(() => {
		delete process.env.AUTHRIM_TEST_NODE_ENV;
		delete process.env.AR_ROUTER;
	});

	it('reads process.env at access time', () => {
		process.env.AUTHRIM_TEST_NODE_ENV = 'first';
		expect(env.AUTHRIM_TEST_NODE_ENV).toBe('first');
		process.env.AUTHRIM_TEST_NODE_ENV = 'second';
		expect(env.AUTHRIM_TEST_NODE_ENV).toBe('second');
	});

	it('returns undefined for an unset variable', () => {
		expect(env.AUTHRIM_TEST_NODE_ENV).toBeUndefined();
		expect('AUTHRIM_TEST_NODE_ENV' in env).toBe(false);
	});

	it('never serves a string as the AR_ROUTER service binding', () => {
		for (const value of ['false', 'https://api.example.com']) {
			process.env.AR_ROUTER = value;
			expect(env.AR_ROUTER).toBeUndefined();
			expect('AR_ROUTER' in env).toBe(false);
		}
	});
});

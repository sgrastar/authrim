import { describe, expect, it } from 'vitest';
import { handoffFinalizePath } from './handoff-path';

describe('handoffFinalizePath', () => {
	it('is the short path unless the environment asks for the external one', () => {
		expect(handoffFinalizePath(undefined)).toBe('/handoff/finalize');
		expect(handoffFinalizePath('')).toBe('/handoff/finalize');
		expect(handoffFinalizePath('/auth/external')).toBe('/auth/external/handoff/finalize');
	});

	it('takes nothing else into the path', () => {
		for (const value of ['https://evil.example', '/auth/external/', '/admin', '//evil.example'])
			expect(handoffFinalizePath(value)).toBe('/handoff/finalize');
	});
});

import { describe, expect, it } from 'vitest';
import { appendValues, readValues } from './list-filter';

describe('multi-value filters', () => {
	it('sends one pair per value and nothing for none', () => {
		const params = new URLSearchParams();
		appendValues(params, 'action', ['a', 'b']);
		appendValues(params, 'result', []);
		appendValues(params, 'severity', undefined);
		expect(params.toString()).toBe('action=a&action=b');
	});

	it('reads repeated and comma-separated values together, without blanks or repeats', () => {
		const params = new URLSearchParams('action=a,b&action=b&action=&action= c ');
		expect(readValues(params, 'action')).toEqual(['a', 'b', 'c']);
		expect(readValues(params, 'result')).toEqual([]);
	});
});

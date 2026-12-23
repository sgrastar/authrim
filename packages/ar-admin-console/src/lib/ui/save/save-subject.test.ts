import { describe, expect, it } from 'vitest';
import { saveSubject } from './save-subject';

describe('saveSubject', () => {
	it('gives the feature and the name of the thing edited', () => {
		expect(saveSubject('Session profile', 'Default')).toEqual({
			feature: 'Session profile',
			name: 'Default'
		});
	});

	it('gives the feature alone where there is no name yet', () => {
		expect(saveSubject('Login UI')).toEqual({ feature: 'Login UI' });
		expect(saveSubject('Theme', '')).toEqual({ feature: 'Theme' });
		expect(saveSubject('Theme', '   ')).toEqual({ feature: 'Theme' });
		expect(saveSubject('Theme', null)).toEqual({ feature: 'Theme' });
	});

	it('trims the name', () => {
		expect(saveSubject('Theme', '  Dark  ')).toEqual({ feature: 'Theme', name: 'Dark' });
	});
});

import { describe, expect, it } from 'vitest';
import { resolveNavPath } from '#lib/shell/nav.js';
import { navItemLevel } from '#lib/shell/nav-access.js';

describe('mapping navigation', () => {
	it.each(['', 'platform/'])('recognizes list, creation and record routes in %s scope', (scope) => {
		for (const suffix of ['', '/new', '/saved-mapping']) {
			const location = resolveNavPath(`/admin/${scope}access/mapping-sets${suffix}`);
			expect(location?.area.id).toBe('access');
			expect(location?.item?.id).toBe('mapping-sets');
		}
		expect(resolveNavPath(`/admin/${scope}access/mapping-sets/saved/extra`)).toBeNull();
	});
	it('requires settings read permission to show the navigation entry', () => {
		const item = resolveNavPath('/admin/access/mapping-sets')!.item!;
		const access = { platform: false, roles: [], permissions: [] as string[] };
		expect(navItemLevel(item, access, 'tenant')).toBe('none');
		access.permissions = ['admin:settings:read'];
		expect(navItemLevel(item, access, 'tenant')).toBe('view');
	});
});

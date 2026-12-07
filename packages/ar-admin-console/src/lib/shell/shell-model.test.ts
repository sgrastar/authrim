import { describe, expect, it } from 'vitest';
import { persona } from '#lib/access/personas.js';
import type { MessageKey } from '#lib/i18n/messages/ja.js';
import { resolveNavPath } from './nav';
import { drawerSections, showsSubNav, subNavRows, topNavEntries, topNavMenus } from './shell-model';

const t = (key: MessageKey) => key;

describe('shell model', () => {
	it('marks exactly one left-nav item as current', () => {
		const rows = subNavRows(resolveNavPath('/admin/users/agents')!, t);
		const active = rows.filter((row) => row.type === 'item' && row.active);
		expect(active).toHaveLength(1);
		expect(active[0]).toMatchObject({ href: '/admin/users/agents' });
	});

	it('adds a group label per area only in merged categories', () => {
		const merged = subNavRows(resolveNavPath('/admin/monitoring/audit')!, t);
		expect(merged.filter((row) => row.type === 'group').map((row) => row.label)).toEqual([
			'nav.monitoring',
			'nav.integrations'
		]);
		const single = subNavRows(resolveNavPath('/admin/users/all')!, t);
		expect(single.some((row) => row.type === 'group')).toBe(false);
	});

	it('leaves out items the admin could not use, not greyed out', () => {
		const at = resolveNavPath('/admin/authentication/methods')!;
		const hrefs = (id: Parameters<typeof persona>[0]) =>
			subNavRows(at, t, persona(id).access).map((row) => (row.type === 'item' ? row.href : ''));
		const page = '/admin/authentication/session-profiles';
		expect(hrefs('tenant')).toContain(page);
		expect(hrefs('viewer')).toContain(page);
		expect(hrefs('support')).not.toContain(page);
		// Items that do not state what they need yet stay for everyone.
		expect(hrefs('support')).toContain('/admin/authentication/methods');
	});

	it('gives the header no menu for a category whose landing page owns the side column', () => {
		const location = resolveNavPath('/admin/monitoring/audit')!;
		const ids = topNavMenus(location, t).map((menu) => menu.id);
		expect(ids).not.toContain('applications');
		expect(ids).toContain('users');
		expect(drawerSections(location, t).map((s) => s.id)).toContain('applications');
	});

	it('has no left nav on the overview', () => {
		expect(subNavRows(resolveNavPath('/admin')!, t)).toEqual([]);
		expect(subNavRows(resolveNavPath('/admin/platform')!, t)).toEqual([]);
	});

	it('keeps authentication methods selected in profile detail and creation pages', () => {
		for (const path of [
			'/admin/authentication/methods/default',
			'/admin/authentication/methods/new'
		]) {
			const location = resolveNavPath(path);
			expect(location?.area.id, path).toBe('authentication');
			expect(location?.item?.id, path).toBe('methods');
			expect(showsSubNav(location!), path).toBe(true);
			expect(
				subNavRows(location!, t).find((row) => row.type === 'item' && row.active)
			).toMatchObject({
				href: '/admin/authentication/methods'
			});
		}
	});

	it('tags platform-scope items that are not plain defaults', () => {
		const rows = subNavRows(resolveNavPath('/admin/platform/users/all')!, t);
		const all = rows.find((row) => row.type === 'item' && row.key.endsWith(':all'));
		expect(all).toMatchObject({ tag: 'plat.lookup.tag', tagTone: 'lookup' });
		const tenantRows = subNavRows(resolveNavPath('/admin/users/all')!, t);
		expect(tenantRows.every((row) => row.type !== 'item' || row.tag === undefined)).toBe(true);
	});

	it('flags inherited categories only in platform scope', () => {
		expect(topNavEntries('tenant', t).some((entry) => entry.inherited)).toBe(false);
		const platform = topNavEntries('platform', t);
		expect(platform.filter((entry) => entry.inherited).map((entry) => entry.id)).toEqual([
			'applications',
			'users',
			'access',
			'configure',
			'operate'
		]);
	});

	it('groups the access control items under captions', () => {
		const location = resolveNavPath('/admin/access/roles')!;
		const rows = subNavRows(location, t).filter((row) => row.type !== 'scope');
		expect(
			rows.map((row) =>
				row.type === 'caption' ? `# ${row.label}` : row.type === 'item' ? row.key : ''
			)
		).toEqual([
			'# nav.access.group.protected',
			'item:access:apis',
			'# nav.access.group.grants',
			'item:access:roles',
			'item:access:role-rules',
			'item:access:relationships',
			'item:access:policies',
			'item:access:authorization',
			'# nav.access.group.attributes',
			'item:access:schema-setting',
			'item:access:profiles',
			'item:access:mapping-sets',
			'item:access:access-check'
		]);
		const last = rows.at(-1);
		expect(last?.type === 'item' && last.spaced).toBe(true);
	});

	it('captions every multi-item group and sets a lone last item apart', () => {
		for (const [path, lone] of [
			['/admin/authentication/methods', 'protection'],
			['/admin/customization/branding', 'emails']
		] as const) {
			const rows = subNavRows(resolveNavPath(path)!, t).filter((row) => row.type !== 'scope');
			const item = rows.find((row) => row.type === 'item' && row.key.endsWith(`:${lone}`));
			expect(item?.type === 'item' && item.spaced).toBe(true);
			expect(rows.at(-1)).toBe(item);
		}
		const users = subNavRows(resolveNavPath('/admin/users/all')!, t)
			.filter((row) => row.type === 'caption')
			.map((row) => row.label);
		expect(users).toEqual(['nav.group.people', 'nav.group.lifecycle', 'nav.group.handling']);
		const settings = subNavRows(resolveNavPath('/admin/settings/general')!, t)
			.filter((row) => row.type === 'caption')
			.map((row) => row.label);
		expect(settings).toEqual(['nav.group.basics', 'nav.group.admins']);
	});

	it('gives the drawer one section per header category', () => {
		const location = resolveNavPath('/admin/access/roles')!;
		const sections = drawerSections(location, t);
		expect(sections.map((section) => section.id)).toEqual(
			topNavEntries('tenant', t).map((entry) => entry.id)
		);
		expect(sections.find((section) => section.id === 'overview')?.rows).toEqual([]);
	});

	it('shows the page of one connection under the service flows', () => {
		for (const kind of ['rp', 'sp', 'op', 'idp', 'federation']) {
			const location = resolveNavPath(`/admin/applications/all/${kind}/some-id`)!;
			expect(location.area.id).toBe('applications');
			expect(location.item?.id).toBe('all');
		}
		expect(resolveNavPath('/admin/applications/all/unknown/some-id')).toBeNull();
		expect(resolveNavPath('/admin/applications/all/rp/some-id/')?.item?.id).toBe('all');
		expect(resolveNavPath('/admin/applications/all/rp/some-id/extra')).toBeNull();
		expect(resolveNavPath('/admin/platform/applications/all/rp/some-id')).toBeNull();
	});

	it('gives the service flow page the whole width but keeps it in the drawer', () => {
		const flows = resolveNavPath('/admin/applications/all')!;
		expect(showsSubNav(flows)).toBe(false);
		expect(showsSubNav(resolveNavPath('/admin/users/all')!)).toBe(true);
		expect(showsSubNav(resolveNavPath('/admin/users/all')!, true)).toBe(false);
		const section = drawerSections(flows, (key) => key).find((s) => s.id === 'applications');
		expect(section?.rows.some((row) => row.type === 'item')).toBe(true);
	});
});

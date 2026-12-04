import { cleanup, fireEvent, render, within } from '@testing-library/svelte';
import { afterEach, describe, expect, it } from 'vitest';
import ScopeSwitcher, { type ScopeOption } from './ScopeSwitcher.svelte';

afterEach(cleanup);

const platform: ScopeOption = {
	id: 'platform',
	kind: 'platform',
	name: 'Whole platform',
	mark: '◆'
};
const tenants: ScopeOption[] = [
	{ id: 'acme', kind: 'tenant', name: 'Acme Corporation', mark: 'A' },
	{ id: 'globex', kind: 'tenant', name: 'Globex Inc.', mark: 'G' }
];

async function openMenu(props: {
	options: readonly ScopeOption[];
	currentId: string;
	tenantListHref?: string;
}) {
	const view = render(ScopeSwitcher, { props: { ...props, onselect: () => {} } });
	const trigger = view.container.querySelector('button[aria-expanded]');
	if (!trigger) throw new Error('trigger missing');
	await fireEvent.click(trigger);
	const list = view.container.querySelector<HTMLUListElement>('.options');
	if (!list) throw new Error('options list missing');
	const rows = Array.from(list.children).map((row) =>
		row.classList.contains('sep') ? 'sep' : (row.textContent ?? '').trim()
	);
	return { view, list, rows };
}

describe('the scope switcher menu', () => {
	it('lists platform / rule / tenant list / rule / tenants for a platform administrator', async () => {
		const { list, rows } = await openMenu({
			options: [platform, ...tenants],
			currentId: 'acme',
			tenantListHref: '/admin/platform/tenants/list'
		});
		expect(rows[0]).toMatch(/Whole platform/);
		expect(rows[1]).toBe('sep');
		expect(rows[2]).toMatch(/Tenant list|テナント一覧/);
		expect(rows[3]).toBe('sep');
		expect(rows[4]).toMatch(/Acme Corporation/);
		expect(rows[5]).toMatch(/Globex Inc\./);
		expect(rows).toHaveLength(6);

		const link = within(list).getByRole('link', { name: /Tenant list|テナント一覧/ });
		expect(link).toHaveAttribute('href', '/admin/platform/tenants/list');
		expect(link.classList.contains('list-link')).toBe(true);
	});

	it('shows no tenant list link without the platform entry, even if an address is given', async () => {
		const { list, rows } = await openMenu({
			options: tenants,
			currentId: 'acme',
			tenantListHref: '/admin/platform/tenants/list'
		});
		expect(within(list).queryByRole('link')).toBeNull();
		expect(rows).toEqual(['A Acme Corporation', 'G Globex Inc.']);
	});

	it('shows no tenant list link when no address is given', async () => {
		const { list, rows } = await openMenu({ options: [platform, ...tenants], currentId: 'acme' });
		expect(within(list).queryByRole('link')).toBeNull();
		expect(rows[1]).toBe('sep');
		expect(rows[2]).toMatch(/Acme Corporation/);
	});
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/svelte';
import { ApiError } from '#lib/api/api-error.js';
import { t } from '#lib/i18n/i18n.svelte.js';
import { connectionMappingFixture } from '#lib/pages/service-flows/connection-mapping.fixture.js';
import MappingSetList from './MappingSetList.svelte';
import MappingSetPage from './MappingSetPage.svelte';
import { toast } from '#lib/ui/toast/toast.svelte.js';

const savedToast = () =>
	waitFor(() =>
		expect(
			toast.items.filter((item) => item.tone === 'success').map((item) => item.message)
		).toContain(t('ms.saved'))
	);

beforeEach(() => {
	// Each case starts with an empty toaster, so a toast left by the last one proves nothing.
	toast.dismissAll();
	// jsdom has no <dialog> methods; the confirmation opens through them.
	HTMLDialogElement.prototype.showModal = function () {
		this.setAttribute('open', '');
	};
	HTMLDialogElement.prototype.close = function () {
		this.removeAttribute('open');
	};
	vi.stubGlobal(
		'ResizeObserver',
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		}
	);
	vi.stubGlobal(
		'matchMedia',
		vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
	);
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});
const hrefOf = (id: string) => `/admin/access/mapping-sets/${id}`;

describe('mapping pages', () => {
	it('discards changes through the save bar without writing', async () => {
		const fixture = connectionMappingFixture();
		const view = render(MappingSetPage, {
			client: fixture.resources.client,
			tenantId: 'demo',
			id: 'set-portal',
			canWrite: true,
			listHref: hrefOf(''),
			oncreated: vi.fn()
		});
		const name = await view.findByRole('textbox', { name: new RegExp(`^${t('ms.col.name')}`) });
		await fireEvent.input(name, { target: { value: 'Unsaved title' } });
		expect(view.getByRole('region', { name: t('common.unsaved') })).toBeVisible();
		await fireEvent.click(view.getByRole('button', { name: t('common.discard') }));
		await waitFor(() =>
			expect(view.getByRole('textbox', { name: new RegExp(`^${t('ms.col.name')}`) })).toHaveValue(
				'Portal mapping'
			)
		);
		expect(view.queryByRole('region', { name: t('common.unsaved') })).toBeNull();
		expect(fixture.events).toEqual([]);
	});
	it('explains a classification refusal and retains editable values for another save', async () => {
		const fixture = connectionMappingFixture('shared', 'saml');
		const originalPreview = fixture.resources.client.previewSave;
		vi.spyOn(fixture.resources.client, 'previewSave').mockImplementationOnce(async (...args) => ({
			...(await originalPreview(...args)),
			preview: true,
			valid: false,
			stage_failed: 'validate',
			error: 'invalid_request',
			error_description:
				'sensitive mapping cannot lower classification from pii to internal: NameID'
		}));
		const view = render(MappingSetPage, {
			client: fixture.resources.client,
			tenantId: 'demo',
			id: 'set-portal',
			canWrite: true,
			listHref: hrefOf(''),
			oncreated: vi.fn()
		});
		const name = await view.findByRole('textbox', { name: new RegExp(`^${t('ms.col.name')}`) });
		await fireEvent.input(name, { target: { value: 'Retained draft' } });
		await fireEvent.click(view.getByRole('button', { name: t('common.save') }));
		await view.findByText(
			t('ms.saveRefused', {
				reason: t('ms.classificationMismatch', { from: 'pii', to: 'internal', field: 'NameID' })
			})
		);
		expect(name).toHaveValue('Retained draft');
		expect(name).not.toHaveAttribute('readonly');
		expect(fixture.events).toEqual([]);
		await fireEvent.click(view.getByRole('button', { name: t('common.save') }));
		await savedToast();
		expect(fixture.events).toEqual(['save']);
	});
	it('deletes a mapping from its page after the confirmation, unless something uses it', async () => {
		const fixture = connectionMappingFixture('unbound');
		const ondeleted = vi.fn();
		const usage = vi.fn(fixture.resources.client.usage);
		const view = render(MappingSetPage, {
			client: { ...fixture.resources.client, usage },
			tenantId: 'demo',
			id: 'set-portal',
			canWrite: true,
			listHref: '/admin/access/mapping-sets',
			oncreated: vi.fn(),
			ondeleted
		});
		await fireEvent.click(await view.findByRole('button', { name: t('ms.delete') }));
		const dialog = await view.findByRole('dialog');
		expect(dialog).toHaveTextContent(t('ms.deleteBody', { name: 'Portal mapping' }));
		await fireEvent.click(within(dialog).getByRole('button', { name: t('ms.delete') }));
		await waitFor(() => expect(ondeleted).toHaveBeenCalledTimes(1));
		expect(fixture.events).toEqual(['delete']);
		expect(usage).toHaveBeenCalledWith('demo', 'set-portal');
		await waitFor(() => expect(toast.items.map((item) => item.message)).toContain(t('ms.deleted')));
	});
	it('retries a delete whose answer was lost as the same operation', async () => {
		const fixture = connectionMappingFixture('unbound');
		const ondeleted = vi.fn();
		const keys: string[] = [];
		let lost = true;
		const deleteSet: typeof fixture.resources.client.deleteSet = async (tenant, setId, options) => {
			keys.push(options.idempotencyKey);
			if (lost) {
				lost = false;
				return { kind: 'outcome_unknown', idempotencyKey: options.idempotencyKey, body: {} };
			}
			return fixture.resources.client.deleteSet(tenant, setId, options);
		};
		const view = render(MappingSetPage, {
			client: { ...fixture.resources.client, deleteSet },
			tenantId: 'demo',
			id: 'set-portal',
			canWrite: true,
			listHref: '/admin/access/mapping-sets',
			oncreated: vi.fn(),
			ondeleted
		});
		await fireEvent.click(await view.findByRole('button', { name: t('ms.delete') }));
		const dialog = await view.findByRole('dialog');
		await fireEvent.click(within(dialog).getByRole('button', { name: t('ms.delete') }));
		await waitFor(() => expect(dialog).toHaveTextContent(t('ms.deleteUnknown')));
		expect(ondeleted).not.toHaveBeenCalled();
		await fireEvent.click(within(dialog).getByRole('button', { name: t('ms.delete') }));
		await waitFor(() => expect(ondeleted).toHaveBeenCalledTimes(1));
		expect(keys).toHaveLength(2);
		expect(keys[0]).toBe(keys[1]);
	});
	it('says why a delete that would stop the sign-in was refused, and asks again under a new key', async () => {
		const fixture = connectionMappingFixture('unbound');
		const ondeleted = vi.fn();
		const keys: string[] = [];
		const view = render(MappingSetPage, {
			client: {
				...fixture.resources.client,
				deleteSet: async (tenant, setId, options) => {
					keys.push(options.idempotencyKey);
					if (keys.length > 1) return fixture.resources.client.deleteSet(tenant, setId, options);
					throw new ApiError(400, 'invalid_request', 'aws_admin_change_would_stop_sign_in', {
						error: 'invalid_request',
						error_description: 'aws_admin_change_would_stop_sign_in',
						reason: 'aws_tenant_identity_mapping_dependency_unavailable'
					});
				}
			},
			tenantId: 'demo',
			id: 'set-portal',
			canWrite: true,
			listHref: '/admin/access/mapping-sets',
			oncreated: vi.fn(),
			ondeleted
		});
		await fireEvent.click(await view.findByRole('button', { name: t('ms.delete') }));
		const dialog = await view.findByRole('dialog');
		await fireEvent.click(within(dialog).getByRole('button', { name: t('ms.delete') }));
		await waitFor(() => expect(dialog).toHaveTextContent(t('signInStop.mapping')));
		expect(ondeleted).not.toHaveBeenCalled();
		await fireEvent.click(within(dialog).getByRole('button', { name: t('ms.delete') }));
		await waitFor(() => expect(ondeleted).toHaveBeenCalledTimes(1));
		expect(new Set(keys).size).toBe(2);
	});
	it('reads the set again when the API cannot say what the delete did, and treats a missing set as deleted', async () => {
		const fixture = connectionMappingFixture('unbound');
		const ondeleted = vi.fn();
		const view = render(MappingSetPage, {
			client: {
				...fixture.resources.client,
				deleteSet: async (_tenant, setId) => {
					// Deleted, but the API lost its own record of the answer.
					await fixture.resources.client.deleteSet('demo', setId, {
						idempotencyKey: 'k',
						version: 'v'
					});
					return {
						kind: 'outcome_unknown',
						idempotencyKey: 'k',
						body: { error: 'result_unknown' }
					};
				},
				setContent: async (tenant, setId) => {
					try {
						return await fixture.resources.client.setContent(tenant, setId);
					} catch {
						throw new ApiError(404, 'not_found', 'gone');
					}
				}
			},
			tenantId: 'demo',
			id: 'set-portal',
			canWrite: true,
			listHref: '/admin/access/mapping-sets',
			oncreated: vi.fn(),
			ondeleted
		});
		await fireEvent.click(await view.findByRole('button', { name: t('ms.delete') }));
		const dialog = await view.findByRole('dialog');
		await fireEvent.click(within(dialog).getByRole('button', { name: t('ms.delete') }));
		await waitFor(() => expect(ondeleted).toHaveBeenCalledTimes(1));
	});
	it('keeps a delete whose answer was lost across a cancel, and resumes it with the same key', async () => {
		const fixture = connectionMappingFixture('unbound');
		const ondeleted = vi.fn();
		const keys: string[] = [];
		let lost = true;
		const deleteSet: typeof fixture.resources.client.deleteSet = async (tenant, setId, options) => {
			keys.push(options.idempotencyKey);
			if (lost) {
				lost = false;
				return { kind: 'outcome_unknown', idempotencyKey: options.idempotencyKey, body: {} };
			}
			return fixture.resources.client.deleteSet(tenant, setId, options);
		};
		const usage = vi.fn(fixture.resources.client.usage);
		const view = render(MappingSetPage, {
			client: { ...fixture.resources.client, deleteSet, usage },
			tenantId: 'demo',
			id: 'set-portal',
			canWrite: true,
			listHref: '/admin/access/mapping-sets',
			oncreated: vi.fn(),
			ondeleted
		});
		await fireEvent.click(await view.findByRole('button', { name: t('ms.delete') }));
		let dialog = await view.findByRole('dialog');
		await fireEvent.click(within(dialog).getByRole('button', { name: t('ms.delete') }));
		await waitFor(() => expect(dialog).toHaveTextContent(t('ms.deleteUnknown')));
		await fireEvent.click(within(dialog).getByRole('button', { name: t('common.cancel') }));
		expect(usage).toHaveBeenCalledTimes(1);
		// Opened again: no new usage check, the same question, the same key.
		await fireEvent.click(view.getByRole('button', { name: t('ms.delete') }));
		dialog = await view.findByRole('dialog');
		expect(dialog).toHaveTextContent(t('ms.deleteUnknown'));
		expect(usage).toHaveBeenCalledTimes(1);
		await fireEvent.click(within(dialog).getByRole('button', { name: t('ms.delete') }));
		await waitFor(() => expect(ondeleted).toHaveBeenCalledTimes(1));
		expect(keys).toEqual([keys[0], keys[0]]);
	});
	it('refuses to delete a set that changed elsewhere since the page read it', async () => {
		const fixture = connectionMappingFixture('unbound');
		const ondeleted = vi.fn();
		let changed = false;
		const view = render(MappingSetPage, {
			client: {
				...fixture.resources.client,
				setContent: async (tenant, setId) => {
					const detail = await fixture.resources.client.setContent(tenant, setId);
					// Once the page has read it, another admin's save moves the version on.
					return changed ? { ...detail, content_version: 'changed-elsewhere' } : detail;
				}
			},
			tenantId: 'demo',
			id: 'set-portal',
			canWrite: true,
			listHref: '/admin/access/mapping-sets',
			oncreated: vi.fn(),
			ondeleted
		});
		const remove = await view.findByRole('button', { name: t('ms.delete') });
		changed = true;
		await fireEvent.click(remove);
		await waitFor(() =>
			expect(toast.items.map((item) => item.message)).toContain(t('ms.deleteConflict'))
		);
		expect(view.queryByRole('dialog')).toBeNull();
		expect(fixture.events).toEqual([]);
		expect(ondeleted).not.toHaveBeenCalled();
	});
	it('after a lost answer, does not offer a set changed elsewhere for deletion again', async () => {
		const fixture = connectionMappingFixture('unbound');
		const ondeleted = vi.fn();
		let changed = false;
		const view = render(MappingSetPage, {
			client: {
				...fixture.resources.client,
				deleteSet: async () => {
					changed = true;
					return {
						kind: 'outcome_unknown',
						idempotencyKey: 'k',
						body: { error: 'result_unknown' }
					};
				},
				setContent: async (tenant, setId) => {
					const detail = await fixture.resources.client.setContent(tenant, setId);
					return changed ? { ...detail, content_version: 'changed-elsewhere' } : detail;
				}
			},
			tenantId: 'demo',
			id: 'set-portal',
			canWrite: true,
			listHref: '/admin/access/mapping-sets',
			oncreated: vi.fn(),
			ondeleted
		});
		await fireEvent.click(await view.findByRole('button', { name: t('ms.delete') }));
		const dialog = await view.findByRole('dialog');
		await fireEvent.click(within(dialog).getByRole('button', { name: t('ms.delete') }));
		await waitFor(() =>
			expect(toast.items.map((item) => item.message)).toContain(t('ms.deleteConflict'))
		);
		await waitFor(() => expect(view.queryByRole('dialog')).toBeNull());
		expect(ondeleted).not.toHaveBeenCalled();
	});
	it('names the reason when the API refuses the delete for references', async () => {
		const fixture = connectionMappingFixture('unbound');
		const view = render(MappingSetPage, {
			client: {
				...fixture.resources.client,
				deleteSet: async () => ({
					kind: 'conflict',
					status: 409,
					body: { reason: 'referenced', references: { count: 3 } }
				})
			},
			tenantId: 'demo',
			id: 'set-portal',
			canWrite: true,
			listHref: '/admin/access/mapping-sets',
			oncreated: vi.fn(),
			ondeleted: vi.fn()
		});
		await fireEvent.click(await view.findByRole('button', { name: t('ms.delete') }));
		const dialog = await view.findByRole('dialog');
		await fireEvent.click(within(dialog).getByRole('button', { name: t('ms.delete') }));
		await waitFor(() => expect(dialog).toHaveTextContent(t('ms.deleteInUse', { count: 3 })));
	});
	it('refuses to delete a mapping that something still uses, before asking', async () => {
		const fixture = connectionMappingFixture('unbound');
		const ondeleted = vi.fn();
		const view = render(MappingSetPage, {
			client: {
				...fixture.resources.client,
				usage: async (_tenant: string, setId: string) => ({
					...(await fixture.resources.client.usage('demo', setId)),
					usage: {
						count: 2,
						countIsLowerBound: false,
						items: [],
						itemsTruncated: false,
						scanComplete: true,
						unscanned: { count: 0, items: [] }
					},
					blocksChange: true
				})
			},
			tenantId: 'demo',
			id: 'set-portal',
			canWrite: true,
			listHref: '/admin/access/mapping-sets',
			oncreated: vi.fn(),
			ondeleted
		});
		await fireEvent.click(await view.findByRole('button', { name: t('ms.delete') }));
		await waitFor(() =>
			expect(toast.items.map((item) => item.message)).toContain(t('ms.deleteInUse', { count: 2 }))
		);
		expect(view.queryByRole('dialog')).toBeNull();
		expect(fixture.events).toEqual([]);
		expect(ondeleted).not.toHaveBeenCalled();
	});
	it('shows saved mappings, a create link and opens the selected detail', async () => {
		const fixture = connectionMappingFixture();
		const onopen = vi.fn();
		const view = render(MappingSetList, {
			client: fixture.resources.client,
			tenantId: 'demo',
			canWrite: true,
			hrefOf,
			onopen
		});
		expect(view.getByRole('link', { name: t('ms.create') })).toHaveAttribute('href', hrefOf('new'));
		await fireEvent.click(
			await view.findByRole('button', { name: t('ms.open', { name: 'Portal mapping' }) })
		);
		expect(onopen).toHaveBeenCalledWith('set-portal');
	});
	it('hides creation from readers', async () => {
		const fixture = connectionMappingFixture();
		const view = render(MappingSetList, {
			client: fixture.resources.client,
			tenantId: 'demo',
			canWrite: false,
			hrefOf,
			onopen: vi.fn()
		});
		await view.findByText('Portal mapping');
		expect(view.queryByRole('link', { name: t('ms.create') })).toBeNull();
	});
	it('saves an existing mapping and reloads its stored name', async () => {
		const fixture = connectionMappingFixture();
		const props = {
			client: fixture.resources.client,
			tenantId: 'demo',
			id: 'set-portal',
			canWrite: true,
			listHref: '/admin/access/mapping-sets',
			oncreated: vi.fn()
		};
		let view = render(MappingSetPage, props);
		await fireEvent.input(
			await view.findByRole('textbox', { name: new RegExp(`^${t('ms.col.name')}`) }),
			{
				target: { value: 'Updated from mapping page' }
			}
		);
		await fireEvent.click(view.getByRole('button', { name: t('common.save') }));
		await savedToast();
		expect(fixture.events).toEqual(['save']);
		view.unmount();
		view = render(MappingSetPage, props);
		await waitFor(() =>
			expect(view.getByRole('textbox', { name: new RegExp(`^${t('ms.col.name')}`) })).toHaveValue(
				'Updated from mapping page'
			)
		);
	});
	it('does not expose edit controls for an inherited platform mapping', async () => {
		const fixture = connectionMappingFixture();
		const read = fixture.resources.client.setContent;
		fixture.resources.client.setContent = async (...args) => ({
			...(await read(...args)),
			owner: 'platform'
		});
		const view = render(MappingSetPage, {
			client: fixture.resources.client,
			tenantId: 'demo',
			id: 'set-portal',
			canWrite: true,
			listHref: '/admin/access/mapping-sets',
			oncreated: vi.fn()
		});
		await view.findByText(t('ms.readonly'));
		expect(view.queryByRole('button', { name: t('common.save') })).toBeNull();
		expect(view.getByRole('textbox', { name: new RegExp(`^${t('ms.col.name')}`) })).toHaveAttribute(
			'readonly'
		);
	});
});

<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, fn, userEvent, waitFor, within } from 'storybook/test';
	import { authzAccess } from '#lib/access/access.js';
	import { persona } from '#lib/access/personas.js';
	import {
		createFakeCheckResources,
		type FakeCheckResourcesOptions
	} from '#lib/api/fake/check-resources-fake.js';
	import { createFakeAdminUsers } from '#lib/api/fake/admin-users-fake.js';
	import { createFakeAuthz } from '#lib/api/fake/end-user-authz-fake.js';
	import { createFakeRebac } from '#lib/api/fake/end-user-rebac-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { waitForSettledToasts } from '#lib/ui/stories/toast-settled.js';
	import Toaster from '#lib/ui/toast/Toaster.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import type { ResourcesTab } from './resource-model';
	import ResourceTypeListPage from './ResourceTypeListPage.svelte';
	import ResourceTypePage from './ResourceTypePage.svelte';

	const { Story } = defineMeta({
		title: 'Pages/Access/Protected resources',
		component: ResourceTypeListPage,
		tags: ['autodocs'],
		parameters: {
			layout: 'fullscreen',
			docs: {
				description: {
					component:
						'Access → Protected resources (`/admin/access/apis`): what applications ask the Check API about. **Resource types** (`/api/admin/check-resource-types`) map each action to the ReBAC relation that allows it; **registered resources** (`/api/admin/check-resources`) are read only, sent by the applications’ servers; **per-resource permissions** (`/api/admin/resource-permissions`) give a user, group or role actions on one resource, and are added or deleted, never edited. Reading needs `admin:roles:read`; types are changed by a tenant administrator with `admin:roles:write` / `admin:roles:delete`, permissions with `admin:roles:write`.'
				}
			}
		}
	});

	const tenant = authzAccess(persona('tenant').access);
	const readOnly = { ...tenant, rolesWrite: false, rebacWrite: false, rebacDelete: false };
	const onopen = fn();
	const ondeleted = fn();
	const screen = (element: HTMLElement) => within(element.ownerDocument.body);
	const startsWith = (label: string) =>
		new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);
	const theirs = {
		resource_type: 'photo',
		relations: { read: 'viewer' },
		created_at: 1,
		updated_at: 1
	};

	/** Open the dialog and submit a new type's name. */
	async function addType(
		canvas: ReturnType<typeof within>,
		canvasElement: HTMLElement,
		user: ReturnType<typeof userEvent.setup> | typeof userEvent,
		typed: string
	) {
		await user.click(canvas.getByRole('button', { name: t('res.type.create') }));
		const dialog = within(await screen(canvasElement).findByRole('dialog'));
		const type = dialog.queryByRole('combobox');
		if (type) await user.selectOptions(type, '__other__');
		const name = await dialog.findByRole('textbox', { name: startsWith(t('res.col.type')) });
		await user.type(name, typed);
		await user.click(dialog.getByRole('button', { name: t('res.type.new.submit') }));
		return dialog;
	}
</script>

{#snippet list(
	options: FakeCheckResourcesOptions,
	access: typeof tenant,
	tab: ResourcesTab,
	size?: number
)}
	{@const authz = createFakeAuthz()}
	<ResourceTypeListPage
		client={createFakeCheckResources(options)}
		users={createFakeAdminUsers()}
		groups={authz.groups}
		roles={authz.roles}
		rebac={createFakeRebac()}
		{access}
		{tab}
		pageSize={size}
		accessCheckHref="#check"
		{onopen}
	/>
	<Toaster />
{/snippet}

{#snippet detail(resourceType: string, options: FakeCheckResourcesOptions, access: typeof tenant)}
	{@const authz = createFakeAuthz()}
	<ResourceTypePage
		client={createFakeCheckResources(options)}
		users={createFakeAdminUsers()}
		groups={authz.groups}
		roles={authz.roles}
		rebac={createFakeRebac()}
		{resourceType}
		{access}
		listHref="#list"
		{ondeleted}
	/>
	<Toaster />
{/snippet}

<Story
	name="Types"
	beforeEach={() => {
		onopen.mockClear();
		toast.dismissAll();
	}}
	play={async ({ canvas, canvasElement, userEvent }) => {
		await userEvent.click(
			await canvas.findByRole('button', { name: t('res.type.open', { name: 'document' }) })
		);
		await expect(onopen).toHaveBeenCalledWith('document');

		// A type that exists is not replaced by creating it again.
		const dialog = await addType(canvas, canvasElement, userEvent, 'invoice');
		await dialog.findByText(t('res.type.exists', { name: 'invoice' }));
		const name = dialog.getByRole('textbox', { name: startsWith(t('res.col.type')) });
		await userEvent.clear(name);
		await userEvent.type(name, 'photo');
		await userEvent.click(dialog.getByRole('button', { name: t('res.type.new.submit') }));
		await waitFor(() => expect(onopen).toHaveBeenCalledWith('photo'));
		await waitForSettledToasts();
	}}
>
	{#snippet template()}{@render list({}, tenant, 'types')}{/snippet}
</Story>

<Story
	name="Type made by someone else while adding it"
	beforeEach={() => {
		onopen.mockClear();
		toast.dismissAll();
	}}
	play={async ({ canvas, canvasElement, userEvent }) => {
		await canvas.findByRole('button', { name: t('res.type.open', { name: 'document' }) });
		const dialog = await addType(canvas, canvasElement, userEvent, 'photo');
		await dialog.findByText(t('res.type.exists', { name: 'photo' }));
		await expect(onopen).not.toHaveBeenCalled();
	}}
>
	{#snippet template()}{@render list({ savedBeforeWrite: theirs }, tenant, 'types')}{/snippet}
</Story>

<!-- The one race left: made between the last check and the write. The admin is told. -->
<Story
	name="Type replaced while adding it"
	beforeEach={() => toast.dismissAll()}
	play={async ({ canvas, canvasElement, userEvent }) => {
		await canvas.findByRole('button', { name: t('res.type.open', { name: 'document' }) });
		await addType(canvas, canvasElement, userEvent, 'photo');
		await screen(canvasElement).findByText(t('res.type.toast.replaced', { name: 'photo' }));
	}}
>
	{#snippet template()}{@render list({ savedDuringWrite: theirs }, tenant, 'types')}{/snippet}
</Story>

<Story
	name="Types, loading more"
	play={async ({ canvas, userEvent }) => {
		const open = (name: string) => ({ name: t('res.type.open', { name }) });
		await canvas.findByRole('button', open('document'));
		await expect(canvas.queryByRole('button', open('folder'))).toBeNull();
		await userEvent.click(canvas.getByRole('button', { name: t('res.more') }));
		await expect(await canvas.findByRole('button', open('folder'))).toBeInTheDocument();
	}}
>
	{#snippet template()}{@render list({}, tenant, 'types', 1)}{/snippet}
</Story>

<Story name="Types empty">
	{#snippet template()}{@render list({ types: [] }, tenant, 'types')}{/snippet}
</Story>

<Story name="Loading">
	{#snippet template()}{@render list({ delay: 60_000 }, tenant, 'types')}{/snippet}
</Story>

<Story name="Failed">
	{#snippet template()}{@render list({ failOn: { listTypes: 500 } }, tenant, 'types')}{/snippet}
</Story>

<Story name="No access">
	{#snippet template()}{@render list({ failOn: { listTypes: 403 } }, tenant, 'types')}{/snippet}
</Story>

<Story
	name="Registered resources"
	play={async ({ canvas, canvasElement, userEvent }) => {
		await userEvent.click(
			await canvas.findByRole('button', { name: t('res.reg.open', { name: 'document:doc_1' }) })
		);
		const dialog = within(await screen(canvasElement).findByRole('dialog'));
		await dialog.findByText('usr_chen');
		await expect(dialog.getByText(/"classification": "internal"/)).toBeVisible();
		await userEvent.click(dialog.getByRole('button', { name: t('common.close') }));
		await waitFor(() => expect(screen(canvasElement).queryByRole('dialog')).toBeNull());

		// The API matches exactly, and an ID no resource can have matches nothing.
		const search = canvas.getByRole('searchbox', { name: t('res.filter.id') });
		await userEvent.type(search, 'doc_2');
		await waitFor(() => expect(canvas.queryByText('doc_1')).toBeNull());
		await expect(await canvas.findByText('doc_2')).toBeVisible();
		await userEvent.type(search, ':x');
		await canvas.findByText(t('res.reg.noMatch'));
	}}
>
	{#snippet template()}{@render list({}, tenant, 'resources')}{/snippet}
</Story>

<Story name="Registered resources empty">
	{#snippet template()}{@render list({ resources: [] }, tenant, 'resources')}{/snippet}
</Story>

<Story name="Registered resources failed">
	{#snippet template()}
		{@render list({ failOn: { listResources: 500 } }, tenant, 'resources')}
	{/snippet}
</Story>

<Story
	name="Permissions"
	beforeEach={() => toast.dismissAll()}
	play={async ({ canvas, canvasElement, userEvent }) => {
		await canvas.findByText('document:doc_2');
		await expect(canvas.getByText(t('rb.tuple.expired'))).toBeVisible();
		await expect(canvas.getByText(t('res.perm.state.conditional'))).toBeVisible();
		// Provisioning keeps the entitlement: it has no menu.
		await expect(canvas.getByText(t('res.perm.state.entitlement'))).toBeVisible();
		await expect(
			canvas.queryByRole('button', {
				name: t('res.perm.menu', { name: 'acc_9', resource: 'entitlement:vpn' })
			})
		).toBeNull();

		await userEvent.click(
			canvas.getByRole('button', {
				name: t('res.perm.menu', { name: 'usr_chen', resource: 'document:doc_1' })
			})
		);
		await userEvent.click(
			await screen(canvasElement).findByRole('menuitem', { name: t('res.perm.remove') })
		);
		const dialog = within(await screen(canvasElement).findByRole('dialog'));
		await userEvent.click(dialog.getByRole('button', { name: t('res.perm.remove') }));
		await waitFor(() => expect(canvas.queryByText('usr_chen')).toBeNull());
		await waitForSettledToasts();
	}}
>
	{#snippet template()}{@render list({}, tenant, 'permissions')}{/snippet}
</Story>

<Story name="Permissions empty">
	{#snippet template()}{@render list({ permissions: [] }, tenant, 'permissions')}{/snippet}
</Story>

<Story name="Permissions failed">
	{#snippet template()}
		{@render list({ failOn: { listPermissions: 500 } }, tenant, 'permissions')}
	{/snippet}
</Story>

<Story
	name="Permissions read only"
	play={async ({ canvas }) => {
		await canvas.findByText('document:doc_2');
		await expect(canvas.queryByRole('button', { name: t('res.perm.add') })).toBeNull();
	}}
>
	{#snippet template()}{@render list({}, readOnly, 'permissions')}{/snippet}
</Story>

<Story
	name="Type"
	beforeEach={() => toast.dismissAll()}
	play={async ({ canvas, userEvent }) => {
		await canvas.findByRole('heading', { name: 'document' });
		await userEvent.click(canvas.getByRole('button', { name: t('res.type.addAction') }));
		const cells = () =>
			within(canvas.getByRole('region', { name: t('res.type.actions') })).getAllByRole('textbox');
		await waitFor(() => expect(cells()).toHaveLength(8));
		await userEvent.type(cells()[6], 'share');
		await userEvent.type(cells()[7], 'owner');
		await userEvent.click(canvas.getByRole('button', { name: t('common.save') }));
		await canvas.findByText(t('res.type.toast.saved'));
		await expect(cells()).toHaveLength(8);
		await waitForSettledToasts();
	}}
>
	{#snippet template()}{@render detail('document', {}, tenant)}{/snippet}
</Story>

<Story
	name="Type changed by someone else"
	play={async ({ canvas, userEvent }) => {
		await canvas.findByRole('heading', { name: 'document' });
		const region = canvas.getByRole('region', { name: t('res.type.actions') });
		const relation = within(region).getAllByRole('textbox')[1];
		await userEvent.clear(relation);
		await userEvent.type(relation, 'editor');
		await userEvent.click(canvas.getByRole('button', { name: t('common.save') }));
		// Nothing is overwritten: the page says so and offers to read the type again.
		await canvas.findByText(t('res.error.typeChanged'));
		await expect(relation).toHaveValue('editor');
		await userEvent.click(canvas.getByRole('button', { name: t('res.type.reload') }));
		await waitFor(() => expect(canvas.queryByText(t('res.error.typeChanged'))).toBeNull());
	}}
>
	{#snippet template()}{@render detail('document', { changedMeanwhile: true }, tenant)}{/snippet}
</Story>

<!-- The last check is made at the write, so a change made while confirming it stops the save. -->
<Story
	name="Type changed while saving"
	beforeEach={() => toast.dismissAll()}
	play={async ({ canvas, userEvent }) => {
		await canvas.findByRole('heading', { name: 'document' });
		const region = canvas.getByRole('region', { name: t('res.type.actions') });
		const relation = within(region).getAllByRole('textbox')[1];
		await userEvent.clear(relation);
		await userEvent.type(relation, 'editor');
		await userEvent.click(canvas.getByRole('button', { name: t('common.save') }));
		await canvas.findByText(t('res.error.typeChanged'));
		await expect(canvas.queryByText(t('res.type.toast.saved'))).toBeNull();
	}}
>
	{#snippet template()}
		{@render detail(
			'document',
			{ savedBeforeWrite: { ...theirs, resource_type: 'document' } },
			tenant
		)}
	{/snippet}
</Story>

<Story
	name="Adding a permission"
	beforeEach={() => toast.dismissAll()}
	play={async ({ canvas, canvasElement }) => {
		await userEvent.click(await canvas.findByRole('button', { name: t('res.perm.add') }));
		const dialog = within(await screen(canvasElement).findByRole('dialog'));
		const submit = dialog.getByRole('button', { name: t('res.perm.new.submit') });
		const id = dialog.getByRole('textbox', { name: startsWith(t('res.col.id')) });
		await userEvent.type(id, 'doc_2');
		await userEvent.click(submit);
		await dialog.findByText(t('rb.tuple.userRequired'));
		await expect(dialog.getByText(t('res.perm.actionsRequired'))).toBeVisible();

		await userEvent.click(dialog.getByRole('radio', { name: t('res.holder.role') }));
		const picker = dialog.getByRole('combobox', { name: startsWith(t('res.holder.role')) });
		await userEvent.click(picker);
		await userEvent.type(picker, 'edit');
		await userEvent.click(await screen(canvasElement).findByRole('option', { name: /editor/ }));
		await userEvent.type(
			dialog.getByRole('textbox', {
				name: t('list.item', { label: t('res.type.col.actions'), n: 1 })
			}),
			'read'
		);
		// The role already has one on doc_2, though it ended: the API refuses a second.
		await userEvent.click(submit);
		await dialog.findByText(t('res.error.permissionExists'));
		await userEvent.clear(id);
		await userEvent.type(id, 'doc_9');
		await userEvent.click(submit);
		await expect(await canvas.findByText('doc_9')).toBeVisible();
		await waitForSettledToasts();
	}}
>
	{#snippet template()}{@render detail('document', {}, tenant)}{/snippet}
</Story>

<Story
	name="Type read only"
	play={async ({ canvas }) => {
		await canvas.findByText(t('res.type.readOnly'));
		await expect(canvas.getByRole('button', { name: t('res.type.addAction') })).toBeDisabled();
		await expect(canvas.queryByRole('button', { name: t('res.type.delete.action') })).toBeNull();
	}}
>
	{#snippet template()}{@render detail('document', {}, readOnly)}{/snippet}
</Story>

<Story name="Type not found">
	{#snippet template()}{@render detail('photo', {}, tenant)}{/snippet}
</Story>

<Story
	name="Deleting a type"
	beforeEach={() => {
		ondeleted.mockClear();
		toast.dismissAll();
	}}
	play={async ({ canvas, canvasElement, userEvent }) => {
		await userEvent.click(await canvas.findByRole('button', { name: t('res.type.delete.action') }));
		const dialog = within(await screen(canvasElement).findByRole('dialog'));
		await expect(dialog.getByText(t('res.type.delete.confirmBody'))).toBeVisible();
		await userEvent.click(dialog.getByRole('button', { name: t('res.type.delete.action') }));
		await waitFor(() => expect(ondeleted).toHaveBeenCalled());
		await waitForSettledToasts();
	}}
>
	{#snippet template()}{@render detail('folder', {}, tenant)}{/snippet}
</Story>

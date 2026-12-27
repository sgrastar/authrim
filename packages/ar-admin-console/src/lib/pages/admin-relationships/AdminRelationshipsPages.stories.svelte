<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, userEvent, waitFor, within } from 'storybook/test';
	import { fakeAdminRelationships } from '#lib/api/fake/admin-relationships-fake.js';
	import { fakeAdminTeam } from '#lib/api/fake/admin-team-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { waitForSettledToasts } from '#lib/ui/stories/toast-settled.js';
	import Toaster from '#lib/ui/toast/Toaster.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import { adminRelationshipsAccess } from './admin-relationships-model';
	import AdminRelationshipsPage from './AdminRelationshipsPage.svelte';

	const { Story } = defineMeta({
		title: 'Pages/Platform/Admin relationships',
		component: AdminRelationshipsPage,
		tags: ['autodocs'],
		parameters: {
			layout: 'fullscreen',
			docs: {
				description: {
					component:
						'Admin relationships (`/api/admin/admin-relationships` and `/api/admin/admin-rebac-definitions`). Not in the navigation and without a route for now: nothing reads these when it decides what an administrator may do. Who among the administrators is related to which other administrator or thing they manage. The first tab lists the relationships, filtered by type, with "New relationship" and delete (a relationship cannot be changed); the second lists the types, where system types are read-only. Reading needs `admin:admin_roles:read`, changing `…:write`, deleting `…:delete` as well.'
				}
			}
		}
	});

	const all = adminRelationshipsAccess({
		platform: true,
		roles: [],
		permissions: ['admin:admin_roles:*', 'admin:admin_users:read']
	});
	const readOnly = adminRelationshipsAccess({
		platform: true,
		roles: [],
		permissions: ['admin:admin_roles:read', 'admin:admin_users:read']
	});
	const none = adminRelationshipsAccess({ platform: false, roles: [], permissions: [] });

	const pick = async (dialog: HTMLElement, label: string, typed: string, option: RegExp) => {
		await userEvent.type(within(dialog).getByRole('combobox', { name: new RegExp(label) }), typed);
		await userEvent.click(await within(dialog).findByRole('option', { name: option }));
	};
</script>

<Story
	name="Relationships"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText('Aiko Sato');
		await canvas.findByText('acme');
		await expect(canvas.getByRole('button', { name: t('arl.create') })).toBeVisible();
	}}
>
	{#snippet template()}
		<AdminRelationshipsPage
			client={fakeAdminRelationships({ delay: 100 })}
			admins={fakeAdminTeam()}
			access={all}
		/>
	{/snippet}
</Story>

<Story
	name="No relationships"
	play={async ({ canvasElement }) => {
		await within(canvasElement).findByText(t('arl.list.empty'));
	}}
>
	{#snippet template()}
		<AdminRelationshipsPage
			client={fakeAdminRelationships({ relationships: [] })}
			admins={fakeAdminTeam()}
			access={all}
		/>
	{/snippet}
</Story>

<Story
	name="Read only"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('arl.readOnly'));
		await canvas.findByText('Aiko Sato');
		await expect(canvas.queryByRole('button', { name: t('arl.create') })).toBeNull();
	}}
>
	{#snippet template()}
		<AdminRelationshipsPage
			client={fakeAdminRelationships()}
			admins={fakeAdminTeam()}
			access={readOnly}
		/>
	{/snippet}
</Story>

<Story
	name="No access"
	play={async ({ canvasElement }) => {
		await within(canvasElement).findByText(t('arl.noAccess'));
	}}
>
	{#snippet template()}
		<AdminRelationshipsPage
			client={fakeAdminRelationships()}
			admins={fakeAdminTeam()}
			access={none}
		/>
	{/snippet}
</Story>

<Story
	name="Load error"
	exportName="ErrorState"
	play={async ({ canvasElement }) => {
		await within(canvasElement).findByText(t('arl.list.loadFailed'));
	}}
>
	{#snippet template()}
		<AdminRelationshipsPage
			client={fakeAdminRelationships({ failOn: { list: 500 } })}
			admins={fakeAdminTeam()}
			access={all}
		/>
	{/snippet}
</Story>

<Story
	name="Duplicate refused"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const body = within(canvasElement.ownerDocument.body);
		await canvas.findByText('Aiko Sato');
		await userEvent.click(canvas.getByRole('button', { name: t('arl.create') }));
		const dialog = await body.findByRole('dialog');
		await pick(dialog, t('arl.f.fromAdmin'), 'aiko', /Aiko Sato/);
		await pick(dialog, t('arl.f.toAdmin'), 'ken', /Ken Ito/);
		await userEvent.click(within(dialog).getByRole('button', { name: t('arl.new.submit') }));
		await within(dialog).findByText(t('arl.error.exists'));
	}}
>
	{#snippet template()}
		<AdminRelationshipsPage
			client={fakeAdminRelationships()}
			admins={fakeAdminTeam()}
			access={all}
		/>
	{/snippet}
</Story>

<Story
	name="Delete a relationship"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const body = within(canvasElement.ownerDocument.body);
		toast.dismissAll();
		await canvas.findByText('acme');
		const menus = canvas.getAllByRole('button', { name: /Aiko Sato/ });
		await userEvent.click(menus[menus.length - 1]);
		await userEvent.click(await body.findByRole('menuitem', { name: t('arl.delete') }));
		const dialog = await body.findByRole('dialog');
		await userEvent.click(within(dialog).getByRole('button', { name: t('arl.delete') }));
		await waitFor(() => expect(canvas.queryByText('Aiko Sato')).toBeNull());
		await waitForSettledToasts();
	}}
>
	{#snippet template()}
		<Toaster />
		<AdminRelationshipsPage
			client={fakeAdminRelationships()}
			admins={fakeAdminTeam()}
			access={all}
		/>
	{/snippet}
</Story>

<Story
	name="Relationship types"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText('admin_supervises');
		await canvas.findByText(t('arl.type.system'));
		// Only the type that is not a system one has actions.
		await expect(
			canvas.queryByRole('button', {
				name: t('arl.type.actions', { name: 'admin_supervises' })
			})
		).toBeNull();
		await expect(
			canvas.getByRole('button', {
				name: t('arl.type.actions', { name: 'admin_team_member' })
			})
		).toBeVisible();
	}}
>
	{#snippet template()}
		<AdminRelationshipsPage
			client={fakeAdminRelationships()}
			admins={fakeAdminTeam()}
			access={all}
			tab="definitions"
		/>
	{/snippet}
</Story>

<Story
	name="Add a type"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const body = within(canvasElement.ownerDocument.body);
		toast.dismissAll();
		await userEvent.click(await canvas.findByRole('button', { name: t('arl.type.create') }));
		const dialog = await body.findByRole('dialog');
		await userEvent.type(
			within(dialog).getByLabelText(new RegExp(t('arl.type.f.name'))),
			'admin_backup'
		);
		await userEvent.click(within(dialog).getByRole('button', { name: t('arl.type.new.submit') }));
		await waitFor(() => expect(body.queryByRole('dialog')).toBeNull());
		await canvas.findAllByText('admin_backup');
		await waitForSettledToasts();
	}}
>
	{#snippet template()}
		<Toaster />
		<AdminRelationshipsPage
			client={fakeAdminRelationships()}
			admins={fakeAdminTeam()}
			access={all}
			tab="definitions"
		/>
	{/snippet}
</Story>

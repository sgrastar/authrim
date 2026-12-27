<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, fn, userEvent, waitFor, within } from 'storybook/test';
	import { fakeDatabaseConnections } from '#lib/api/fake/database-connections-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { waitForSettledToasts } from '#lib/ui/stories/toast-settled.js';
	import Toaster from '#lib/ui/toast/Toaster.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import { databaseConnectionsAccess } from './database-connections-model';
	import DatabaseConnectionListPage from './DatabaseConnectionListPage.svelte';
	import DatabaseConnectionPage from './DatabaseConnectionPage.svelte';

	const { Story } = defineMeta({
		title: 'Pages/Platform/Database connections',
		component: DatabaseConnectionListPage,
		tags: ['autodocs'],
		parameters: {
			layout: 'fullscreen',
			docs: {
				description: {
					component:
						'Platform → Infrastructure → Database connections (`/admin/platform/infra/database-connections`, `/api/admin/database-connections`): the databases the platform can use. The list shows name, type, status, whether a credential is set and which tenants use it; a connection’s page edits it, replaces its credential (write-only), tests it, shows what uses it and deletes it. Connections made at setup are read-only. All of it needs platform authority.'
				}
			}
		}
	});

	const full = databaseConnectionsAccess({ platform: true, roles: [], permissions: ['*'] });
	const viewer = databaseConnectionsAccess({
		platform: true,
		roles: [],
		permissions: ['admin:database_connections:list', 'admin:database_connections:read']
	});
	const operator = databaseConnectionsAccess({
		platform: true,
		roles: [],
		permissions: ['admin:database_connections:*']
	});
	const onopen = fn();
	const ondeleted = fn();
</script>

<Story
	name="List"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText('Reports database');
		await expect(canvas.getByText(t('dbc.readOnly'))).toBeVisible();
		await expect(canvas.getByRole('button', { name: t('dbc.create') })).toBeVisible();
	}}
>
	{#snippet template()}
		<DatabaseConnectionListPage client={fakeDatabaseConnections()} access={full} {onopen} />
	{/snippet}
</Story>

<Story
	name="Empty"
	play={async ({ canvasElement }) => {
		await within(canvasElement).findByText(t('dbc.list.empty'));
	}}
>
	{#snippet template()}
		<DatabaseConnectionListPage
			client={fakeDatabaseConnections({ connections: [] })}
			access={full}
			{onopen}
		/>
	{/snippet}
</Story>

<Story
	name="List load failed"
	play={async ({ canvasElement }) => {
		await within(canvasElement).findByText(t('dbc.list.loadFailed'));
	}}
>
	{#snippet template()}
		<DatabaseConnectionListPage
			client={fakeDatabaseConnections({ failOn: { list: 500 } })}
			access={full}
			{onopen}
		/>
	{/snippet}
</Story>

<Story
	name="Create a connection"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const body = within(canvasElement.ownerDocument.body);
		toast.dismissAll();
		await userEvent.click(await canvas.findByRole('button', { name: t('dbc.create') }));
		const dialog = await body.findByRole('dialog');
		// The browser holds an empty required field back before the dialog's own check runs.
		await expect(within(dialog).getByLabelText(new RegExp(t('dbc.f.bindingRef')))).toBeRequired();
		await userEvent.type(within(dialog).getByLabelText(new RegExp(t('dbc.f.name'))), 'events');
		await userEvent.type(
			within(dialog).getByLabelText(new RegExp(t('dbc.f.bindingRef'))),
			'HYPERDRIVE_EVENTS'
		);
		await userEvent.click(within(dialog).getByRole('button', { name: t('dbc.new.submit') }));
		await waitFor(() => expect(onopen).toHaveBeenCalled());
		await waitForSettledToasts();
	}}
>
	{#snippet template()}
		<Toaster />
		<DatabaseConnectionListPage client={fakeDatabaseConnections()} access={full} {onopen} />
	{/snippet}
</Story>

<Story
	name="A connection"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByRole('heading', { name: 'Reports database' });
		await canvas.findByText('report_export / monthly');
		await expect(canvas.getByRole('button', { name: t('dbc.delete.action') })).toBeDisabled();
	}}
>
	{#snippet template()}
		<DatabaseConnectionPage
			client={fakeDatabaseConnections()}
			connectionId="conn_reports"
			access={full}
			listHref="#connections"
			{ondeleted}
		/>
	{/snippet}
</Story>

<Story
	name="Test failed"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await userEvent.click(await canvas.findByRole('button', { name: t('dbc.test.run') }));
		await canvas.findByText(t('dbc.test.error'));
	}}
>
	{#snippet template()}
		<DatabaseConnectionPage
			client={fakeDatabaseConnections({
				testResult: {
					status: 'error',
					message: 'Database connection is disabled.',
					latencyMs: 1
				}
			})}
			connectionId="conn_archive"
			access={full}
			listHref="#connections"
			{ondeleted}
		/>
	{/snippet}
</Story>

<Story
	name="Replace a credential without approval"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const body = within(canvasElement.ownerDocument.body);
		await userEvent.click(await canvas.findByRole('button', { name: t('dbc.credential.replace') }));
		const dialog = await body.findByRole('dialog');
		const field = within(dialog).getByLabelText(new RegExp(t('dbc.f.connectionString')), {
			selector: 'input'
		});
		await expect(field).toHaveValue('');
		await userEvent.type(field, 'dummy');
		await userEvent.click(
			within(dialog).getByRole('button', { name: t('dbc.credential.replace') })
		);
		await within(dialog).findByText(t('dbc.error.approval'));
		await expect(field).toHaveValue('');
	}}
>
	{#snippet template()}
		<DatabaseConnectionPage
			client={fakeDatabaseConnections({ approvalRequired: true })}
			connectionId="conn_reports"
			access={operator}
			listHref="#connections"
			{ondeleted}
		/>
	{/snippet}
</Story>

<Story
	name="Delete a connection"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const body = within(canvasElement.ownerDocument.body);
		toast.dismissAll();
		await userEvent.click(await canvas.findByRole('button', { name: t('dbc.delete.action') }));
		const dialog = await body.findByRole('dialog');
		await userEvent.click(within(dialog).getByRole('button', { name: t('dbc.delete.action') }));
		await waitFor(() => expect(ondeleted).toHaveBeenCalled());
		await waitForSettledToasts();
	}}
>
	{#snippet template()}
		<Toaster />
		<DatabaseConnectionPage
			client={fakeDatabaseConnections()}
			connectionId="conn_archive"
			access={full}
			listHref="#connections"
			{ondeleted}
		/>
	{/snippet}
</Story>

<Story
	name="A setup connection"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('dbc.readOnlyNote'));
		await expect(canvas.queryByRole('button', { name: t('dbc.delete.action') })).toBeNull();
		await expect(canvas.queryByRole('textbox')).toBeNull();
	}}
>
	{#snippet template()}
		<DatabaseConnectionPage
			client={fakeDatabaseConnections()}
			connectionId="setup-d1-core"
			access={full}
			listHref="#connections"
			{ondeleted}
		/>
	{/snippet}
</Story>

<Story
	name="Read-only access"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByRole('heading', { name: 'Reports database' });
		await canvas.findByText(t('dbc.credential.set'));
		for (const name of ['dbc.credential.replace', 'dbc.test.run', 'dbc.delete.action'] as const) {
			await expect(canvas.queryByRole('button', { name: t(name) })).toBeNull();
		}
	}}
>
	{#snippet template()}
		<DatabaseConnectionPage
			client={fakeDatabaseConnections()}
			connectionId="conn_reports"
			access={viewer}
			listHref="#connections"
			{ondeleted}
		/>
	{/snippet}
</Story>

<Story
	name="Not found"
	play={async ({ canvasElement }) => {
		await within(canvasElement).findByText(t('dbc.notFound'));
	}}
>
	{#snippet template()}
		<DatabaseConnectionPage
			client={fakeDatabaseConnections()}
			connectionId="nothing"
			access={full}
			listHref="#connections"
			{ondeleted}
		/>
	{/snippet}
</Story>

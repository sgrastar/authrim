<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, fn, screen, userEvent, waitFor, within } from 'storybook/test';
	import type { AdminAccess } from '#lib/access/access.js';
	import {
		createFakeDirectoryAuth,
		DUMMY_SECRET,
		emptyDirectoryConfig,
		type FakeDirectoryAuthOptions
	} from '#lib/api/fake/directory-auth-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import Toaster from '#lib/ui/toast/Toaster.svelte';
	import DirectoryAuthPage from './DirectoryAuthPage.svelte';

	const { Story } = defineMeta({
		title: 'Pages/Authentication/Directory authentication',
		component: DirectoryAuthPage,
		tags: ['autodocs'],
		beforeEach: () => {
			toast.dismissAll();
			onsave.mockClear();
			ondecide.mockClear();
		},
		parameters: {
			layout: 'fullscreen',
			docs: {
				description: {
					component:
						'Authentication → Directory authentication (`/admin/authentication/directory`, `/api/admin/tenants/:tenantId/directory-connectors`): sign-in with the password of the customer’s own directory, checked by a connector the customer runs. On/off, the default connector and listing people without a user are saved with the save bar; connectors are added, edited and removed from dialogs and saved at once. The API replaces the whole document and keeps no version, so every save reads it again first and stops when it changed. A relay connector’s secret is shown once. Reading needs `admin:directory_auth:read`, changing `…:write`; with the capability `directory_connectors` off only switching off and removing remain.'
				}
			}
		}
	});

	const onsave = fn();
	const ondecide = fn();
	const admin: AdminAccess = {
		platform: false,
		roles: [],
		permissions: ['admin:directory_auth:read', 'admin:directory_auth:write']
	};
	const readOnly: AdminAccess = { ...admin, permissions: ['admin:directory_auth:read'] };
	const none: AdminAccess = { ...admin, permissions: [] };
	const held: AdminAccess = { ...admin, disabledCapabilities: ['directory_connectors'] };

	type Canvas = ReturnType<typeof within>;
	/** Opens a connector's menu and picks an action. */
	async function pick(canvas: Canvas, name: string, action: string) {
		await userEvent.click(
			await canvas.findByRole('button', { name: t('da.actionsFor', { name }) })
		);
		await userEvent.click(await screen.findByRole('menuitem', { name: action }));
	}
	const dialog = async () => within(await screen.findByRole('dialog'));
	const press = async (scope: Canvas, name: string) =>
		userEvent.click(await scope.findByRole('button', { name }));
	const toggle = (canvas: Canvas) => canvas.findByRole('switch', { name: t('da.enabled') });
</script>

{#snippet page(options: FakeDirectoryAuthOptions = {}, access: AdminAccess = admin)}
	<DirectoryAuthPage
		client={createFakeDirectoryAuth({ delay: 50, onsave, ondecide, ...options })}
		{access}
	/>
	<Toaster />
{/snippet}

<Story
	name="Configured"
	play={async ({ canvas }) => {
		await expect(await toggle(canvas)).toBeChecked();
		await canvas.findByText('https://wordwarden.example.com');
		await canvas.findByText('hanako@example.com');
		// What the feature needs is said first, with the product's page opening in a new tab.
		const product = await canvas.findByRole('link', { name: /Authrim Wordwarden/ });
		await expect(product).toHaveAttribute('href', 'https://github.com/authrim/authrim-wordwarden');
		await expect(product).toHaveAttribute('target', '_blank');
	}}
>
	{#snippet template()}{@render page()}{/snippet}
</Story>

<!-- Turning sign-in off sends the whole document, connectors included. -->
<Story
	name="Turn off"
	play={async ({ canvas }) => {
		await userEvent.click(await toggle(canvas));
		await userEvent.click(await screen.findByRole('button', { name: t('common.save') }));
		await waitFor(() => expect(onsave).toHaveBeenCalled());
		await expect(onsave.mock.calls[0][0]).toMatchObject({
			enabled: false,
			connectors: [{ id: 'campus' }, { id: 'branch' }]
		});
		await screen.findByText(t('da.toast.saved'));
	}}
>
	{#snippet template()}{@render page()}{/snippet}
</Story>

<!-- Nothing is set up: sign-in cannot be turned on yet. -->
<Story
	name="Empty"
	play={async ({ canvas }) => {
		await canvas.findByText(t('da.connectors.empty'));
		await canvas.findByText(t('da.pending.empty'));
		await userEvent.click(await toggle(canvas));
		await userEvent.click(await screen.findByRole('button', { name: t('common.save') }));
		await expect(await canvas.findByRole('alert')).toHaveTextContent(t('da.error.needConnector'));
		await expect(onsave).not.toHaveBeenCalled();
	}}
>
	{#snippet template()}{@render page({ config: emptyDirectoryConfig(), pending: [] })}{/snippet}
</Story>

<!-- The first connector becomes the default; its secret is still to be issued. -->
<Story
	name="Add a connector"
	play={async ({ canvas }) => {
		await press(canvas, t('da.add'));
		const form = await dialog();
		await userEvent.type(form.getByLabelText(t('da.f.id')), 'main');
		await press(form, t('da.add'));
		await canvas.findByText(t('da.secret.state.unissued'));
		await expect(onsave.mock.calls[0][0]).toMatchObject({
			default_connector_id: 'main',
			connectors: [{ id: 'main', transport: 'relay', secret_ref: 'managed:main' }]
		});
	}}
>
	{#snippet template()}{@render page({ config: emptyDirectoryConfig(), pending: [] })}{/snippet}
</Story>

<Story
	name="Edit a direct connector"
	play={async ({ canvas }) => {
		await pick(canvas, 'branch', t('da.edit'));
		const form = await dialog();
		await expect(form.getByLabelText(t('da.f.id'))).toHaveAttribute('readonly');
		const url = form.getByLabelText(t('da.f.endpoint'));
		await userEvent.clear(url);
		await press(form, t('common.save'));
		await form.findByText(t('da.f.endpoint.invalid'));
		await userEvent.type(url, 'https://new.example.com');
		await press(form, t('common.save'));
		await canvas.findByText('https://new.example.com');
	}}
>
	{#snippet template()}{@render page()}{/snippet}
</Story>

<!-- Another admin added a connector meanwhile: nothing is written. -->
<Story
	name="Changed elsewhere"
	play={async ({ canvas }) => {
		await userEvent.click(await toggle(canvas));
		await userEvent.click(await screen.findByRole('button', { name: t('common.save') }));
		await canvas.findByText(t('da.error.changed'));
		await expect(onsave).not.toHaveBeenCalled();
		await press(canvas, t('da.reload'));
		await canvas.findByRole('button', { name: t('da.actionsFor', { name: 'added-elsewhere' }) });
	}}
>
	{#snippet template()}{@render page({ changedElsewhere: true })}{/snippet}
</Story>

<Story
	name="Rotate a secret"
	play={async ({ canvas }) => {
		await pick(canvas, 'campus', t('da.secret.rotate'));
		await press(await dialog(), t('da.secret.rotate'));
		await screen.findByText(t('da.secret.madeTitle', { name: 'campus' }));
		const shown = await dialog();
		await press(shown, t('secret.show', { name: t('da.secret.label') }));
		await shown.findByText(DUMMY_SECRET);
		await shown.findByText(t('da.secret.previousUntil'));
		await press(shown, t('da.secret.done'));
		await waitFor(() => expect(screen.queryByText(DUMMY_SECRET)).toBeNull());
	}}
>
	{#snippet template()}{@render page()}{/snippet}
</Story>

<Story
	name="Check connections"
	play={async ({ canvas }) => {
		await pick(canvas, 'campus', t('da.check'));
		await canvas.findByText(t('da.health.notConnected'));
		await pick(canvas, 'branch', t('da.check'));
		await canvas.findByText(t('da.health.unreachable'));
	}}
>
	{#snippet template()}{@render page({
			health: {
				campus: { ok: true, status: 200, connections: 0 },
				branch: { ok: false, status: null, connections: null }
			}
		})}{/snippet}
</Story>

<!-- The connector in use cannot be removed; another can. -->
<Story
	name="Remove a connector"
	play={async ({ canvas }) => {
		await pick(canvas, 'campus', t('da.remove'));
		await canvas.findByText(t('da.remove.isDefault'));
		await pick(canvas, 'branch', t('da.remove'));
		await press(await dialog(), t('da.remove'));
		await screen.findByText(t('da.toast.removed', { name: 'branch' }));
		await expect(onsave.mock.calls[0][0].connectors).toHaveLength(1);
	}}
>
	{#snippet template()}{@render page()}{/snippet}
</Story>

<Story
	name="Link a waiting person"
	play={async ({ canvas }) => {
		await press(canvas, t('da.link.named', { name: 'hanako@example.com' }));
		const form = await dialog();
		const id = form.getByLabelText(t('da.link.userId'));
		await userEvent.type(id, 'nobody');
		await press(form, t('da.link'));
		await form.findByText(t('da.error.userNotFound'));
		await userEvent.clear(id);
		await userEvent.type(id, 'user-1');
		await press(form, t('da.link'));
		await waitFor(() => expect(ondecide).toHaveBeenCalledWith('dirpending_1', 'link', 'user-1'));
		await waitFor(() => expect(canvas.queryByText('hanako@example.com')).toBeNull());
	}}
>
	{#snippet template()}{@render page()}{/snippet}
</Story>

<Story
	name="Reject a waiting person"
	play={async ({ canvas }) => {
		await press(canvas, t('da.reject.named', { name: 'taro@example.com' }));
		const form = await dialog();
		await userEvent.type(form.getByLabelText(t('da.reject.reason')), 'Left');
		await press(form, t('da.reject'));
		await waitFor(() => expect(ondecide).toHaveBeenCalledWith('dirpending_2', 'reject', 'Left'));
	}}
>
	{#snippet template()}{@render page()}{/snippet}
</Story>

<Story
	name="Refused on the lite sign-in screens"
	play={async ({ canvas }) => {
		await userEvent.click(await canvas.findByRole('switch', { name: t('da.autoProvision') }));
		await userEvent.click(await screen.findByRole('button', { name: t('common.save') }));
		await canvas.findByText(t('da.error.lite'));
	}}
>
	{#snippet template()}{@render page({ failOn: { save: 'lite' } })}{/snippet}
</Story>

<Story
	name="Read only"
	play={async ({ canvas }) => {
		await canvas.findByText(t('settings.readOnly.title'));
		await expect(await toggle(canvas)).toBeDisabled();
		await expect(canvas.queryByRole('button', { name: t('da.add') })).toBeNull();
		await expect(
			canvas.queryByRole('button', { name: t('da.actionsFor', { name: 'campus' }) })
		).toBeNull();
	}}
>
	{#snippet template()}{@render page({}, readOnly)}{/snippet}
</Story>

<!-- The platform holds directory connectors back: only taking away is left. -->
<Story
	name="Capability off"
	play={async ({ canvas }) => {
		await canvas.findByText(t('da.capabilityOff'));
		await expect(canvas.queryByRole('button', { name: t('da.add') })).toBeNull();
		await expect(await toggle(canvas)).toBeEnabled();
		await userEvent.click(
			await canvas.findByRole('button', { name: t('da.actionsFor', { name: 'branch' }) })
		);
		await expect(await screen.findAllByRole('menuitem')).toHaveLength(1);
	}}
>
	{#snippet template()}{@render page({}, held)}{/snippet}
</Story>

<Story
	name="Waiting list failed"
	play={async ({ canvas }) => {
		await canvas.findByText(t('da.pending.failed'));
		await canvas.findByText('https://wordwarden.example.com');
	}}
>
	{#snippet template()}{@render page({ failOn: { pendingUsers: 500 } })}{/snippet}
</Story>

<Story
	name="Loading"
	play={async ({ canvas }) => {
		await expect(await canvas.findByText(t('common.loading'))).toBeInTheDocument();
	}}
>
	{#snippet template()}{@render page({ delay: 100_000 })}{/snippet}
</Story>

<Story
	name="Load failed"
	exportName="ErrorState"
	play={async ({ canvas }) => {
		await canvas.findByText(t('da.failed'));
	}}
>
	{#snippet template()}{@render page({ failOn: { get: 500 } })}{/snippet}
</Story>

<Story
	name="No access"
	play={async ({ canvas }) => {
		await canvas.findByText(t('access.none.title'));
	}}
>
	{#snippet template()}{@render page({}, none)}{/snippet}
</Story>

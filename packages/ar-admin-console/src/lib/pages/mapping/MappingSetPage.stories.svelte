<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, fn, userEvent, waitFor, within } from 'storybook/test';
	import { connectionMappingFixture } from '#lib/pages/service-flows/connection-mapping.fixture.js';
	import { ApiError } from '#lib/api/api-error.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import MappingSetPage from './MappingSetPage.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import Toaster from '#lib/ui/toast/Toaster.svelte';

	// The toast as the admin sees it: the Toaster is mounted in these stories, as in the app's
	// root layout, so the notice has to be on screen in a status region.
	const savedToast = () =>
		waitFor(() => {
			// The message itself, visible, inside a status region of the toaster.
			const message = within(document.body).getByText(t('ms.saved'));
			expect(message.closest('[role="status"]')).not.toBeNull();
			expect(message).toBeVisible();
		});
	const { Story } = defineMeta({
		title: 'Pages/Mapping/Edit',
		component: MappingSetPage,
		parameters: { layout: 'fullscreen' },
		tags: ['autodocs']
	});
	const oncreated = fn();
	/** As an environment that does not serve the mapping routes answers. */
	const unservedClient = () => ({
		...connectionMappingFixture().resources.client,
		setContent: () => Promise.reject(new ApiError(404, 'not_found', '', { error: 'not_found' }))
	});
	function validationFailure() {
		const fixture = connectionMappingFixture('shared', 'saml');
		const preview = fixture.resources.client.previewSave;
		let refused = false;
		fixture.resources.client.previewSave = async (...args) => {
			const result = await preview(...args);
			if (refused) return result;
			refused = true;
			return {
				...result,
				valid: false,
				stage_failed: 'validate',
				error: 'invalid_request',
				error_description:
					'sensitive mapping cannot lower classification from pii to internal: NameID'
			};
		};
		return fixture.resources.client;
	}
</script>

<Story
	name="Correct refused preview"
	play={async ({ canvasElement }) => {
		toast.dismissAll();
		const canvas = within(canvasElement);
		const name = await canvas.findByRole('textbox', { name: new RegExp(`^${t('ms.col.name')}`) });
		await userEvent.clear(name);
		await userEvent.type(name, 'Retained draft');
		await userEvent.click(canvas.getByRole('button', { name: t('common.save') }));
		await canvas.findByText(
			t('ms.saveRefused', {
				reason: t('ms.classificationMismatch', { from: 'pii', to: 'internal', field: 'NameID' })
			})
		);
		await expect(name).toHaveValue('Retained draft');
		await expect(name).not.toHaveAttribute('readonly');
		await userEvent.clear(name);
		await userEvent.type(name, 'Corrected mapping');
		await userEvent.click(canvas.getByRole('button', { name: t('common.save') }));
		await savedToast();
	}}
>
	{#snippet template()}<MappingSetPage
			client={validationFailure()}
			tenantId="demo"
			id="set-portal"
			canWrite
			listHref="/admin/access/mapping-sets"
			{oncreated}
		/><Toaster />{/snippet}
</Story>
<!-- Nobody could sign in after the save, so it was refused: the page says why. -->
<Story
	name="Refused: would stop the sign-in"
	play={async ({ canvas, userEvent }) => {
		const name = await canvas.findByRole('textbox', { name: new RegExp(`^${t('ms.col.name')}`) });
		await userEvent.type(name, ' 2');
		await userEvent.click(canvas.getByRole('button', { name: t('common.save') }));
		await canvas.findByText(new RegExp(t('signInStop.mapping').slice(0, 40)));
	}}
>
	{#snippet template()}<MappingSetPage
			client={connectionMappingFixture('refused').resources.client}
			tenantId="demo"
			id="set-portal"
			canWrite
			listHref="/admin/access/mapping-sets"
			{oncreated}
		/>{/snippet}
</Story>
<Story
	name="Discard using save bar"
	play={async ({ canvasElement }) => {
		toast.dismissAll();
		const canvas = within(canvasElement);
		const name = await canvas.findByRole('textbox', { name: new RegExp(`^${t('ms.col.name')}`) });
		await userEvent.clear(name);
		await userEvent.type(name, 'Unsaved title');
		await canvas.findByRole('region', { name: t('common.unsaved') });
		await userEvent.click(canvas.getByRole('button', { name: t('common.discard') }));
		await waitFor(() =>
			expect(canvas.getByRole('textbox', { name: new RegExp(`^${t('ms.col.name')}`) })).toHaveValue(
				'Portal mapping'
			)
		);
		await expect(canvas.queryByRole('region', { name: t('common.unsaved') })).toBeNull();
	}}
>
	{#snippet template()}<MappingSetPage
			client={connectionMappingFixture().resources.client}
			tenantId="demo"
			id="set-portal"
			canWrite
			listHref="/admin/access/mapping-sets"
			{oncreated}
		/>{/snippet}
</Story>
<Story
	name="Save existing"
	play={async ({ canvasElement }) => {
		toast.dismissAll();
		const canvas = within(canvasElement);
		const name = await canvas.findByRole('textbox', { name: new RegExp(`^${t('ms.col.name')}`) });
		await userEvent.clear(name);
		await userEvent.type(name, 'Staff mapping');
		await userEvent.click(canvas.getByRole('button', { name: t('common.save') }));
		await savedToast();
		await expect(name).toHaveValue('Staff mapping');
	}}
>
	{#snippet template()}<MappingSetPage
			client={connectionMappingFixture().resources.client}
			tenantId="demo"
			id="set-portal"
			canWrite
			listHref="/admin/access/mapping-sets"
			{oncreated}
		/><Toaster />{/snippet}
</Story>
<Story
	name="Create mapping"
	play={async ({ canvasElement }) => {
		toast.dismissAll();
		const canvas = within(canvasElement);
		await canvas.findByRole('textbox', { name: new RegExp(`^${t('ms.col.name')}`) });
		const profile = canvas.getByRole('combobox', {
			name: new RegExp(`^${t('sf.dp.field.label')}`)
		});
		await userEvent.selectOptions(profile, 'profile');
		await waitFor(() => expect(canvas.getByRole('button', { name: /^email/ })).toBeVisible());
		await canvas.findByRole('region', { name: t('common.unsaved') });
		await expect(canvas.getByText(t('cm.problem.name'))).toBeVisible();
		const name = canvas.getByRole('textbox', { name: new RegExp(`^${t('ms.col.name')}`) });
		await userEvent.type(name, 'New staff mapping');
		await userEvent.click(canvas.getByRole('button', { name: /^email/ }));
		await userEvent.click(await canvas.findByRole('option', { name: /^email/ }));
		await expect(canvas.getByRole('button', { name: t('common.save') })).toBeEnabled();
		await userEvent.click(canvas.getByRole('button', { name: t('common.save') }));
		await waitFor(() => expect(oncreated).toHaveBeenCalledWith('set-created'));
	}}
>
	{#snippet template()}<MappingSetPage
			client={connectionMappingFixture().resources.client}
			tenantId="demo"
			id="new"
			canWrite
			listHref="/admin/access/mapping-sets"
			{oncreated}
		/>{/snippet}
</Story>
<Story
	name="Read only"
	play={async ({ canvasElement }) => {
		toast.dismissAll();
		const canvas = within(canvasElement);
		await canvas.findByText(t('ms.readonly'));
		await expect(canvas.queryByRole('button', { name: t('common.save') })).toBeNull();
	}}
>
	{#snippet template()}<MappingSetPage
			client={connectionMappingFixture().resources.client}
			tenantId="demo"
			id="set-portal"
			canWrite={false}
			listHref="/admin/access/mapping-sets"
			{oncreated}
		/>{/snippet}
</Story>
<!-- The environment does not serve the mapping routes, so there is nothing to try again. -->
<Story
	name="Not available in this environment"
	play={async ({ canvas }) => {
		await canvas.findByText(t('mc.unavailable'));
		await expect(canvas.queryByRole('button', { name: t('common.retry') })).toBeNull();
		await expect(canvas.queryByRole('button', { name: t('common.save') })).toBeNull();
	}}
>
	{#snippet template()}<MappingSetPage
			client={unservedClient()}
			tenantId="demo"
			id="set-portal"
			canWrite
			listHref="/admin/access/mapping-sets"
			{oncreated}
		/>{/snippet}
</Story>

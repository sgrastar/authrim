<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, userEvent, waitFor, within } from 'storybook/test';
	import { fakeAdminAttributes } from '#lib/api/fake/admin-attributes-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import AttributeListPage from './AttributeListPage.svelte';

	const { Story } = defineMeta({
		title: 'Pages/Platform/Admin attributes',
		component: AttributeListPage,
		tags: ['autodocs'],
		parameters: {
			layout: 'fullscreen',
			docs: {
				description: {
					component:
						'Admin attributes. Not in the navigation and without a route for now: nothing reads these when it decides what an administrator may do. The definitions of the attributes administrators can carry. System attributes are read only.'
				}
			}
		}
	});

	const full = { read: true, write: true, remove: true };
	const readOnly = { read: true, write: false, remove: false };

	const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const label = (key: Parameters<typeof t>[0]) => new RegExp(`^${escapeRe(t(key))}`);
</script>

<Story
	name="List"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText('clearance_level');
		await expect(canvas.getByText(t('aat.system'))).toBeVisible();
		await expect(
			canvas.queryByRole('button', { name: t('aat.list.delete', { name: 'employment_type' }) })
		).toBeNull();
	}}
>
	{#snippet template()}
		<AttributeListPage client={fakeAdminAttributes()} access={full} />
	{/snippet}
</Story>

<Story
	name="Empty"
	play={async ({ canvasElement }) => {
		await within(canvasElement).findByText(t('aat.list.empty'));
	}}
>
	{#snippet template()}
		<AttributeListPage client={fakeAdminAttributes({ attributes: [] })} access={full} />
	{/snippet}
</Story>

<Story
	name="Loading"
	play={async ({ canvasElement }) => {
		await within(canvasElement).findByText(t('common.loading'));
	}}
>
	{#snippet template()}
		<AttributeListPage client={fakeAdminAttributes({ delay: 60_000 })} access={full} />
	{/snippet}
</Story>

<Story
	name="Load failed"
	play={async ({ canvasElement }) => {
		await within(canvasElement).findByText(t('aat.list.loadFailed'));
	}}
>
	{#snippet template()}
		<AttributeListPage client={fakeAdminAttributes({ failOn: { list: 500 } })} access={full} />
	{/snippet}
</Story>

<Story
	name="No access"
	play={async ({ canvasElement }) => {
		await within(canvasElement).findByText(t('aat.list.noAccess'));
	}}
>
	{#snippet template()}
		<AttributeListPage client={fakeAdminAttributes({ failOn: { list: 403 } })} access={full} />
	{/snippet}
</Story>

<Story
	name="Read only"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const body = within(canvasElement.ownerDocument.body);
		await userEvent.click(
			await canvas.findByRole('button', { name: t('aat.list.open', { name: 'department' }) })
		);
		const dialog = await body.findByRole('dialog');
		await within(dialog).findByText('engineering, finance, support');
		await expect(canvas.queryByRole('button', { name: t('aat.create') })).toBeNull();
	}}
>
	{#snippet template()}
		<AttributeListPage client={fakeAdminAttributes()} access={readOnly} />
	{/snippet}
</Story>

<Story
	name="A system attribute"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const body = within(canvasElement.ownerDocument.body);
		await userEvent.click(
			await canvas.findByRole('button', {
				name: t('aat.list.open', { name: 'employment_type' })
			})
		);
		const dialog = await body.findByRole('dialog');
		await within(dialog).findByText(t('aat.view.system'));
		await expect(within(dialog).queryByRole('button', { name: t('common.save') })).toBeNull();
	}}
>
	{#snippet template()}
		<AttributeListPage client={fakeAdminAttributes()} access={full} />
	{/snippet}
</Story>

<Story
	name="New number attribute"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const body = within(canvasElement.ownerDocument.body);
		await userEvent.click(await canvas.findByRole('button', { name: t('aat.create') }));
		const dialog = await body.findByRole('dialog');
		await userEvent.type(within(dialog).getByLabelText(label('aat.f.name')), 'cost_center');
		await userEvent.selectOptions(within(dialog).getByLabelText(label('aat.f.type')), 'number');
		await userEvent.type(within(dialog).getByLabelText(label('aat.f.min')), '9');
		await userEvent.type(within(dialog).getByLabelText(label('aat.f.max')), '1');
		await userEvent.click(within(dialog).getByRole('button', { name: t('aat.new.submit') }));
		await within(dialog).findByText(t('aat.form.rangeOrder'));
		await userEvent.type(within(dialog).getByLabelText(label('aat.f.max')), '0');
		await userEvent.click(within(dialog).getByRole('button', { name: t('aat.new.submit') }));
		await canvas.findByText('cost_center');
	}}
>
	{#snippet template()}
		<AttributeListPage client={fakeAdminAttributes()} access={full} />
	{/snippet}
</Story>

<Story
	name="A name already used"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const body = within(canvasElement.ownerDocument.body);
		await userEvent.click(await canvas.findByRole('button', { name: t('aat.create') }));
		const dialog = await body.findByRole('dialog');
		await userEvent.type(within(dialog).getByLabelText(label('aat.f.name')), 'department');
		await userEvent.click(within(dialog).getByRole('button', { name: t('aat.new.submit') }));
		await within(dialog).findByText(t('aat.error.nameTaken'));
	}}
>
	{#snippet template()}
		<AttributeListPage client={fakeAdminAttributes()} access={full} />
	{/snippet}
</Story>

<Story
	name="Edit a choice attribute"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const body = within(canvasElement.ownerDocument.body);
		await userEvent.click(
			await canvas.findByRole('button', { name: t('aat.list.open', { name: 'department' }) })
		);
		const dialog = await body.findByRole('dialog');
		await expect(within(dialog).getByLabelText(label('aat.f.name'))).toHaveAttribute('readonly');
		await expect(within(dialog).getByDisplayValue('finance')).toBeVisible();
	}}
>
	{#snippet template()}
		<AttributeListPage client={fakeAdminAttributes()} access={full} />
	{/snippet}
</Story>

<Story
	name="Delete"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const body = within(canvasElement.ownerDocument.body);
		await userEvent.click(
			await canvas.findByRole('button', {
				name: t('aat.list.delete', { name: 'clearance_level' })
			})
		);
		const dialog = await body.findByRole('dialog');
		await userEvent.click(within(dialog).getByRole('button', { name: t('aat.delete.confirm') }));
		await waitFor(() => expect(canvas.queryByText('clearance_level')).toBeNull());
	}}
>
	{#snippet template()}
		<AttributeListPage client={fakeAdminAttributes()} access={full} />
	{/snippet}
</Story>

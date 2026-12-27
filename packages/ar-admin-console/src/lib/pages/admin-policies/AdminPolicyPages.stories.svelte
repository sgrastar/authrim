<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, fn, userEvent, waitFor, within } from 'storybook/test';
	import { fakeAdminPolicies } from '#lib/api/fake/admin-policies-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { waitForSettledToasts } from '#lib/ui/stories/toast-settled.js';
	import Toaster from '#lib/ui/toast/Toaster.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import AdminPolicyListPage from './AdminPolicyListPage.svelte';
	import AdminPolicyPage from './AdminPolicyPage.svelte';

	const { Story } = defineMeta({
		title: 'Pages/Platform/Admin policies',
		component: AdminPolicyListPage,
		tags: ['autodocs'],
		parameters: {
			layout: 'fullscreen',
			docs: {
				description: {
					component:
						'Admin policies (`/api/admin/admin-policies`). Not in the navigation and without a route for now: nothing reads these when it decides what an administrator may do. The tenant’s rules that allow or deny administrator actions on a resource pattern. The list shows name, effect, resource pattern, actions, priority and whether the policy is on, with a filter for the ones that are on. A policy’s page saves its fields with the save bar, switches it on or off at once, and deletes it after a confirmation; conditions are free JSON. A built-in policy is read-only. Reading needs `admin:admin_roles:read`, changing `…:write`, deleting `…:delete`. The Admin API does not yet apply these policies to its own access checks, and the pages say so.'
				}
			}
		}
	});

	const full = { read: true, write: true, remove: true };
	const readOnly = { read: true, write: false, remove: false };
	const onopen = fn();
	const oncreated = fn();
	const ondeleted = fn();
	const listHref = '/admin/platform/admins/policies';
	const newHref = `${listHref}/new`;
</script>

<Story
	name="List"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText('No user deletion');
		await expect(canvas.getByRole('link', { name: t('apo.create') })).toBeVisible();
		await expect(canvas.getByText(t('apo.system'))).toBeVisible();
	}}
>
	{#snippet template()}
		<AdminPolicyListPage
			client={fakeAdminPolicies({ delay: 100 })}
			access={full}
			{newHref}
			{onopen}
		/>
	{/snippet}
</Story>

<Story
	name="Empty"
	play={async ({ canvasElement }) => {
		await within(canvasElement).findByText(t('apo.list.empty'));
	}}
>
	{#snippet template()}
		<AdminPolicyListPage
			client={fakeAdminPolicies({ policies: [] })}
			access={full}
			{newHref}
			{onopen}
		/>
	{/snippet}
</Story>

<Story
	name="Load failed"
	play={async ({ canvasElement }) => {
		await within(canvasElement).findByText(t('apo.list.loadFailed'));
	}}
>
	{#snippet template()}
		<AdminPolicyListPage
			client={fakeAdminPolicies({ failOn: { list: 500 } })}
			access={full}
			{newHref}
			{onopen}
		/>
	{/snippet}
</Story>

<Story
	name="List read only"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText('No user deletion');
		await expect(canvas.queryByRole('link', { name: t('apo.create') })).toBeNull();
	}}
>
	{#snippet template()}
		<AdminPolicyListPage client={fakeAdminPolicies()} access={readOnly} {newHref} {onopen} />
	{/snippet}
</Story>

<Story
	name="Policy"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByRole('heading', { name: 'No user deletion' });
		await expect(canvas.getByRole('switch', { name: t('apo.status.use') })).toBeChecked();
		await expect(canvas.getByRole('button', { name: t('apo.delete.action') })).toBeVisible();
	}}
>
	{#snippet template()}
		<AdminPolicyPage
			client={fakeAdminPolicies()}
			policyId="pol_delete"
			access={full}
			{listHref}
			{oncreated}
			{ondeleted}
		/>
	{/snippet}
</Story>

<Story
	name="Delete confirmation"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const body = within(canvasElement.ownerDocument.body);
		await userEvent.click(await canvas.findByRole('button', { name: t('apo.delete.action') }));
		await expect(await body.findByRole('dialog')).toBeVisible();
	}}
>
	{#snippet template()}
		<AdminPolicyPage
			client={fakeAdminPolicies()}
			policyId="pol_delete"
			access={full}
			{listHref}
			{oncreated}
			{ondeleted}
		/>
	{/snippet}
</Story>

<Story
	name="New policy with problems"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await userEvent.type(await canvas.findByLabelText(new RegExp(t('apo.f.displayName'))), 'Draft');
		await userEvent.click(canvas.getByRole('button', { name: t('common.save') }));
		await canvas.findByText(t('apo.problem.name'));
		await expect(canvas.getByText(t('apo.problem.resource'))).toBeVisible();
	}}
>
	{#snippet template()}
		<AdminPolicyPage
			client={fakeAdminPolicies()}
			policyId="new"
			access={full}
			{listHref}
			{oncreated}
			{ondeleted}
		/>
	{/snippet}
</Story>

<Story
	name="Save refused"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await userEvent.type(
			await canvas.findByLabelText(new RegExp(t('apo.f.description'))),
			' More.'
		);
		await userEvent.click(canvas.getByRole('button', { name: t('common.save') }));
		await canvas.findByText(t('apo.error.forbidden'));
	}}
>
	{#snippet template()}
		<AdminPolicyPage
			client={fakeAdminPolicies({ failOn: { update: 403 } })}
			policyId="pol_delete"
			access={full}
			{listHref}
			{oncreated}
			{ondeleted}
		/>
	{/snippet}
</Story>

<Story
	name="Switch off"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		toast.dismissAll();
		const toggle = await canvas.findByRole('switch', { name: t('apo.status.use') });
		await userEvent.click(toggle);
		await waitFor(() => expect(toggle).not.toBeChecked());
		await waitForSettledToasts(1);
	}}
>
	{#snippet template()}
		<AdminPolicyPage
			client={fakeAdminPolicies()}
			policyId="pol_delete"
			access={full}
			{listHref}
			{oncreated}
			{ondeleted}
		/>
		<Toaster />
	{/snippet}
</Story>

<Story
	name="System policy"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('apo.systemReadOnly'));
		await expect(canvas.queryByRole('switch')).toBeNull();
		await expect(canvas.queryByRole('button', { name: t('apo.delete.action') })).toBeNull();
	}}
>
	{#snippet template()}
		<AdminPolicyPage
			client={fakeAdminPolicies()}
			policyId="pol_system"
			access={full}
			{listHref}
			{oncreated}
			{ondeleted}
		/>
	{/snippet}
</Story>

<Story
	name="Policy read only"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('apo.readOnly'));
		await expect(canvas.queryByRole('switch')).toBeNull();
	}}
>
	{#snippet template()}
		<AdminPolicyPage
			client={fakeAdminPolicies()}
			policyId="pol_delete"
			access={readOnly}
			{listHref}
			{oncreated}
			{ondeleted}
		/>
	{/snippet}
</Story>

<Story
	name="Not found"
	play={async ({ canvasElement }) => {
		await within(canvasElement).findByText(t('apo.notFound'));
	}}
>
	{#snippet template()}
		<AdminPolicyPage
			client={fakeAdminPolicies()}
			policyId="pol_gone"
			access={full}
			{listHref}
			{oncreated}
			{ondeleted}
		/>
	{/snippet}
</Story>

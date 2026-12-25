<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, fn, userEvent, waitFor, within } from 'storybook/test';
	import { fakeAdminTeam } from '#lib/api/fake/admin-team-fake.js';
	import {
		fakeConsoleAgents,
		sampleAgentGrant,
		type FakeConsoleAgentsOptions
	} from '#lib/api/fake/console-agents-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { waitForSettledToasts } from '#lib/ui/stories/toast-settled.js';
	import Toaster from '#lib/ui/toast/Toaster.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import { consoleAgentsAccess } from './console-agents-model';
	import ConsoleAgentsPage from './ConsoleAgentsPage.svelte';
	import GrantPage from './GrantPage.svelte';

	const { Story } = defineMeta({
		title: 'Pages/Platform/Console agents',
		component: ConsoleAgentsPage,
		tags: ['autodocs'],
		parameters: {
			layout: 'fullscreen',
			docs: {
				description: {
					component:
						'Platform → Administrators → Console agents (`/admin/platform/admins/agents`): AI agents that use the Admin API on an administrator’s behalf. "Agents" lists their grants (`/api/admin/agent-grants`), filtered by status; a row opens the grant with its facts, permissions, history, and suspend, resume and revoke. The API revokes active grants only. "Settings" (`/api/admin/settings/agent`) switches the feature and sets its limits with the save bar; the fields it does not show are sent back as read. Reading needs `admin:agent_grants:read` / `admin:agent_settings:read`, suspending and resuming `admin:agent_grants:write`, revoking `…:revoke` as well, saving `admin:agent_settings:write`.'
				}
			}
		}
	});

	const as = (...permissions: string[]) =>
		consoleAgentsAccess({ platform: true, roles: [], permissions });
	const all = as(
		'admin:agent_grants:*',
		'admin:agent_settings:*',
		'admin:admin_users:read',
		'admin:approvals:read'
	);
	const readOnly = as('admin:agent_grants:read', 'admin:agent_settings:read');
	const onopen = fn();
	const elevationsHref = '#elevations';

	const field = (canvas: ReturnType<typeof within>, name: string) =>
		canvas.findByRole('textbox', { name: new RegExp(`^${name}`) });
	const retype = async (box: HTMLElement, text: string) => {
		await userEvent.clear(box);
		await userEvent.type(box, text);
	};
	const saveButton = (canvas: ReturnType<typeof within>) =>
		canvas.findByRole('button', { name: t('common.save') });
</script>

{#snippet list(
	options: FakeConsoleAgentsOptions = {},
	tab: 'grants' | 'settings' = 'grants',
	access = all
)}
	<Toaster />
	<ConsoleAgentsPage
		client={fakeConsoleAgents(options)}
		admins={fakeAdminTeam()}
		{access}
		{tab}
		{onopen}
		{elevationsHref}
	/>
{/snippet}

{#snippet detail(grantId: string, options: FakeConsoleAgentsOptions = {}, access = all)}
	<Toaster />
	<GrantPage
		client={fakeConsoleAgents(options)}
		admins={fakeAdminTeam()}
		{grantId}
		{access}
		listHref="#agents"
		{elevationsHref}
	/>
{/snippet}

<Story
	name="Agents"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText('ops-assistant');
		await canvas.findAllByText('Aiko Sato');
		await expect(canvas.getByText(t('cag.status.expired'))).toBeVisible();
		await userEvent.click(
			canvas.getByRole('button', { name: t('cag.list.open', { name: 'ops-assistant' }) })
		);
		await expect(onopen).toHaveBeenCalledWith('agr_ops');
	}}
>
	{#snippet template()}{@render list({ delay: 100 })}{/snippet}
</Story>

<Story
	name="Filtered by status"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText('ops-assistant');
		await userEvent.selectOptions(
			canvas.getByRole('combobox', { name: t('cag.col.status') }),
			'suspended'
		);
		await canvas.findByText('audit-helper');
		await waitFor(() => expect(canvas.queryByText('ops-assistant')).toBeNull());
	}}
>
	{#snippet template()}{@render list()}{/snippet}
</Story>

<Story
	name="No agents"
	play={async ({ canvasElement }) => {
		await within(canvasElement).findByText(t('cag.list.empty'));
	}}
>
	{#snippet template()}{@render list({ grants: [] })}{/snippet}
</Story>

<Story
	name="List failed"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('cag.list.failed'));
		await expect(canvas.getByRole('button', { name: t('common.retry') })).toBeVisible();
	}}
>
	{#snippet template()}{@render list({ failOn: { listGrants: 500 } })}{/snippet}
</Story>

<Story
	name="Settings"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		toast.dismissAll();
		await userEvent.click(await canvas.findByRole('switch', { name: t('cag.set.enabled') }));
		await userEvent.click(await saveButton(canvas));
		await within(canvasElement.ownerDocument.body).findByText(t('cag.toast.saved'));
		await expect(canvas.getByRole('switch', { name: t('cag.set.enabled') })).not.toBeChecked();
		await waitForSettledToasts();
	}}
>
	{#snippet template()}{@render list({}, 'settings')}{/snippet}
</Story>

<Story
	name="Settings over a limit"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await retype(await field(canvas, t('cag.set.requestRateLimitPerMinute')), '20');
		await canvas.findByText(t('cag.set.overRequests'));
	}}
>
	{#snippet template()}{@render list({}, 'settings')}{/snippet}
</Story>

<Story
	name="Settings changed elsewhere"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await retype(await field(canvas, t('cag.set.maxTokenTtlSeconds')), '600');
		await userEvent.click(await saveButton(canvas));
		await canvas.findByText(t('cag.set.changedElsewhere'));
	}}
>
	{#snippet template()}{@render list({ settingsChangeElsewhere: true }, 'settings')}{/snippet}
</Story>

<Story
	name="Leaving unsaved settings"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await userEvent.click(await canvas.findByRole('switch', { name: t('cag.set.enabled') }));
		await userEvent.click(canvas.getByRole('tab', { name: t('cag.tab.grants') }));
		const dialog = await canvas.findByRole('dialog');
		await userEvent.click(within(dialog).getByRole('button', { name: t('unsaved.leave') }));
		await canvas.findByText('ops-assistant');
	}}
>
	{#snippet template()}{@render list({}, 'settings')}{/snippet}
</Story>

<Story
	name="Settings to read only"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('settings.readOnly.title'));
		await expect(canvas.getByRole('switch', { name: t('cag.set.enabled') })).toBeDisabled();
	}}
>
	{#snippet template()}{@render list({}, 'settings', readOnly)}{/snippet}
</Story>

<Story
	name="No access"
	play={async ({ canvasElement }) => {
		await within(canvasElement).findByText(t('access.none.title'));
	}}
>
	{#snippet template()}{@render list({}, 'grants', as())}{/snippet}
</Story>

<Story
	name="A grant"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByRole('heading', { name: 'ops-assistant' });
		await canvas.findByText('admin:clients:read');
		await canvas.findByText(t('cag.action.agent.grant.created'));
		await expect(canvas.getByRole('button', { name: t('cag.suspend') })).toBeVisible();
		await expect(canvas.getByRole('button', { name: t('cag.revoke') })).toBeVisible();
	}}
>
	{#snippet template()}{@render detail('agr_ops', { delay: 100 })}{/snippet}
</Story>

<Story
	name="Waiting for consent"
	play={async ({ canvasElement }) => {
		await within(canvasElement).findByText(t('cag.d.consentNeeded'));
	}}
>
	{#snippet template()}
		{@render detail('agr_ops', { grants: [sampleAgentGrant({ consentCurrent: false })] })}
	{/snippet}
</Story>

<Story
	name="Suspend"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		toast.dismissAll();
		await userEvent.click(await canvas.findByRole('button', { name: t('cag.suspend') }));
		const dialog = await canvas.findByRole('dialog');
		await userEvent.click(within(dialog).getByRole('button', { name: t('cag.suspend') }));
		await canvas.findByText(t('cag.d.suspendedNote'));
		await canvas.findByText(t('cag.revoke.suspended'));
		await expect(canvas.queryByRole('button', { name: t('cag.revoke') })).toBeNull();
		await waitForSettledToasts();
	}}
>
	{#snippet template()}{@render detail('agr_ops')}{/snippet}
</Story>

<Story
	name="Resume while agents are off"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		toast.dismissAll();
		await userEvent.click(await canvas.findByRole('button', { name: t('cag.resume') }));
		const dialog = await canvas.findByRole('dialog');
		await userEvent.click(within(dialog).getByRole('button', { name: t('cag.resume') }));
		await within(canvasElement.ownerDocument.body).findByText(t('cag.error.off'));
		await waitForSettledToasts();
	}}
>
	{#snippet template()}{@render detail('agr_audit', { settings: { enabled: false } })}{/snippet}
</Story>

<Story
	name="Revoke"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		toast.dismissAll();
		await userEvent.click(await canvas.findByRole('button', { name: t('cag.revoke') }));
		const dialog = await canvas.findByRole('dialog');
		await within(dialog).findByText(t('cag.revoke.confirmBody'));
		await userEvent.click(within(dialog).getByRole('button', { name: t('cag.revoke') }));
		await canvas.findByText(t('cag.d.revokedBy'));
		await expect(canvas.queryByRole('button', { name: t('cag.suspend') })).toBeNull();
		await waitForSettledToasts();
	}}
>
	{#snippet template()}{@render detail('agr_ops')}{/snippet}
</Story>

<Story
	name="A grant to read only"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByRole('heading', { name: 'ops-assistant' });
		// Without the right to read administrators they are shown by ID.
		await canvas.findAllByText('adm_1');
		for (const label of [t('cag.suspend'), t('cag.revoke')]) {
			await expect(canvas.queryByRole('button', { name: label })).toBeNull();
		}
	}}
>
	{#snippet template()}{@render detail('agr_ops', {}, readOnly)}{/snippet}
</Story>

<Story
	name="Grant not found"
	play={async ({ canvasElement }) => {
		await within(canvasElement).findByText(t('cag.d.notFound'));
	}}
>
	{#snippet template()}{@render detail('agr_none')}{/snippet}
</Story>

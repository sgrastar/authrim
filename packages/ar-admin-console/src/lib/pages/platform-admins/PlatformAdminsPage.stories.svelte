<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, fn, waitFor, within } from 'storybook/test';
	import { persona } from '#lib/access/personas.js';
	import type { RoleAssignment } from '#lib/api/admin-roles.js';
	import { fakeAdminRoles } from '#lib/api/fake/admin-roles-fake.js';
	import { fakeAdminTeam, type FakeAdminTeamOptions } from '#lib/api/fake/admin-team-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import AdminDetailPage from '#lib/pages/team/AdminDetailPage.svelte';
	import InvitePage from '#lib/pages/team/InvitePage.svelte';
	import { waitForSettledToasts } from '#lib/ui/stories/toast-settled.js';
	import Toaster from '#lib/ui/toast/Toaster.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import PlatformAdminsPage from './PlatformAdminsPage.svelte';
	import { platformAdminsAccess } from './platform-admin-model';
	import { platformAssignments, platformHoldingsOfAdmins } from './platform-admin-samples';
	import { platformAdminTeam } from './platform-admin-team';

	const { Story } = defineMeta({
		component: PlatformAdminsPage,
		tags: ['autodocs'],
		parameters: {
			layout: 'fullscreen',
			docs: {
				description: {
					component:
						'Platform → Administrators → Administrator users (`/admin/platform/admins/users`): the administrators who hold a role for every tenant (a global assignment). They are ordinary administrators of the deployment’s default tenant, so the page works on that tenant whichever one is selected, and reuses the team pages: the list with their roles, one administrator’s page (`…/users/<id>`) and the invitation (`…/users/invite`), where a role is always for every tenant. Suspending, deleting and taking the role from the last platform administrator are not offered. For administrators with a global assignment who can read administrators and roles; giving a role also needs `*`.'
				}
			}
		}
	});

	const access = platformAdminsAccess(persona('platform').access);
	const onopen = fn();
	const onsent = fn();
	const ondeleted = fn();
	const tenantHref = (id: string) => `#tenant-${id}`;

	const team = (
		options: FakeAdminTeamOptions = {},
		assignments: Record<string, RoleAssignment[]> = platformAssignments()
	) =>
		platformAdminTeam(
			fakeAdminTeam({ holdings: platformHoldingsOfAdmins(), ...options }),
			fakeAdminRoles({ assignments })
		);
	/** The Invite story's, so that it can look at what was sent. */
	const inviting = team();
	/** Aiko Sato is the only super administrator left. */
	const onlyOne = (): Record<string, RoleAssignment[]> => {
		const assignments = platformAssignments();
		assignments.role_ar_super_admin.splice(1);
		return assignments;
	};
</script>

<!-- The other administrators of the default tenant are left out. -->
<Story
	name="Administrators"
	play={async ({ canvas, userEvent }) => {
		await canvas.findByText('Super Administrator, Viewer');
		await expect(canvas.queryByText('Mina Kato')).toBeNull();
		await expect(canvas.getByRole('link', { name: t('tm.invite') })).toBeVisible();
		await userEvent.click(
			canvas.getByRole('button', { name: t('tm.list.open', { name: 'Ken Ito' }) })
		);
		await expect(onopen).toHaveBeenCalledWith('adm_2');
	}}
>
	{#snippet template()}
		<PlatformAdminsPage
			team={team({ delay: 50 })}
			{access}
			elsewhere={[]}
			inviteHref="#invite"
			{onopen}
			{tenantHref}
		/>
	{/snippet}
</Story>

<!-- The last one has no menu: there is nothing to do to them from the list. -->
<Story
	name="Last platform administrator"
	play={async ({ canvas }) => {
		await canvas.findByRole('button', {
			name: t('tm.admins.col.actions', { name: 'Ken Ito' })
		});
		await expect(
			canvas.queryByRole('button', { name: t('tm.admins.col.actions', { name: 'Aiko Sato' }) })
		).toBeNull();
	}}
>
	{#snippet template()}
		<PlatformAdminsPage
			team={team({}, onlyOne())}
			{access}
			elsewhere={[]}
			inviteHref="#invite"
			{onopen}
			{tenantHref}
		/>
	{/snippet}
</Story>

<!-- Only the invitations for every tenant. -->
<Story
	name="Invitations"
	play={async ({ canvas }) => {
		await canvas.findByText('platform.ops@example.com');
		await expect(canvas.queryByText('Riku Abe')).toBeNull();
	}}
>
	{#snippet template()}
		<PlatformAdminsPage
			team={team()}
			{access}
			elsewhere={[]}
			inviteHref="#invite"
			{onopen}
			{tenantHref}
			initialTab="invitations"
		/>
	{/snippet}
</Story>

<!-- Older platform administrators who belong to another tenant are named, not changed here. -->
<Story
	name="Some belong to another tenant"
	play={async ({ canvas }) => {
		await canvas.findByText('legacy.admin@example.com');
		await expect(canvas.getByRole('link', { name: 'globex' })).toBeInTheDocument();
	}}
>
	{#snippet template()}
		<PlatformAdminsPage
			team={team()}
			{access}
			elsewhere={[{ id: 'adm_9', email: 'legacy.admin@example.com', tenant_id: 'globex' }]}
			inviteHref="#invite"
			{onopen}
			{tenantHref}
		/>
	{/snippet}
</Story>

<Story
	name="Nobody found"
	play={async ({ canvas }) => {
		await canvas.findByText(t('tm.admins.empty'));
	}}
>
	{#snippet template()}
		<PlatformAdminsPage
			team={team({ admins: [] })}
			{access}
			elsewhere={[]}
			inviteHref="#invite"
			{onopen}
			{tenantHref}
		/>
	{/snippet}
</Story>

<Story
	name="Cannot load"
	play={async ({ canvas }) => {
		await canvas.findByRole('button', { name: t('common.retry') });
	}}
>
	{#snippet template()}
		<PlatformAdminsPage
			team={team({ failOn: { listAdmins: 500 } })}
			{access}
			elsewhere={[]}
			inviteHref="#invite"
			{onopen}
			{tenantHref}
		/>
	{/snippet}
</Story>

<!-- A role is given for every tenant, with no scope to choose, and never the super administrator. -->
<Story
	name="One administrator: give a role"
	play={async ({ canvas, canvasElement, userEvent }) => {
		const body = within(canvasElement.ownerDocument.body);
		toast.dismissAll();
		await userEvent.click(await canvas.findByRole('button', { name: t('tm.d.grant') }));
		const dialog = within(await body.findByRole('dialog'));
		await expect(dialog.queryByRole('radio')).toBeNull();
		const role = await dialog.findByRole('combobox', { name: new RegExp(t('tm.new.role')) });
		await expect(within(role).queryByText('Super Administrator')).toBeNull();
		await userEvent.selectOptions(role, 'role_ar_support');
		await userEvent.click(dialog.getByRole('button', { name: t('tm.d.grant.submit') }));
		await body.findByText(t('tm.toast.granted', { role: 'Support' }));
		await waitFor(() => expect(canvas.getAllByText(t('tm.d.scope.global'))).toHaveLength(3));
		await waitForSettledToasts();
	}}
>
	{#snippet template()}
		<Toaster />
		<AdminDetailPage
			client={team()}
			adminId="adm_2"
			{access}
			tenantId="acme"
			listHref="#list"
			{ondeleted}
			platform
		/>
	{/snippet}
</Story>

<!-- The step-up the API asks for on taking a role away is cancelled: nothing changes. -->
<Story
	name="One administrator: step-up cancelled"
	play={async ({ canvas, canvasElement, userEvent }) => {
		const body = within(canvasElement.ownerDocument.body);
		toast.dismissAll();
		await userEvent.click(
			await canvas.findByRole('button', {
				name: t('tm.d.roles.col.actions', { name: 'Super Administrator' })
			})
		);
		await userEvent.click(await body.findByRole('menuitem', { name: t('tm.d.action.remove') }));
		const dialog = within(await body.findByRole('dialog'));
		await userEvent.click(dialog.getByRole('button', { name: t('tm.d.action.remove') }));
		await body.findByText(t('tm.error.cancelled'));
		await waitForSettledToasts();
	}}
>
	{#snippet template()}
		<Toaster />
		<AdminDetailPage
			client={team({ cancelStepUp: true })}
			adminId="adm_2"
			{access}
			tenantId="acme"
			listHref="#list"
			{ondeleted}
			platform
		/>
	{/snippet}
</Story>

<!-- No suspending, deleting or taking the role; the page says why. -->
<Story
	name="One administrator: the last one"
	play={async ({ canvas }) => {
		await canvas.findByText(t('pa.last'));
		await expect(canvas.queryByRole('button', { name: t('tm.action.suspend') })).toBeNull();
		await expect(canvas.queryByRole('button', { name: t('tm.d.delete.action') })).toBeNull();
		await expect(
			canvas.queryByRole('button', {
				name: t('tm.d.roles.col.actions', { name: 'Super Administrator' })
			})
		).toBeNull();
	}}
>
	{#snippet template()}
		<AdminDetailPage
			client={team({}, onlyOne())}
			adminId="adm_1"
			{access}
			tenantId="acme"
			listHref="#list"
			{ondeleted}
			platform
		/>
	{/snippet}
</Story>

<!-- For every tenant, with no scope or groups to choose. -->
<Story
	name="Invite"
	play={async ({ canvas, userEvent }) => {
		await canvas.findByText(t('pa.invite.scope'));
		await expect(canvas.queryByRole('radio')).toBeNull();
		await expect(canvas.queryByRole('checkbox', { name: /Operations/ })).toBeNull();
		await userEvent.type(
			canvas.getByLabelText(new RegExp(`^${t('tm.new.email')}`)),
			'second@example.com'
		);
		await userEvent.selectOptions(
			canvas.getByRole('combobox', { name: new RegExp(`^${t('tm.new.role')}`) }),
			'role_ar_super_admin'
		);
		await userEvent.click(canvas.getByRole('button', { name: t('tm.new.submit') }));
		await waitFor(() => expect(onsent).toHaveBeenCalled());
		// This client lists only the invitations for every tenant.
		const sent = await inviting.listInvitations(false);
		await expect(sent.map((invitation) => invitation.email)).toContain('second@example.com');
	}}
>
	{#snippet template()}
		<InvitePage
			client={inviting}
			{access}
			tenantId="acme"
			listHref="#list"
			{onsent}
			zone="utc"
			platform
		/>
	{/snippet}
</Story>

<!-- Without knowing the default tenant there is no form: a role for one tenant is never sent. -->
<Story
	name="Invite: default tenant unknown"
	play={async ({ canvas }) => {
		await canvas.findByText(t('tm.new.loadFailed'));
		await expect(canvas.queryByRole('button', { name: t('tm.new.submit') })).toBeNull();
	}}
>
	{#snippet template()}
		<InvitePage
			client={team({ defaultTenant: null })}
			{access}
			tenantId="acme"
			listHref="#list"
			{onsent}
			platform
		/>
	{/snippet}
</Story>

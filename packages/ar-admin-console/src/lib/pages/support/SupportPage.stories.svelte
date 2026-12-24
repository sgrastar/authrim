<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, fn, within } from 'storybook/test';
	import type { AdminAccess } from '#lib/access/access.js';
	import { persona } from '#lib/access/personas.js';
	import { fakeAdminTeam } from '#lib/api/fake/admin-team-fake.js';
	import { createFakeSettings } from '#lib/api/fake/settings-fake.js';
	import { fakeSupportOps, type FakeSupportOpsOptions } from '#lib/api/fake/support-ops-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { settingText } from '#lib/settings/setting-text.js';
	import SupportPage from './SupportPage.svelte';

	const { Story } = defineMeta({
		title: 'Pages/Users/Support actions',
		component: SupportPage,
		tags: ['autodocs'],
		parameters: {
			layout: 'fullscreen',
			docs: {
				description: {
					component:
						'Users → Support actions (`/admin/users/support`): the bulk actions that need approval (`/api/admin/support-ops/registry`), how many accounts a suspension would reach (`cohorts/preview`), the requests made (`/api/admin/approvals`, support operations only) with each action’s result, then the settings of passkey registration links and approvals. It reads only: requesting, approving and running stay with the Admin API.'
				}
			}
		}
	});

	const onpreview = fn();
	const label = (key: string) => t(settingText(key).label);

	function props(access: AdminAccess, options: FakeSupportOpsOptions = {}) {
		return {
			support: fakeSupportOps(options),
			team: fakeAdminTeam(),
			settings: createFakeSettings({ access: () => access }),
			tenantId: 'acme',
			access
		};
	}
	const tenant = persona('tenant').access;
</script>

<Story name="Loaded" args={props(tenant)} />

<!-- Opening a request shows how far its action got; administrators are named, not repeated. -->
<Story
	name="Open a request"
	args={props(tenant)}
	play={async ({ canvas, userEvent }) => {
		// The request of another feature is not a support operation.
		await canvas.findByText('Trial accounts past their end');
		await expect(canvas.queryByText('Another feature')).toBeNull();
		await userEvent.click(
			canvas.getByRole('button', {
				name: t('sop.requests.open', { reason: 'Trial accounts past their end' })
			})
		);
		await expect(await canvas.findByRole('heading', { name: t('sop.detail.title') })).toBeVisible();
		await expect(await canvas.findByText(t('sop.state.completed'))).toBeVisible();
		await expect(canvas.getByRole('link', { name: 'Aiko Sato' })).toHaveAttribute(
			'href',
			'/admin/settings/team/adm_1'
		);
		await userEvent.click(canvas.getByRole('button', { name: t('common.close') }));
		await expect(canvas.queryByRole('heading', { name: t('sop.detail.title') })).toBeNull();
	}}
/>

<!-- The count comes as a range, and goes away once a condition changes. -->
<Story
	name="Count accounts"
	args={props(tenant, { onpreview })}
	beforeEach={() => {
		onpreview.mockClear();
	}}
	play={async ({ canvas, userEvent }) => {
		const run = await canvas.findByRole('button', { name: t('sop.count.run') });
		await expect(onpreview).not.toHaveBeenCalled();
		await userEvent.selectOptions(canvas.getByLabelText(t('sop.count.email')), 'no');
		await userEvent.click(run);
		await expect(
			await canvas.findAllByText(t('sop.accountsRange', { from: 1280, to: 1289 }))
		).toHaveLength(1);
		await expect(onpreview).toHaveBeenCalledTimes(1);
		await expect(onpreview).toHaveBeenCalledWith('suspend', { emailVerified: false });
		await userEvent.selectOptions(canvas.getByLabelText(t('sop.count.email')), 'yes');
		await expect(canvas.queryByText(t('sop.count.matched'))).toBeNull();
	}}
/>

<!-- Few accounts match: the numbers are hidden, not shown as zero. -->
<Story
	name="Count hidden"
	args={props(tenant, { count: () => ({ matched: 4, blocked: 0 }) })}
	play={async ({ canvas, userEvent }) => {
		await userEvent.click(await canvas.findByRole('button', { name: t('sop.count.run') }));
		const result = within((await canvas.findByText(t('sop.count.matched'))).closest('dl')!);
		await expect(result.getAllByText(t('sop.hidden'))).toHaveLength(2);
	}}
/>

<Story
	name="Count failed"
	args={props(tenant, { failOn: { preview: 409 } })}
	play={async ({ canvas, userEvent }) => {
		await userEvent.click(await canvas.findByRole('button', { name: t('sop.count.run') }));
		await expect(await canvas.findByText(t('sop.count.unverified'))).toBeVisible();
	}}
/>

<Story
	name="No requests"
	args={props(tenant, { rows: [] })}
	play={async ({ canvas }) => {
		await expect(await canvas.findByText(t('sop.requests.empty'))).toBeVisible();
	}}
/>

<Story
	name="Loading"
	args={props(tenant, { hang: ['registry', 'requests'] })}
	play={async ({ canvas }) => {
		await expect((await canvas.findAllByText(t('common.loading'))).length).toBeGreaterThan(1);
	}}
/>

<Story
	name="Load failed"
	args={props(tenant, { failOn: { registry: 500, requests: 500 } })}
	play={async ({ canvas }) => {
		await expect(await canvas.findAllByRole('button', { name: t('load.retry') })).toHaveLength(2);
		// The settings do not depend on the actions.
		await canvas.findByText(t('set.section.supportApprovals'));
	}}
/>

<!-- The support role: counts and reads requests, with IDs for administrators it may not read. -->
<Story
	name="Support role"
	args={props(persona('support').access)}
	play={async ({ canvas }) => {
		await canvas.findByRole('button', { name: t('sop.count.run') });
		await expect((await canvas.findAllByText('adm_3')).length).toBeGreaterThan(0);
	}}
/>

<!-- A viewer sees the actions and requests, but the API does not let them count. -->
<Story
	name="View only"
	args={props(persona('viewer').access)}
	play={async ({ canvas }) => {
		await canvas.findByText('Trial accounts past their end');
		await expect(canvas.queryByRole('button', { name: t('sop.count.run') })).toBeNull();
	}}
/>

<Story
	name="Settings"
	args={props(tenant)}
	play={async ({ canvas }) => {
		await canvas.findByText(t('set.section.passkeyLinks'));
		await expect(
			(await canvas.findAllByText(label('credential-enrolment.link_ttl_seconds'))).length
		).toBeGreaterThan(0);
		await expect(canvas.getAllByText(label('support_ops.duty_separation')).length).toBeGreaterThan(
			0
		);
	}}
/>

<Story
	name="No access"
	args={props({ platform: false, roles: ['custom_none'], permissions: [] })}
	play={async ({ canvas }) => {
		await expect(await canvas.findByText(t('access.none.title'))).toBeVisible();
		await expect(canvas.queryByText(t('sop.actions.title'))).toBeNull();
	}}
/>

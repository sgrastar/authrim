<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, spyOn, waitFor, within } from 'storybook/test';
	import { persona } from '#lib/access/personas.js';
	import { createFakeSettings } from '#lib/api/fake/settings-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { settingText } from '#lib/settings/setting-text.js';
	import AllSettingsPage from './AllSettingsPage.svelte';

	const { Story } = defineMeta({
		title: 'Pages/Settings/Behavior',
		component: AllSettingsPage,
		tags: ['autodocs'],
		parameters: {
			layout: 'fullscreen',
			docs: {
				description: {
					component:
						'Settings → Behavior (`/admin/settings/tenant-config`): every setting of the tenant, grouped by the page it belongs to, with a search. A setting with a page of its own is shown with the way there; the others are changed here.'
				}
			}
		},
		args: { tenantId: 'acme' }
	});

	const who = (id: Parameters<typeof persona>[0]) => persona(id).access;
	const label = (key: string) => t(settingText(key).label);

	/** The box that gives a setting its own value here, then the field it enables. */
	const own = (key: string) => ({ name: new RegExp(`: ${escaped(label(key))}`) });
	const input = (key: string) => ({ name: new RegExp(`^${escaped(label(key))}`) });
	const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

	const invalidClient = createFakeSettings({
		stored: { 'tenant:acme': { 'device_flow.user_code_length': 9 } }
	});

	/** One value changed here, one that its own page changes. */
	const stored = {
		'tenant:acme': { 'oauth.auth_code_ttl': 120, 'oauth.access_token_expiry': 1800 }
	};
</script>

<!-- Every group is closed at first; the count says how much there is. -->
<Story
	name="Loaded"
	args={{ client: createFakeSettings({ stored }), access: who('platform') }}
	play={async ({ canvas, userEvent }) => {
		await canvas.findByRole('heading', { name: t('nav.set.tenantConfig') });
		await expect(canvas.queryByText(label('oauth.auth_code_ttl'))).toBeNull();
		await userEvent.click(canvas.getByText(t('nav.set.compliance')));
		await waitFor(() =>
			expect(canvas.getAllByText(label('tenant.audit_profile_id'))[0]).toBeVisible()
		);
	}}
/>

<!-- A search opens the groups it finds; the setting found is changed and saved in place. -->
<Story
	name="Search and change"
	args={{ client: createFakeSettings({ stored }), access: who('platform') }}
	play={async ({ canvas, userEvent }) => {
		await userEvent.type(
			await canvas.findByRole('searchbox', { name: t('allset.search') }),
			'device_flow.user_code_length'
		);
		await userEvent.click(await canvas.findByRole('checkbox', own('device_flow.user_code_length')));
		const field = canvas.getByRole('textbox', input('device_flow.user_code_length'));
		await userEvent.clear(field);
		await userEvent.type(field, '9');
		await userEvent.tab();
		await userEvent.click(await canvas.findByRole('button', { name: t('common.save') }));
		await waitFor(() =>
			expect(canvas.queryByRole('button', { name: t('common.save') })).toBeNull()
		);
		await expect(canvas.getByRole('textbox', input('device_flow.user_code_length'))).toHaveValue(
			'9'
		);
	}}
/>

<!-- Only the tenant's own values: one changed here, one that its page changes, with a link. -->
<Story
	name="Only for this tenant"
	args={{ client: createFakeSettings({ stored }), access: who('platform') }}
	play={async ({ canvas, userEvent }) => {
		await userEvent.click(await canvas.findByRole('checkbox', { name: t('allset.tenantOnly') }));
		await canvas.findAllByText(label('oauth.auth_code_ttl'));
		await canvas.findAllByText(label('oauth.access_token_expiry'));
		await expect(canvas.queryByRole('checkbox', own('oauth.access_token_expiry'))).toBeNull();
		await expect(
			canvas
				.getAllByRole('link', { name: /./ })
				.some((link) => link.getAttribute('href')?.startsWith('/admin/authentication/'))
		).toBe(true);
	}}
/>

<!-- A change stays in view when the filter no longer matches it, so Save never sends it unseen. -->
<Story
	name="Unsaved change kept in view"
	args={{ client: createFakeSettings(), access: who('platform') }}
	play={async ({ canvas, userEvent }) => {
		const search = await canvas.findByRole('searchbox', { name: t('allset.search') });
		await userEvent.type(search, 'device_flow.user_code_length');
		await userEvent.click(await canvas.findByRole('checkbox', own('device_flow.user_code_length')));
		const field = canvas.getByRole('textbox', input('device_flow.user_code_length'));
		await userEvent.clear(field);
		await userEvent.type(field, '9');
		await userEvent.tab();
		await userEvent.clear(search);
		await userEvent.type(search, 'max_codes_per_user');
		await canvas.findByRole('checkbox', own('oauth.max_codes_per_user'));
		await expect(canvas.getByRole('textbox', input('device_flow.user_code_length'))).toHaveValue(
			'9'
		);
	}}
/>

<!-- Text that does not fit stays too: a search or its box's heading never hides it, and Save stops on it. -->
<Story
	name="Invalid value kept in view"
	args={{ client: invalidClient, access: who('platform') }}
	play={async ({ canvas, userEvent }) => {
		const patch = spyOn(invalidClient, 'patch');
		const search = await canvas.findByRole('searchbox', { name: t('allset.search') });
		await userEvent.type(search, 'device_flow.user_code_length');
		const field = await canvas.findByRole('textbox', input('device_flow.user_code_length'));
		await userEvent.clear(field);
		await userEvent.type(field, '999');
		await userEvent.clear(search);
		await userEvent.type(search, 'max_codes_per_user');
		const other = await canvas.findByRole('checkbox', own('oauth.max_codes_per_user'));
		await expect(field).toBeVisible();
		await expect(field).toHaveValue('999');

		await userEvent.click(field.closest('details')!.querySelector('summary')!);
		await expect(field).toHaveFocus();
		await expect(field).toBeVisible();

		await userEvent.click(other);
		await userEvent.click(await canvas.findByRole('button', { name: t('common.save') }));
		await waitFor(() => expect(field).toHaveFocus());
		await expect(field).toBeInvalid();
		await expect(patch).not.toHaveBeenCalled();
	}}
/>

<!-- A setting its page shows once it is set: changed here until saved, then on that page. -->
<Story
	name="Moves to its page once set"
	args={{ client: createFakeSettings(), access: who('platform') }}
	play={async ({ canvas, userEvent }) => {
		const key = 'session.backchannel_logout_token_exp';
		await userEvent.type(await canvas.findByRole('searchbox', { name: t('allset.search') }), key);
		await userEvent.click(await canvas.findByRole('checkbox', own(key)));
		await expect(canvas.getByRole('checkbox', own(key))).toBeChecked();
		await userEvent.click(await canvas.findByRole('button', { name: t('common.save') }));
		await waitFor(() => expect(canvas.queryByRole('checkbox', own(key))).toBeNull());
		await expect(canvas.getByText(label(key))).toBeVisible();
		await expect(
			canvas.getByRole('link', { name: t('allset.open', { page: t('nav.auth.logout') }) })
		).toHaveAttribute('href', '/admin/authentication/logout');
	}}
/>

<!-- Nothing matches the search; clearing it brings every group back. -->
<Story
	name="Empty"
	args={{ client: createFakeSettings(), access: who('platform') }}
	play={async ({ canvas, userEvent }) => {
		await userEvent.type(
			await canvas.findByRole('searchbox', { name: t('allset.search') }),
			'no such setting'
		);
		await canvas.findByText(t('allset.empty.title'));
		await userEvent.click(canvas.getByRole('button', { name: t('filter.clearAll') }));
		await canvas.findByText(t('nav.auth.logout'));
	}}
/>

<!-- A tenant administrator does not see the platform's settings. -->
<Story
	name="Tenant administrator"
	args={{
		client: createFakeSettings({ access: () => who('tenant') }),
		access: who('tenant')
	}}
	play={async ({ canvas, userEvent }) => {
		await userEvent.type(
			await canvas.findByRole('searchbox', { name: t('allset.search') }),
			'rate_limit'
		);
		await canvas.findAllByText(label('rate_limit.email_max_requests'));
		await expect(canvas.queryByText(t('allset.part.platform'))).toBeNull();
	}}
/>

<!-- Someone who may only look sees values, without fields. -->
<Story
	name="View only"
	args={{
		client: createFakeSettings({ stored, access: () => who('viewer') }),
		access: who('viewer')
	}}
	play={async ({ canvas, userEvent }) => {
		await userEvent.type(
			await canvas.findByRole('searchbox', { name: t('allset.search') }),
			'auth_code_ttl'
		);
		await canvas.findAllByText(label('oauth.auth_code_ttl'));
		await expect(canvas.queryByRole('checkbox', own('oauth.auth_code_ttl'))).toBeNull();
	}}
/>

<!-- An admin without any settings permission is told so. -->
<Story
	name="No access"
	args={{
		client: createFakeSettings({ access: () => who('support') }),
		access: who('support')
	}}
	play={async ({ canvas }) => {
		await canvas.findByText(t('access.none.title'));
	}}
/>

<!-- The settings are being read. -->
<Story
	name="Loading"
	args={{ client: createFakeSettings({ failGet: 'hang' }), access: who('platform') }}
/>

<!-- The settings could not be read; the page offers to try again. -->
<Story
	name="Error"
	exportName="ErrorState"
	args={{ client: createFakeSettings({ failGet: 'error' }), access: who('platform') }}
	play={async ({ canvasElement }) => {
		await within(canvasElement).findByRole('button', { name: t('load.retry') });
	}}
/>

<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, userEvent, waitFor, within } from 'storybook/test';
	import { credentialIssuanceAccess } from '#lib/access/access.js';
	import { fakeCredentialIssuance } from '#lib/api/fake/credential-issuance-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { waitForSettledToasts } from '#lib/ui/stories/toast-settled.js';
	import Toaster from '#lib/ui/toast/Toaster.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import CredentialIssuancePage from './CredentialIssuancePage.svelte';

	const { Story } = defineMeta({
		title: 'Pages/Settings/Credential issuance',
		component: CredentialIssuancePage,
		tags: ['autodocs'],
		parameters: {
			layout: 'fullscreen',
			docs: {
				description: {
					component:
						'Settings → Credential issuance (`/admin/settings/credential-issuance`, `/api/admin/credential-issuance/…`). Three cards that load and save on their own. **Issuance to end users**: the switch, the roles that may be issued (none chosen means every eligible user), the weakest key storage a wallet may use, and a warning while the tenant’s FAPI setting (`security.fapi_enabled`, read from the Settings API) is on, because wallet authentication is refused then; if that setting cannot be read the page shows the same guidance without claiming either way. Saving sends the revision it was loaded at and takes an L2 step-up; a 409 reloads the setting and says another administrator saved first. Switching issuance off revokes every end-user credential of the tenant, so that save is confirmed first. **Pre-authorized issuance**: off by default, not HAIP. **Revoke by wallet type**: choose a wallet (with its credential count), confirm the count in a dialog that says it cannot be undone, then the page says the revocation is queued (a worker runs about every 5 minutes). Without `admin:settings:write` everything is read-only.'
				}
			}
		}
	});

	const everything = credentialIssuanceAccess({
		platform: false,
		roles: [],
		permissions: ['admin:settings:*', 'admin:roles:read']
	});
	const noRolesRead = credentialIssuanceAccess({
		platform: false,
		roles: [],
		permissions: ['admin:settings:*']
	});
	const readOnly = credentialIssuanceAccess({
		platform: false,
		roles: [],
		permissions: ['admin:settings:read', 'admin:roles:read']
	});

	const roles = async () => [
		{ id: 'role-verified', name: 'Verified member' },
		{ id: 'role-staff', name: 'Staff' }
	];
	const fapiOff = async () => false;
	const fapiOn = async () => true;
	const fapiUnknown = async () => null;

	const enabledSetting = {
		revision: 3,
		enabled: true,
		allowedRoles: [{ id: 'role-staff', name: 'Staff' }],
		minimumKeyStorage: 'iso_18045_moderate' as const,
		updatedAt: 1_797_000_000
	};
</script>

<Story
	name="Not saved yet"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('ci.unset'));
		await expect(canvas.getByRole('switch', { name: t('ci.eu.enable.label') })).not.toBeChecked();
		await expect(
			await canvas.findByRole('switch', { name: t('ci.pre.enable.label') })
		).not.toBeChecked();
		// No role chosen: the hint says every eligible user is covered.
		await expect(canvas.getByText(t('ci.eu.roles.hint'))).toBeVisible();
		await expect(canvas.getByRole('combobox', { name: t('ci.eu.storage.label') })).toHaveValue(
			'iso_18045_high'
		);
	}}
>
	{#snippet template()}
		<CredentialIssuancePage
			client={fakeCredentialIssuance({ delay: 50 })}
			access={everything}
			listRoles={roles}
			readFapi={fapiOff}
		/>
	{/snippet}
</Story>

<Story
	name="Turn on for a role"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		toast.dismissAll();
		await canvas.findByText(t('ci.unset'));
		await userEvent.click(canvas.getByRole('switch', { name: t('ci.eu.enable.label') }));
		await userEvent.click(canvas.getByRole('combobox', { name: t('ci.eu.roles.label') }));
		await userEvent.click(await canvas.findByRole('option', { name: /Verified member/ }));
		await userEvent.selectOptions(
			canvas.getByRole('combobox', { name: t('ci.eu.storage.label') }),
			'iso_18045_moderate'
		);
		const [save] = canvas.getAllByRole('button', { name: t('common.save') });
		await userEvent.click(save);
		await canvas.findByText(t('ci.saved'));
		await waitFor(() => expect(canvas.queryByText(t('ci.unset'))).toBeNull());
		await waitForSettledToasts();
	}}
>
	{#snippet template()}
		<Toaster />
		<CredentialIssuancePage
			client={fakeCredentialIssuance()}
			access={everything}
			listRoles={roles}
			readFapi={fapiOff}
		/>
	{/snippet}
</Story>

<Story
	name="Turning off asks first"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const body = within(canvasElement.ownerDocument.body);
		toast.dismissAll();
		const toggle = await canvas.findByRole(
			'switch',
			{ name: t('ci.eu.enable.label') },
			{ timeout: 5000 }
		);
		await waitFor(() => expect(toggle).toBeChecked());
		await userEvent.click(toggle);
		await userEvent.click(canvas.getAllByRole('button', { name: t('common.save') })[0]);
		// Held: nothing is saved until the administrator confirms.
		await body.findByText(t('ci.disable.title'));
		await expect(body.getByText(t('ci.disable.body'))).toBeVisible();
		await userEvent.click(body.getByRole('button', { name: t('ci.disable.confirm') }));
		await canvas.findByText(t('ci.saved'));
		await waitFor(() =>
			expect(canvas.getByRole('switch', { name: t('ci.eu.enable.label') })).not.toBeChecked()
		);
		await waitForSettledToasts();
	}}
>
	{#snippet template()}
		<Toaster />
		<CredentialIssuancePage
			client={fakeCredentialIssuance({ endUser: enabledSetting })}
			access={everything}
			listRoles={roles}
			readFapi={fapiOff}
		/>
	{/snippet}
</Story>

<Story
	name="Setting cannot be read"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('ci.unreadable.title'));
		await expect(canvas.getByText(t('ci.unreadable.body'))).toBeVisible();
		// No editing while the setting is unreadable.
		await expect(canvas.queryByRole('switch', { name: t('ci.eu.enable.label') })).toBeNull();
	}}
>
	{#snippet template()}
		<CredentialIssuancePage
			client={fakeCredentialIssuance({ unreadable: true })}
			access={everything}
			listRoles={roles}
			readFapi={fapiOff}
		/>
	{/snippet}
</Story>

<Story
	name="FAPI setting is on"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('ci.fapi.on.title'));
		await expect(canvas.getByText(t('ci.fapi.on.body'))).toBeVisible();
	}}
>
	{#snippet template()}
		<CredentialIssuancePage
			client={fakeCredentialIssuance({ endUser: enabledSetting })}
			access={everything}
			listRoles={roles}
			readFapi={fapiOn}
		/>
	{/snippet}
</Story>

<Story
	name="FAPI setting unknown"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('ci.fapi.unknown'));
		await expect(canvas.queryByText(t('ci.fapi.on.title'))).toBeNull();
	}}
>
	{#snippet template()}
		<CredentialIssuancePage
			client={fakeCredentialIssuance({ endUser: enabledSetting })}
			access={everything}
			listRoles={roles}
			readFapi={fapiUnknown}
		/>
	{/snippet}
</Story>

<Story
	name="Another administrator saved first"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('ci.unset'));
		await userEvent.click(canvas.getByRole('switch', { name: t('ci.eu.enable.label') }));
		await userEvent.click(canvas.getAllByRole('button', { name: t('common.save') })[0]);
		await canvas.findByText(t('ci.err.conflict'));
		// Reloaded: the form shows what is stored now, and the save can be made again.
		await expect(canvas.getByRole('switch', { name: t('ci.eu.enable.label') })).not.toBeChecked();
	}}
>
	{#snippet template()}
		<CredentialIssuancePage
			client={fakeCredentialIssuance({ othersSaveFirst: true })}
			access={everything}
			listRoles={roles}
			readFapi={fapiOff}
		/>
	{/snippet}
</Story>

<Story
	name="Read only"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('ci.readOnly'));
		await expect(canvas.getByRole('switch', { name: t('ci.eu.enable.label') })).toBeDisabled();
		await expect(canvas.getByRole('switch', { name: t('ci.pre.enable.label') })).toBeDisabled();
		await expect(canvas.queryByRole('button', { name: t('common.save') })).toBeNull();
		await expect(canvas.queryByRole('button', { name: t('ci.rv.button') })).toBeNull();
	}}
>
	{#snippet template()}
		<CredentialIssuancePage
			client={fakeCredentialIssuance({ endUser: enabledSetting })}
			access={readOnly}
			listRoles={roles}
			readFapi={fapiOff}
		/>
	{/snippet}
</Story>

<Story
	name="Turn on pre-authorized"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		toast.dismissAll();
		const toggle = await canvas.findByRole('switch', { name: t('ci.pre.enable.label') });
		await expect(canvas.getByText(t('ci.pre.enable.desc'))).toBeVisible();
		await userEvent.click(toggle);
		const saves = canvas.getAllByRole('button', { name: t('common.save') });
		await userEvent.click(saves[saves.length - 1]);
		await canvas.findByText(t('ci.saved'));
		await expect(toggle).toBeChecked();
		await waitForSettledToasts();
	}}
>
	{#snippet template()}
		<Toaster />
		<CredentialIssuancePage
			client={fakeCredentialIssuance()}
			access={everything}
			listRoles={roles}
			readFapi={fapiOff}
		/>
	{/snippet}
</Story>

<Story
	name="Revoke by wallet type"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const body = within(canvasElement.ownerDocument.body);
		const select = await canvas.findByRole('combobox', { name: t('ci.rv.wallet.label') });
		const revoke = canvas.getByRole('button', { name: t('ci.rv.button') });
		await expect(revoke).toBeDisabled();
		await userEvent.selectOptions(select, 'wallet.example.jp');
		await userEvent.click(revoke);
		// The dialog names the wallet and the count, and says it cannot be undone.
		await body.findByText(t('ci.rv.confirm.title', { clientId: 'wallet.example.jp' }));
		await expect(body.getByText(t('ci.rv.confirm.body', { count: '128' }))).toBeVisible();
		await userEvent.click(
			body.getByRole('button', { name: t('ci.rv.confirm.button', { count: '128' }) })
		);
		await canvas.findByText(t('ci.rv.queued', { count: '128' }));
	}}
>
	{#snippet template()}
		<CredentialIssuancePage
			client={fakeCredentialIssuance()}
			access={everything}
			listRoles={roles}
			readFapi={fapiOff}
		/>
	{/snippet}
</Story>

<Story
	name="No wallet holds a credential"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('ci.rv.empty'));
		await expect(canvas.queryByRole('button', { name: t('ci.rv.button') })).toBeNull();
	}}
>
	{#snippet template()}
		<CredentialIssuancePage
			client={fakeCredentialIssuance({ wallets: [] })}
			access={everything}
			listRoles={roles}
			readFapi={fapiOff}
		/>
	{/snippet}
</Story>

<Story
	name="Narrowing the roles asks first"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const body = within(canvasElement.ownerDocument.body);
		toast.dismissAll();
		await canvas.findByRole('switch', { name: t('ci.eu.enable.label') }, { timeout: 5000 });
		// Remove the only allowed role: the list stays, but widening needs no question, so first
		// restrict an open setting by adding a role.
		await userEvent.click(canvas.getByRole('combobox', { name: t('ci.eu.roles.label') }));
		await userEvent.click(await canvas.findByRole('option', { name: /Verified member/ }));
		await userEvent.click(canvas.getAllByRole('button', { name: t('common.save') })[0]);
		await body.findByText(t('ci.narrow.title'));
		await expect(body.getByText(t('ci.narrow.body'))).toBeVisible();
		await userEvent.click(body.getByRole('button', { name: t('ci.narrow.confirm') }));
		await canvas.findByText(t('ci.saved'));
		await waitForSettledToasts();
	}}
>
	{#snippet template()}
		<Toaster />
		<CredentialIssuancePage
			client={fakeCredentialIssuance({ endUser: { ...enabledSetting, allowedRoles: [] } })}
			access={everything}
			listRoles={roles}
			readFapi={fapiOff}
		/>
	{/snippet}
</Story>

<Story
	name="Adding a role needs no question"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const body = within(canvasElement.ownerDocument.body);
		toast.dismissAll();
		await canvas.findByRole('switch', { name: t('ci.eu.enable.label') }, { timeout: 5000 });
		await userEvent.click(canvas.getByRole('combobox', { name: t('ci.eu.roles.label') }));
		await userEvent.click(await canvas.findByRole('option', { name: /Verified member/ }));
		await userEvent.click(canvas.getAllByRole('button', { name: t('common.save') })[0]);
		await canvas.findByText(t('ci.saved'));
		await expect(body.queryByText(t('ci.narrow.title'))).toBeNull();
		await waitForSettledToasts();
	}}
>
	{#snippet template()}
		<Toaster />
		<CredentialIssuancePage
			client={fakeCredentialIssuance({ endUser: enabledSetting })}
			access={everything}
			listRoles={roles}
			readFapi={fapiOff}
		/>
	{/snippet}
</Story>

<Story
	name="Saved but not read back, reload works"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('ci.unset'));
		await userEvent.click(canvas.getByRole('switch', { name: t('ci.eu.enable.label') }));
		await userEvent.click(canvas.getAllByRole('button', { name: t('common.save') })[0]);
		await canvas.findByText(t('ci.saved.reloaded'));
		await expect(canvas.getByRole('switch', { name: t('ci.eu.enable.label') })).toBeChecked();
	}}
>
	{#snippet template()}
		<CredentialIssuancePage
			client={fakeCredentialIssuance({ savedUnreadable: true, readableAgain: true })}
			access={everything}
			listRoles={roles}
			readFapi={fapiOff}
		/>
	{/snippet}
</Story>

<Story
	name="Saved but not read back, reload fails"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('ci.unset'));
		await userEvent.click(canvas.getByRole('switch', { name: t('ci.eu.enable.label') }));
		await userEvent.click(canvas.getAllByRole('button', { name: t('common.save') })[0]);
		// No stale form, nothing to save again.
		await canvas.findByText(t('ci.unreadable.title'));
		await expect(canvas.queryByRole('switch', { name: t('ci.eu.enable.label') })).toBeNull();
	}}
>
	{#snippet template()}
		<CredentialIssuancePage
			client={fakeCredentialIssuance({ savedUnreadable: true })}
			access={everything}
			listRoles={roles}
			readFapi={fapiOff}
		/>
	{/snippet}
</Story>

<Story
	name="Turning off pre-authorized asks first"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const body = within(canvasElement.ownerDocument.body);
		toast.dismissAll();
		const toggle = await canvas.findByRole(
			'switch',
			{ name: t('ci.pre.enable.label') },
			{ timeout: 5000 }
		);
		await waitFor(() => expect(toggle).toBeChecked());
		await userEvent.click(toggle);
		const saves = canvas.getAllByRole('button', { name: t('common.save') });
		await userEvent.click(saves[saves.length - 1]);
		await body.findByText(t('ci.pre.off.title'));
		await expect(body.getByText(t('ci.pre.off.body'))).toBeVisible();
		await userEvent.click(body.getByRole('button', { name: t('ci.pre.off.confirm') }));
		await canvas.findByText(t('ci.saved'));
		await waitForSettledToasts();
	}}
>
	{#snippet template()}
		<Toaster />
		<CredentialIssuancePage
			client={fakeCredentialIssuance({ preAuthorized: { revision: 1, enabled: true } })}
			access={everything}
			listRoles={roles}
			readFapi={fapiOff}
		/>
	{/snippet}
</Story>

<Story
	name="Cannot list roles"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('ci.eu.roles.needRead'));
		// The rest of the form stays usable.
		await expect(canvas.getByRole('switch', { name: t('ci.eu.enable.label') })).toBeEnabled();
		// Existing chips can still be removed.
		await userEvent.click(canvas.getByRole('button', { name: /Staff/ }));
		await expect(canvas.queryByRole('button', { name: /Staff/ })).toBeNull();
	}}
>
	{#snippet template()}
		<CredentialIssuancePage
			client={fakeCredentialIssuance({ endUser: enabledSetting })}
			access={noRolesRead}
			listRoles={roles}
			readFapi={fapiOff}
		/>
	{/snippet}
</Story>

<Story
	name="Revocation confirmation expired"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const body = within(canvasElement.ownerDocument.body);
		const select = await canvas.findByRole('combobox', { name: t('ci.rv.wallet.label') });
		await userEvent.selectOptions(select, 'wallet.example.jp');
		await userEvent.click(canvas.getByRole('button', { name: t('ci.rv.button') }));
		await body.findByText(t('ci.rv.confirm.title', { clientId: 'wallet.example.jp' }));
		await userEvent.click(
			body.getByRole('button', { name: t('ci.rv.confirm.button', { count: '128' }) })
		);
		// Refused as expired: the list is read again and the admin confirms again.
		await canvas.findByText(t('ci.rv.err.expired'));
		await expect(canvas.getByRole('combobox', { name: t('ci.rv.wallet.label') })).toHaveValue(
			'wallet.example.jp'
		);
	}}
>
	{#snippet template()}
		<CredentialIssuancePage
			client={fakeCredentialIssuance({ expireBaseTime: true })}
			access={everything}
			listRoles={roles}
			readFapi={fapiOff}
		/>
	{/snippet}
</Story>

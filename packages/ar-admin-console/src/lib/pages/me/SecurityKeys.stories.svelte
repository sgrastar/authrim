<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, userEvent, waitFor, within } from 'storybook/test';
	import { ApiError } from '#lib/api/api-error.js';
	import { createFakeKeyringFactor } from '#lib/api/fake/keyring-factor-fake.js';
	import { createFakeSecondFactors } from '#lib/api/fake/second-factors-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import SecurityKeys from './SecurityKeys.svelte';

	/**
	 * A clock that runs about six hours a second, started when the story mounts, shared by the
	 * fake (its request times) and the page.
	 */
	function fastClock() {
		const started = Date.now();
		return { started, now: () => started + (Date.now() - started) * 20_000 };
	}

	const { Story } = defineMeta({
		title: 'Pages/My account/Security keys',
		component: SecurityKeys,
		tags: ['autodocs'],
		parameters: {
			docs: {
				description: {
					component:
						'My account → Security keys: the step-up second factors confirmed in addition to the passkey before sensitive operations (L2). Only device-bound keys can be registered. The first key needs only a fresh passkey inside the one-time enrollment window; later keys need a step-up receipt, which the client obtains by itself. An admin who lost every key files a recovery request with a new key, or with Keyring (presenting their admin credential): it can be completed 24 hours later, and the admin or another admin of the tenant can cancel it until then.'
				}
			}
		}
	});

	/** A small stand-in for an authenticator's own icon. */
	const ICON =
		'data:image/svg+xml;base64,' +
		btoa(
			'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#2f6fed"/><circle cx="16" cy="16" r="7" fill="#fff"/></svg>'
		);
</script>

<Story
	name="Keys"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText('YubiKey 5C (blue)');
		expect(canvas.getByText('YubiKey 5 NFC (spare)')).toBeTruthy();
	}}
>
	{#snippet template()}
		<SecurityKeys
			client={createFakeSecondFactors({
				keys: [{ label: 'YubiKey 5C (blue)' }, { label: 'YubiKey 5 NFC (spare)' }]
			})}
		/>
	{/snippet}
</Story>

<Story
	name="Security key and Keyring"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText('iPhone (Keyring)');
		expect(canvas.getByText(t('kp.kind.keyring'))).toBeTruthy();
	}}
>
	{#snippet template()}
		<SecurityKeys
			client={createFakeSecondFactors({
				keys: [
					{ label: 'YubiKey 5C (blue)' },
					{ label: 'iPhone (Keyring)', kind: 'keyring_holder_key' }
				]
			})}
			keyring={createFakeKeyringFactor()}
		/>
	{/snippet}
</Story>

<Story
	name="Authenticator icons and Authrim Keyring"
	parameters={{
		docs: {
			description: {
				story:
					'A key made by a known authenticator shows that authenticator’s own icon (found from its AAGUID, display only); a key with no icon keeps the generic one. A Keyring key nobody named is called “Authrim Keyring”, not just “Keyring”.'
			}
		}
	}}
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		// The unnamed Keyring key is named after the app.
		await canvas.findByRole('heading', { name: t('kp.kind.keyring') });
		await canvas.findByText('YubiKey 5C');
		// Exactly the keys that have an icon show one.
		await waitFor(() => expect(canvasElement.querySelectorAll('img').length).toBe(2));
		await expect(canvas.getByRole('button', { name: t('kp.enroll.add') })).toBeVisible();
	}}
>
	{#snippet template()}
		<SecurityKeys
			client={createFakeSecondFactors({
				keys: [
					{
						label: 'YubiKey 5C',
						aaguid: 'cb69481e-8ff7-4039-93ec-0a2729a154a8',
						provider: {
							aaguid: 'cb69481e-8ff7-4039-93ec-0a2729a154a8',
							name: 'YubiKey 5 Series',
							icon_light: ICON,
							icon_dark: ICON,
							known: true
						}
					},
					{
						label: 'Keyring',
						kind: 'keyring_holder_key',
						aaguid: '6f1c5e2a-7b4d-4e8f-9a3c-2d5b8e1f0a47',
						provider: {
							aaguid: '6f1c5e2a-7b4d-4e8f-9a3c-2d5b8e1f0a47',
							name: 'Authrim Keyring',
							icon_light: ICON,
							icon_dark: ICON,
							known: true
						}
					},
					{ label: 'Old key (no icon)' }
				]
			})}
			keyring={createFakeKeyringFactor()}
		/>
	{/snippet}
</Story>

<Story
	name="Authenticator app"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText('Phone (authenticator)');
		expect(canvas.getByText(t('sk.totp.badge'))).toBeTruthy();
		// One authenticator app is kept: it cannot be added twice.
		expect(canvas.queryByRole('button', { name: t('sk.addTotp') })).toBeNull();
	}}
>
	{#snippet template()}
		<SecurityKeys
			client={createFakeSecondFactors({
				totpAllowed: true,
				keys: [{ label: 'YubiKey 5C (blue)' }, { label: 'Phone (authenticator)', kind: 'totp' }]
			})}
		/>
	{/snippet}
</Story>

<Story
	name="Add authenticator app"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const body = within(canvasElement.ownerDocument.body);
		await userEvent.click(await canvas.findByRole('button', { name: t('sk.addTotp') }));
		// A wrong code keeps the dialog open with the reason.
		// The dialog is in the page from the start: wait until it is open before typing.
		const confirm = await body.findByRole('button', { name: t('sk.totp.confirm') });
		const field = body.getByLabelText(t('sk.totp.code'));
		await userEvent.type(field, '000000');
		await userEvent.click(confirm);
		await body.findByText(t('sk.error.totpInvalid'));
		// The right one adds it.
		await userEvent.clear(field);
		await userEvent.type(field, '123456');
		await userEvent.click(await body.findByRole('button', { name: t('sk.totp.confirm') }));
		// The new factor is listed: its name (the default one) and its kind.
		await canvas.findAllByText(t('sk.totp.badge'));
		expect(canvas.queryByRole('button', { name: t('sk.addTotp') })).toBeNull();
	}}
>
	{#snippet template()}
		<SecurityKeys
			client={createFakeSecondFactors({
				totpAllowed: true,
				keys: [{ label: 'YubiKey 5C (blue)' }]
			})}
		/>
	{/snippet}
</Story>

<Story
	name="Authenticator app not allowed"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByRole('button', { name: t('sk.add') });
		// The tenant lists hardware only: nothing offers an authenticator app.
		expect(canvas.queryByRole('button', { name: t('sk.addTotp') })).toBeNull();
	}}
>
	{#snippet template()}
		<SecurityKeys client={createFakeSecondFactors({ keys: [{ label: 'YubiKey 5C (blue)' }] })} />
	{/snippet}
</Story>

<Story
	name="Add Keyring"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await userEvent.click(await canvas.findByRole('button', { name: t('kp.enroll.add') }));
		await within(canvasElement.ownerDocument.body).findByText(t('kp.code.label'));
	}}
>
	{#snippet template()}
		<SecurityKeys
			client={createFakeSecondFactors({ keys: [{ label: 'YubiKey 5C (blue)' }] })}
			keyring={createFakeKeyringFactor({ answerAfterMs: 5_000 })}
		/>
	{/snippet}
</Story>

<Story
	name="One key"
	play={async ({ canvasElement }) => {
		// A single factor: the page suggests registering another one.
		await within(canvasElement).findByText(t('sk.onlyOne.title'));
	}}
>
	{#snippet template()}
		<SecurityKeys client={createFakeSecondFactors({ keys: [{ label: 'YubiKey 5C (blue)' }] })} />
	{/snippet}
</Story>

<Story
	name="Sole administrator"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		// Nobody could cancel a recovery: the page says so instead of offering one.
		await canvas.findByText(t('sk.recovery.soleAdmin'));
		expect(canvas.queryByRole('button', { name: t('kp.recover.add') })).toBeNull();
		expect(canvas.queryByRole('button', { name: t('sk.recover') })).toBeNull();
	}}
>
	{#snippet template()}
		<SecurityKeys
			client={createFakeSecondFactors({ keys: [{ label: 'YubiKey 5C (blue)' }], soleAdmin: true })}
		/>
	{/snippet}
</Story>

<Story
	name="Sole administrator with no usable key"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('sk.recoveryNeeded.title'));
		await canvas.findByText(t('sk.recovery.soleAdmin'));
		expect(canvas.queryByRole('button', { name: t('kp.recover.add') })).toBeNull();
	}}
>
	{#snippet template()}
		<SecurityKeys client={createFakeSecondFactors({ soleAdmin: true })} />
	{/snippet}
</Story>

<Story
	name="First key to register"
	play={async ({ canvasElement }) => {
		await within(canvasElement).findByText(t('sk.empty'));
	}}
>
	{#snippet template()}
		<SecurityKeys client={createFakeSecondFactors({ firstEnrollmentOpen: true })} />
	{/snippet}
</Story>

<Story name="Recovery needed">
	{#snippet template()}
		<SecurityKeys client={createFakeSecondFactors()} />
	{/snippet}
</Story>

<Story
	name="Recovery with Keyring"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await userEvent.click(await canvas.findByRole('button', { name: t('kp.recover.add') }));
		const page = within(canvasElement.ownerDocument.body);
		// The button and the dialog's title now read the same: the dialog is the second match.
		await waitFor(async () =>
			expect((await page.findAllByText(t('kp.recover.title'))).length).toBeGreaterThanOrEqual(2)
		);
		await page.findByText(t('kp.code.label'));
	}}
>
	{#snippet template()}
		<SecurityKeys
			client={createFakeSecondFactors()}
			keyring={createFakeKeyringFactor({ answerAfterMs: 5_000 })}
		/>
	{/snippet}
</Story>

<Story name="Recovery waiting">
	{#snippet template()}
		<SecurityKeys
			client={createFakeSecondFactors({
				keys: [{ label: 'YubiKey 5C (lost)' }],
				recovery: 'waiting'
			})}
		/>
	{/snippet}
</Story>

<Story name="Recovery ready">
	{#snippet template()}
		<SecurityKeys
			client={createFakeSecondFactors({
				keys: [{ label: 'YubiKey 5C (lost)' }],
				recovery: 'ready'
			})}
		/>
	{/snippet}
</Story>

<Story name="Loading">
	{#snippet template()}
		<SecurityKeys client={createFakeSecondFactors({ delay: 1_000_000 })} />
	{/snippet}
</Story>

<Story name="Load failed">
	{#snippet template()}
		<SecurityKeys client={createFakeSecondFactors({ fail: 500 })} />
	{/snippet}
</Story>

<Story
	name="Recovery endpoint unexposed"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText('YubiKey 5C (blue)');
		await expect(canvas.queryByText(t('sk.loadFailed'))).toBeNull();
	}}
>
	{#snippet template()}
		{@const base = createFakeSecondFactors({ keys: [{ label: 'YubiKey 5C (blue)' }] })}
		<SecurityKeys
			client={{
				...base,
				async getRecovery() {
					throw new ApiError(404, 'not_found', 'Not found');
				}
			}}
		/>
	{/snippet}
</Story>

<Story
	name="First-key window closes while open"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await userEvent.click(await canvas.findByRole('button', { name: t('sk.add') }));
		const dialog = within(canvasElement.ownerDocument.body);
		await userEvent.click(await dialog.findByRole('button', { name: t('sk.register') }));
		// Recovery is offered instead of a register button that can only fail.
		await canvas.findByText(t('sk.recoveryNeeded.title'));
		await expect(canvas.queryByRole('button', { name: t('sk.add') })).toBeNull();
	}}
>
	{#snippet template()}
		<SecurityKeys
			client={createFakeSecondFactors({ firstEnrollmentOpen: true, windowClosesOnRegister: true })}
		/>
	{/snippet}
</Story>

<Story
	name="Recovery becomes ready while open"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		// Waiting first: no way to complete yet.
		await canvas.findByText(t('sk.recovery.waiting.title'));
		await expect(canvas.queryByRole('button', { name: t('sk.recovery.complete') })).toBeNull();
		// The clock passes the waiting period without a reload.
		await canvas.findByRole('button', { name: t('sk.recovery.complete') }, { timeout: 8000 });
	}}
>
	{#snippet template()}
		{@const clock = fastClock()}
		<SecurityKeys
			client={createFakeSecondFactors({
				keys: [{ label: 'YubiKey 5C (lost)' }],
				recovery: 'waiting',
				now: clock.started
			})}
			now={clock.now}
			tickMs={100}
		/>
	{/snippet}
</Story>

<Story
	name="Recovery lapses while open"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByRole('button', { name: t('sk.recovery.complete') });
		// The page's clock passes the expiry first; the server lets go of the request a little
		// later, and the page catches up without a reload.
		await canvas.findByText(t('sk.recoveryNeeded.title'), {}, { timeout: 8000 });
		await expect(canvas.queryByRole('button', { name: t('sk.recovery.complete') })).toBeNull();
	}}
>
	{#snippet template()}
		{@const clock = fastClock()}
		<SecurityKeys
			client={createFakeSecondFactors({
				recovery: 'ready',
				now: clock.started,
				recoveryExpiresInMs: 6 * 60 * 60 * 1000,
				// The server runs three hours behind the page (longer than one answer takes).
				serverClock: () => clock.now() - 3 * 60 * 60 * 1000
			})}
			now={clock.now}
			tickMs={100}
		/>
	{/snippet}
</Story>

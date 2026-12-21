<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, userEvent, waitFor, within } from 'storybook/test';
	import {
		FRESH_AUTH_REQUIRED,
		WalletCredentialError,
		type WalletCredential,
		type WalletCredentialManager,
		type WalletCredentialsClient
	} from '#lib/api/wallet-credentials.js';
	import type { WalletRefusalClient, WalletRefusalLog } from '#lib/api/wallet-refusals.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import Button from '#lib/ui/primitives/Button.svelte';
	import Keyring from './Keyring.svelte';
	import KeyringCredentials from './KeyringCredentials.svelte';

	const { Story } = defineMeta({
		title: 'Pages/Account/Keyring',
		component: Keyring,
		tags: ['autodocs'],
		parameters: {
			layout: 'fullscreen',
			docs: {
				description: {
					component:
						'Account → Authrim Keyring. The administrator credential is issued only through the HAIP flow: open the wallet on this phone or scan the QR code with another one. Where the tenant has no allowlisted HAIP wallet the page says so. Below are the credential list and the record of refused wallets.'
				}
			}
		}
	});

	/** A record that is empty until recording is started, then holds one refused wallet. */
	function refusals(
		options: { forbidden?: boolean; readOnly?: boolean; quiet?: boolean } = {}
	): WalletRefusalClient {
		const canManage = !options.readOnly;
		const empty: WalletRefusalLog = { canManage, capturing: false, captureUntil: 0, items: [] };
		const recorded: WalletRefusalLog = {
			canManage,
			capturing: true,
			captureUntil: Date.now() + 10 * 60_000,
			items: [
				{
					at: Date.now(),
					reason: 'wallet_not_allowed',
					clientId: 'example-wallet',
					redirectUri: 'examplewallet://authorized',
					userAgent: 'ExampleWallet/1 CFNetwork',
					attestation: {
						iss: 'https://wallet-provider.example.test',
						sub: 'example-wallet',
						x5cCount: 2,
						certificates: [
							{
								sha256: 'ab12'.repeat(16),
								certificate: 'MIIB…',
								subjectCommonNames: ['Example Wallet Attestation'],
								isCA: false,
								selfIssued: false,
								notAfter: 1_900_000_000
							},
							{
								sha256: 'cd34'.repeat(16),
								certificate: 'MIIC…',
								subjectCommonNames: ['Example Wallet Provider CA'],
								isCA: true,
								selfIssued: false,
								notAfter: 1_950_000_000
							}
						]
					}
				}
			]
		};
		// `quiet`: recording, and no wallet has been refused yet. `readOnly`: someone else recorded.
		const started: WalletRefusalLog = options.quiet ? { ...recorded, items: [] } : recorded;
		let current = options.readOnly ? recorded : empty;
		return {
			async get() {
				if (options.forbidden) throw new Error('forbidden');
				return current;
			},
			async startCapture() {
				return (current = started);
			},
			async clear() {
				return (current = empty);
			}
		};
	}

	const HAIP_URI =
		'haip-vci://?credential_offer=%7B%22credential_issuer%22%3A%22https%3A%2F%2Fexample.test%22%7D';

	/** base64url thumbprint whose confirmation code is MZXW-6YTB. */
	const THUMBPRINT = 'Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFiY2RlZmdoaWo';
	const DAY = 86_400_000;

	const CREDENTIALS: WalletCredential[] = [
		{
			id: 'cred_new',
			status: 'active',
			issuedAt: Date.UTC(2026, 10, 2, 9, 30),
			expiresAt: Date.UTC(2027, 10, 2, 9, 30),
			holderKeyThumbprint: THUMBPRINT,
			secondFactor: true
		},
		{
			id: 'cred_old',
			status: 'revoked',
			issuedAt: Date.UTC(2026, 9, 1, 9, 30),
			expiresAt: Date.UTC(2026, 9, 1, 9, 30) + 365 * DAY,
			secondFactor: false
		}
	];

	/** Keyring renewed the credential with the same holder key: both carry the second factor. */
	const RENEWED: WalletCredential[] = [
		{
			id: 'cred_renewed',
			status: 'active',
			issuedAt: Date.UTC(2026, 10, 30, 9, 30),
			expiresAt: Date.UTC(2027, 10, 30, 9, 30),
			holderKeyThumbprint: THUMBPRINT,
			secondFactor: true
		},
		{
			id: 'cred_previous',
			status: 'active',
			issuedAt: Date.UTC(2026, 10, 2, 9, 30),
			expiresAt: Date.UTC(2027, 10, 2, 9, 30),
			holderKeyThumbprint: THUMBPRINT,
			secondFactor: true
		}
	];

	/** A client whose HAIP offer and credential list behave as `options` say. */
	function client(
		options: {
			credentials?: WalletCredential[];
			failRevoke?: string;
			failList?: boolean;
			/** Error code of the HAIP offer request; omit for success. */
			failHaip?: string;
		} = {}
	): WalletCredentialsClient & WalletCredentialManager {
		let credentials = (options.credentials ?? []).map((credential) => ({ ...credential }));
		return {
			async listCredentials() {
				if (options.failList) throw new WalletCredentialError('http_500', 500);
				return credentials.map((credential) => ({ ...credential }));
			},
			async revokeCredential(credentialId) {
				if (options.failRevoke) throw new WalletCredentialError(options.failRevoke, 403);
				credentials = credentials.map((credential) =>
					credential.id === credentialId ? { ...credential, status: 'revoked' } : credential
				);
			},
			async createHaipOffer() {
				if (options.failHaip) throw new WalletCredentialError(options.failHaip, 409);
				return { credentialOffer: HAIP_URI };
			}
		};
	}
</script>

<Story
	name="Ready"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByRole('button', { name: t('keyring.haip.button') });
	}}
>
	{#snippet template()}
		<Keyring client={client()} />
	{/snippet}
</Story>

<Story
	name="HAIP wallet link"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await userEvent.click(await canvas.findByRole('button', { name: t('keyring.haip.button') }));
		const link = await canvas.findByRole('link', { name: t('keyring.haip.open') });
		expect(link.getAttribute('href')).toBe(HAIP_URI);
		await canvas.findByRole('img', { name: t('keyring.haip.qr.alt') });
		await canvas.findByText(t('keyring.haip.signInNote'));
	}}
>
	{#snippet template()}
		<Keyring client={client()} />
	{/snippet}
</Story>

<Story
	name="Refused wallets"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		// Closed until opened; nothing is recorded before the administrator starts it.
		await userEvent.click(await canvas.findByText(t('keyring.refusals.title')));
		await canvas.findByText(t('keyring.refusals.idle'));
		await userEvent.click(canvas.getByRole('button', { name: t('keyring.refusals.start') }));
		await canvas.findByText('example-wallet');
		await canvas.findByText('examplewallet://authorized');
		await canvas.findByText(t('keyring.refusals.unverified'));
		await canvas.findByText(/Example Wallet Provider CA/);
		await userEvent.click(canvas.getByRole('button', { name: t('keyring.refusals.clear') }));
		await canvas.findByText(t('keyring.refusals.empty'));
	}}
>
	{#snippet template()}
		<Keyring client={client()} refusals={refusals()} />
	{/snippet}
</Story>

<Story
	name="Refused wallets: a window with nothing recorded can be closed"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await userEvent.click(await canvas.findByText(t('keyring.refusals.title')));
		await userEvent.click(await canvas.findByRole('button', { name: t('keyring.refusals.start') }));
		await canvas.findByText(t('keyring.refusals.empty'));
		await userEvent.click(await canvas.findByRole('button', { name: t('keyring.refusals.clear') }));
		await canvas.findByText(t('keyring.refusals.idle'));
		expect(canvas.queryByRole('button', { name: t('keyring.refusals.clear') })).toBeNull();
	}}
>
	{#snippet template()}
		<Keyring client={client()} refusals={refusals({ quiet: true })} />
	{/snippet}
</Story>

<Story
	name="Refused wallets: read only"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await userEvent.click(await canvas.findByText(t('keyring.refusals.title')));
		await canvas.findByText('example-wallet');
		await canvas.findByRole('button', { name: t('keyring.refusals.refresh') });
		for (const key of [
			'keyring.refusals.start',
			'keyring.refusals.restart',
			'keyring.refusals.clear'
		] as const) {
			expect(canvas.queryByRole('button', { name: t(key) })).toBeNull();
		}
	}}
>
	{#snippet template()}
		<Keyring client={client()} refusals={refusals({ readOnly: true })} />
	{/snippet}
</Story>

<Story
	name="Refused wallets not shown without permission"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByRole('button', { name: t('keyring.haip.button') });
		await waitFor(() => expect(canvas.queryByText(t('keyring.refusals.title'))).toBeNull());
	}}
>
	{#snippet template()}
		<Keyring client={client()} refusals={refusals({ forbidden: true })} />
	{/snippet}
</Story>

<Story
	name="HAIP not configured"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await userEvent.click(await canvas.findByRole('button', { name: t('keyring.haip.button') }));
		await canvas.findByText(t('keyring.haip.notConfigured'));
		expect(canvas.queryByRole('button', { name: t('keyring.haip.button') })).toBeNull();
	}}
>
	{#snippet template()}
		<Keyring client={client({ failHaip: 'wallet_credential_haip_not_configured' })} />
	{/snippet}
</Story>

<Story
	name="Refused wallets stay at hand when HAIP is not configured"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await userEvent.click(await canvas.findByText(t('keyring.refusals.title')));
		await userEvent.click(await canvas.findByRole('button', { name: t('keyring.refusals.start') }));
		await canvas.findByText('example-wallet');
		await userEvent.click(await canvas.findByRole('button', { name: t('keyring.haip.button') }));
		await canvas.findByText(t('keyring.haip.notConfigured'));
		// The record is still there to read and to stop.
		await userEvent.click(await canvas.findByText(t('keyring.refusals.title')));
		await canvas.findByText('example-wallet');
		await canvas.findByRole('button', { name: t('keyring.refusals.clear') });
	}}
>
	{#snippet template()}
		<Keyring
			client={client({ failHaip: 'wallet_credential_haip_not_configured' })}
			refusals={refusals()}
		/>
	{/snippet}
</Story>

<Story
	name="Sign in again required"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await userEvent.click(await canvas.findByRole('button', { name: t('keyring.haip.button') }));
		await canvas.findByRole('button', { name: t('keyring.reauth.button') });
	}}
>
	{#snippet template()}
		<Keyring client={client({ failHaip: FRESH_AUTH_REQUIRED })} />
	{/snippet}
</Story>

<Story
	name="Credential list"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByRole('heading', { name: t('keyring.credentials.title') });
		await canvas.findByText('MZXW-6YTB');
		await canvas.findByText(t('keyring.credentials.status.active'));
		await canvas.findByText(t('keyring.credentials.status.revoked'));
		// Only the credential that is still usable can be revoked.
		expect(
			canvas.getAllByRole('button', { name: new RegExp(t('keyring.credentials.revoke')) })
		).toHaveLength(1);
	}}
>
	{#snippet template()}
		<Keyring client={client({ credentials: CREDENTIALS })} />
	{/snippet}
</Story>

<Story
	name="Revoking a second-factor credential"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('keyring.credentials.secondFactor'));
		await userEvent.click(
			canvas.getByRole('button', { name: new RegExp(t('keyring.credentials.revoke')) })
		);
		const dialog = await within(document.body).findByRole('dialog');
		await within(dialog).findByText((content) =>
			content.includes(t('keyring.credentials.revokeRemovesFactor'))
		);
	}}
>
	{#snippet template()}
		<Keyring client={client({ credentials: CREDENTIALS })} />
	{/snippet}
</Story>

<Story
	name="Renewed credentials share the factor"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		expect(await canvas.findAllByText(t('keyring.credentials.secondFactor'))).toHaveLength(2);
		const [, previous] = canvas.getAllByRole('button', {
			name: new RegExp(t('keyring.credentials.revoke'))
		});
		await userEvent.click(previous);
		// Revoking the older one revokes the shared key as a second factor too.
		const dialog = await within(document.body).findByRole('dialog');
		await within(dialog).findByText((content) =>
			content.includes(t('keyring.credentials.revokeRemovesFactor'))
		);
	}}
>
	{#snippet template()}
		<Keyring client={client({ credentials: RENEWED })} />
	{/snippet}
</Story>

<Story
	name="Empty credential list"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('keyring.credentials.empty'));
	}}
>
	{#snippet template()}
		<Keyring client={client()} />
	{/snippet}
</Story>

<Story
	name="Credential list failed"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('keyring.credentials.loadFailed'));
		await canvas.findByRole('button', { name: t('common.retry') });
	}}
>
	{#snippet template()}
		<Keyring client={client({ failList: true })} />
	{/snippet}
</Story>

<Story
	name="Revoke a credential"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await userEvent.click(
			await canvas.findByRole('button', { name: new RegExp(t('keyring.credentials.revoke')) })
		);
		// The confirmation is a modal dialog, which is outside the canvas.
		const dialog = within(await within(document.body).findByRole('dialog'));
		await dialog.findByText(t('keyring.credentials.revokeTitle', { code: 'MZXW-6YTB' }));
		await userEvent.click(
			await dialog.findByRole('button', { name: t('keyring.credentials.revoke') })
		);
		// Revoked: the list shows it as such and offers no second revoke.
		await canvas.findAllByText(t('keyring.credentials.status.revoked'));
		await waitFor(() =>
			expect(toast.items.map((item) => item.message)).toContain(t('keyring.credentials.revoked'))
		);
		expect(
			canvas.queryByRole('button', { name: new RegExp(t('keyring.credentials.revoke')) })
		).toBeNull();
	}}
>
	{#snippet template()}
		<Keyring client={client({ credentials: CREDENTIALS })} />
	{/snippet}
</Story>

<Story
	name="Revoke needs sign-in"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await userEvent.click(
			await canvas.findByRole('button', { name: new RegExp(t('keyring.credentials.revoke')) })
		);
		const dialog = within(await within(document.body).findByRole('dialog'));
		await userEvent.click(
			await dialog.findByRole('button', { name: t('keyring.credentials.revoke') })
		);
		await canvas.findByText(t('keyring.error.freshAuth'));
		await canvas.findByRole('button', { name: t('keyring.reauth.button') });
	}}
>
	{#snippet template()}
		<Keyring client={client({ credentials: CREDENTIALS, failRevoke: FRESH_AUTH_REQUIRED })} />
	{/snippet}
</Story>

<Story
	name="Account page box"
	parameters={{
		docs: {
			description: {
				story:
					'The same list as a box on Account → Personal settings, headed “Administrator credentials”, with the button that goes to the issuing page beside the heading. Issued credentials are cards; an empty box says so.'
			}
		}
	}}
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByRole('heading', { name: t('me.keyring') });
		await canvas.findByRole('link', { name: t('me.keyring.issue') });
		// The issued credential is a card in the box.
		await canvas.findByText('MZXW-6YTB');
		await canvas.findByText(t('keyring.credentials.status.revoked'));
	}}
>
	{#snippet template()}
		<div style="max-width:880px;padding:24px">
			<KeyringCredentials
				client={client({ credentials: CREDENTIALS })}
				returnPath="/admin/me/keyring"
				title={t('me.keyring')}
				description={t('me.keyringDesc')}
			>
				{#snippet actions()}
					<Button icon="plus" size="sm" href="/admin/me/keyring">{t('me.keyring.issue')}</Button>
				{/snippet}
			</KeyringCredentials>
		</div>
	{/snippet}
</Story>

<Story
	name="Account page box hidden when endpoint unexposed"
	play={async ({ canvasElement }) => {
		await waitFor(() =>
			expect(within(canvasElement).queryByRole('heading', { name: t('me.keyring') })).toBeNull()
		);
	}}
>
	{#snippet template()}
		<KeyringCredentials
			client={{
				async listCredentials() {
					throw new WalletCredentialError('not_found', 404);
				},
				async revokeCredential() {}
			}}
			returnPath="/admin/me/keyring"
			title={t('me.keyring')}
			description={t('me.keyringDesc')}
		/>
	{/snippet}
</Story>

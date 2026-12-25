<script lang="ts">
	import type {
		DatabaseConnection,
		DatabaseConnectionsClient
	} from '#lib/api/database-connections.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import DetailItem from '#lib/ui/patterns/DetailItem.svelte';
	import DetailList from '#lib/ui/patterns/DetailList.svelte';
	import FormDialog from '#lib/ui/patterns/FormDialog.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import SecretField from '#lib/ui/primitives/SecretField.svelte';
	import DateTime from '#lib/ui/time/DateTime.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import {
		credentialFrom,
		credentialKind,
		databaseErrorKey,
		type DatabaseConnectionsAccess
	} from './database-connections-model';

	/**
	 * Whether a credential is set, and replacing it. The new one is sent once and dropped at once:
	 * it is never shown, prefilled or kept, even when the API refuses it.
	 */
	interface Props {
		client: DatabaseConnectionsClient;
		connection: DatabaseConnection;
		access: DatabaseConnectionsAccess;
		/** Another change is not saved yet: replacing would reload the page over it. */
		disabled: boolean;
		onchanged: () => void;
	}

	let { client, connection, access, disabled, onchanged }: Props = $props();

	let open = $state(false);
	let secret = $state('');
	let secretError = $state('');
	let error = $state('');
	let busy = $state(false);

	const kind = $derived(credentialKind(connection.provider));
	const editable = $derived(!connection.readOnly && access.replaceCredential && kind !== null);

	function show() {
		secret = secretError = error = '';
		open = true;
	}

	function close() {
		secret = '';
		open = false;
	}

	async function replace() {
		error = secretError = '';
		const credential = credentialFrom(kind, secret);
		if (!credential) {
			secretError = t(secret.trim() ? 'dbc.f.credentialJsonInvalid' : 'dbc.f.credentialRequired');
			return;
		}
		busy = true;
		secret = '';
		try {
			await client.replaceCredential(connection.id, credential);
			close();
			toast.success(t('dbc.toast.credential'));
			onchanged();
		} catch (failure) {
			error = t(databaseErrorKey(failure));
		} finally {
			busy = false;
		}
	}
</script>

<Card title={t('dbc.credential.title')}>
	{#snippet actions()}
		{#if editable}
			<Button size="sm" {disabled} onclick={show}>{t('dbc.credential.replace')}</Button>
		{/if}
	{/snippet}
	<DetailList ruled>
		<DetailItem label={t('dbc.credential.state')}>
			{t(connection.hasCredential ? 'dbc.credential.set' : 'dbc.credential.notSet')}
		</DetailItem>
		{#if connection.credentialUpdatedAt}
			<DetailItem label={t('dbc.credential.updated')}>
				<DateTime value={connection.credentialUpdatedAt} />
			</DetailItem>
		{/if}
	</DetailList>
</Card>

<FormDialog
	{open}
	title={t('dbc.credential.dialog')}
	submitLabel={t('dbc.credential.replace')}
	{busy}
	{error}
	onsubmit={replace}
	oncancel={close}
>
	{#if !access.unrestricted}<Callout tone="info">{t('dbc.approvalNote')}</Callout>{/if}
	{#if open}
		<SecretField
			label={t(kind === 'json' ? 'dbc.f.credentialJson' : 'dbc.f.connectionString')}
			hint={t('dbc.f.credentialHint')}
			required
			error={secretError}
			bind:value={secret}
		/>
	{/if}
</FormDialog>

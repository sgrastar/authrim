<script lang="ts">
	import type {
		DirectoryAuthClient,
		DirectoryConnector,
		DirectorySecret
	} from '#lib/api/directory-auth.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import ConfirmDialog from '#lib/ui/patterns/ConfirmDialog.svelte';
	import DetailItem from '#lib/ui/patterns/DetailItem.svelte';
	import DetailList from '#lib/ui/patterns/DetailList.svelte';
	import FormDialog from '#lib/ui/patterns/FormDialog.svelte';
	import CopyButton from '#lib/ui/primitives/CopyButton.svelte';
	import SecretField from '#lib/ui/primitives/SecretField.svelte';
	import DateTime from '#lib/ui/time/DateTime.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import { directoryRefusal, secretStateOf } from './directory-auth-model';

	/**
	 * Makes a relay connector's secret and shows it once. Mounted while open; the secret lives in
	 * this component only and goes with it.
	 */
	interface Props {
		client: DirectoryAuthClient;
		connector: DirectoryConnector;
		/** `issue`: the secret in use stops at once. `rotate`: it keeps working for a while. */
		action: 'issue' | 'rotate';
		/** The API has already saved the new key in the connector's settings. */
		onmade: (id: string, made: Pick<DirectorySecret, 'keyId' | 'secretRef'>) => void;
		onclose: () => void;
	}

	let { client, connector, action, onmade, onclose }: Props = $props();

	let busy = $state(false);
	let made = $state.raw<DirectorySecret | null>(null);

	const body = $derived(
		action === 'rotate'
			? t('da.secret.rotateBody')
			: t(secretStateOf(connector) === 'unissued' ? 'da.secret.issueBody' : 'da.secret.replaceBody')
	);

	async function make() {
		busy = true;
		try {
			const result = await (action === 'rotate'
				? client.rotateSecret(connector.id)
				: client.issueSecret(connector.id));
			made = result;
			onmade(connector.id, { keyId: result.keyId, secretRef: result.secretRef });
		} catch (failure) {
			toast.error(directoryRefusal(failure, t));
			onclose();
		} finally {
			busy = false;
		}
	}

	function close() {
		made = null;
		onclose();
	}
</script>

<ConfirmDialog
	open={made === null}
	title={t(action === 'rotate' ? 'da.secret.rotateTitle' : 'da.secret.issueTitle', {
		name: connector.id
	})}
	{body}
	confirmLabel={t(action === 'rotate' ? 'da.secret.rotate' : 'da.secret.issue')}
	tone={action === 'issue' && secretStateOf(connector) !== 'unissued' ? 'danger' : 'default'}
	{busy}
	onconfirm={() => void make()}
	oncancel={onclose}
/>

{#if made}
	<FormDialog
		open
		title={t('da.secret.madeTitle', { name: connector.id })}
		description={t('da.secret.madeBody')}
		submitLabel={t('da.secret.done')}
		hideCancel
		onsubmit={close}
		oncancel={close}
	>
		<SecretField label={t('da.secret.label')} mode="show" once value={made.secret} />
		<DetailList>
			<DetailItem label={t('da.f.connectorId')}>
				<code>{connector.connector_id}</code>
				{#snippet end()}
					<CopyButton text={connector.connector_id} label={t('da.f.connectorId')} variant="icon" />
				{/snippet}
			</DetailItem>
			<DetailItem label={t('da.f.keyId')}>
				<code>{made.keyId}</code>
				{#snippet end()}
					<CopyButton text={made?.keyId ?? ''} label={t('da.f.keyId')} variant="icon" />
				{/snippet}
			</DetailItem>
			{#if made.previousRetireAfter}
				<DetailItem label={t('da.secret.previousUntil')}>
					<DateTime value={made.previousRetireAfter} />
				</DetailItem>
			{/if}
		</DetailList>
	</FormDialog>
{/if}

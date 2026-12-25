<script lang="ts">
	import type {
		DirectoryAuthClient,
		DirectoryConfig,
		DirectoryConnector,
		DirectorySecret
	} from '#lib/api/directory-auth.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import CellText from '#lib/ui/patterns/CellText.svelte';
	import ConfirmDialog from '#lib/ui/patterns/ConfirmDialog.svelte';
	import DataTable from '#lib/ui/patterns/DataTable.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import ActionMenu, { type MenuAction } from '#lib/ui/primitives/ActionMenu.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import { sameValue } from '#lib/ui/save/draft.svelte.js';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import {
		directoryRefusal,
		healthState,
		MAX_CONNECTORS,
		secretStateOf,
		withConnector,
		withoutConnector,
		type DirectoryAuthAccess,
		type HealthState
	} from './directory-auth-model';
	import DirectoryConnectorDialog from './DirectoryConnectorDialog.svelte';
	import DirectorySecretDialog from './DirectorySecretDialog.svelte';

	/**
	 * The tenant's connectors. Each change here is saved at once (not with the save bar), as the
	 * whole document with that one change made. A connection is checked only when asked: the check
	 * calls the connector.
	 */
	interface Props {
		client: DirectoryAuthClient;
		/** The settings as last read or saved. */
		config: DirectoryConfig;
		access: DirectoryAuthAccess;
		/** Another change of the settings is being saved, or they must be read again first. */
		locked: boolean;
		/** Saves the whole document; rejects with the API's error. */
		onwrite: (next: DirectoryConfig) => Promise<void>;
		onsecret: (id: string, made: Pick<DirectorySecret, 'keyId' | 'secretRef'>) => void;
	}

	let { client, config, access, locked, onwrite, onsecret }: Props = $props();

	let editing = $state.raw<{ connector: DirectoryConnector | null } | null>(null);
	let removing = $state.raw<DirectoryConnector | null>(null);
	let secretFor = $state.raw<{ connector: DirectoryConnector; action: 'issue' | 'rotate' } | null>(
		null
	);
	let busy = $state(false);
	/** Results of the last check per connector, for the settings it was made with. */
	let checks = $state<Record<string, HealthState | 'checking'>>({});
	let blocked = $state(false);

	const TONE = {
		ok: 'success',
		notConnected: 'warning',
		unhealthy: 'danger',
		unreachable: 'danger'
	} as const;

	async function save(connector: DirectoryConnector) {
		const added = editing?.connector === null;
		await onwrite(withConnector(config, connector));
		delete checks[connector.id];
		editing = null;
		toast.success(t(added ? 'da.toast.added' : 'da.toast.updated', { name: connector.id }));
	}

	function askRemove(connector: DirectoryConnector) {
		blocked = config.enabled && config.default_connector_id === connector.id;
		if (!blocked) removing = connector;
	}

	async function remove() {
		const connector = removing;
		if (!connector) return;
		busy = true;
		try {
			await onwrite(withoutConnector(config, connector.id));
			delete checks[connector.id];
			toast.success(t('da.toast.removed', { name: connector.id }));
		} catch (failure) {
			toast.error(directoryRefusal(failure, t));
		} finally {
			busy = false;
			removing = null;
		}
	}

	async function check(connector: DirectoryConnector) {
		checks[connector.id] = 'checking';
		try {
			const result = healthState(connector, await client.checkHealth(connector.id));
			// Edited or removed while the check ran: its result is about something else.
			const now = config.connectors.find((c) => c.id === connector.id);
			if (sameValue(now, connector)) checks[connector.id] = result;
			else delete checks[connector.id];
		} catch (failure) {
			delete checks[connector.id];
			toast.error(directoryRefusal(failure, t));
		}
	}

	function actionsOf(connector: DirectoryConnector): MenuAction[] {
		const actions: MenuAction[] = [];
		if (access.extend) {
			actions.push(
				{
					label: t('da.edit'),
					icon: 'pencil',
					disabled: locked,
					onselect: () => (editing = { connector })
				},
				{
					label: t('da.check'),
					icon: 'activity',
					disabled: checks[connector.id] === 'checking',
					onselect: () => void check(connector)
				}
			);
			if (connector.transport === 'relay') {
				if (secretStateOf(connector) === 'managed') {
					actions.push({
						label: t('da.secret.rotate'),
						icon: 'reset',
						disabled: locked,
						onselect: () => (secretFor = { connector, action: 'rotate' })
					});
				}
				actions.push({
					label: t('da.secret.issue'),
					icon: 'key',
					disabled: locked,
					onselect: () => (secretFor = { connector, action: 'issue' })
				});
			}
		}
		actions.push({
			label: t('da.remove'),
			icon: 'trash',
			danger: true,
			disabled: locked,
			onselect: () => askRemove(connector)
		});
		return actions;
	}

	const columns = $derived([
		{ key: 'id', label: t('da.col.connector') },
		{ key: 'transport', label: t('da.col.transport'), width: '26%' },
		{ key: 'secret', label: t('da.col.secret'), width: '18%' },
		{ key: 'state', label: t('da.col.state'), width: '18%' },
		...(access.write
			? [{ key: 'actions', label: t('da.col.actions'), width: '56px', hideLabel: true }]
			: [])
	]);
</script>

<Card title={t('da.connectors.title')} info={t('da.connectors.info')} flush>
	{#snippet actions()}
		{#if access.extend}
			<Button
				size="sm"
				icon="plus"
				disabled={locked || config.connectors.length >= MAX_CONNECTORS}
				onclick={() => (editing = { connector: null })}>{t('da.add')}</Button
			>
		{/if}
	{/snippet}
	{#if blocked}
		<div class="note"><Callout tone="warning" live>{t('da.remove.isDefault')}</Callout></div>
	{/if}
	<DataTable
		caption={t('da.connectors.title')}
		{columns}
		rows={config.connectors}
		rowKey={(row) => row.id}
	>
		{#snippet cell(row, column)}
			{#if column.key === 'id'}
				<CellText title={row.id} description={row.connector_id}>
					{#if row.id === config.default_connector_id}<Badge>{t('da.default')}</Badge>{/if}
				</CellText>
			{:else if column.key === 'transport'}
				{t(`da.transport.${row.transport}`)}
				{#if row.transport === 'direct'}<br /><code>{row.endpoint_url}</code>{/if}
			{:else if column.key === 'secret'}
				{@const state = secretStateOf(row)}
				{#if state === 'unissued'}
					<Badge tone="warning">{t('da.secret.state.unissued')}</Badge>
				{:else}
					{t(`da.secret.state.${state}`)}
				{/if}
			{:else if column.key === 'state'}
				{@const check = checks[row.id]}
				<span role="status">
					{#if !check}
						{t('da.health.none')}
					{:else if check === 'checking'}
						{t('da.health.checking')}
					{:else}
						<Badge tone={TONE[check]} dot>{t(`da.health.${check}`)}</Badge>
					{/if}
				</span>
			{:else}
				<ActionMenu
					size="sm"
					label={t('da.actionsFor', { name: row.id })}
					actions={actionsOf(row)}
				/>
			{/if}
		{/snippet}
		{#snippet empty()}
			<EmptyState
				icon="plug"
				title={t('da.connectors.empty')}
				description={t('da.connectors.emptyBody')}
			/>
		{/snippet}
	</DataTable>
</Card>

{#if editing}
	<DirectoryConnectorDialog
		connector={editing.connector}
		connectors={config.connectors}
		onsave={save}
		oncancel={() => (editing = null)}
	/>
{/if}

{#if secretFor}
	<DirectorySecretDialog
		{client}
		connector={secretFor.connector}
		action={secretFor.action}
		onmade={(id, made) => {
			delete checks[id];
			onsecret(id, made);
		}}
		onclose={() => (secretFor = null)}
	/>
{/if}

<ConfirmDialog
	open={removing !== null}
	title={t('da.remove.title', { name: removing?.id ?? '' })}
	body={t('da.remove.body')}
	confirmLabel={t('da.remove')}
	tone="danger"
	{busy}
	onconfirm={() => void remove()}
	oncancel={() => (removing = null)}
/>

<style>
	.note {
		padding: var(--tile-pad);
	}

	code {
		font-family: var(--font-mono);
		font-size: var(--fs-small);
		overflow-wrap: anywhere;
	}
</style>

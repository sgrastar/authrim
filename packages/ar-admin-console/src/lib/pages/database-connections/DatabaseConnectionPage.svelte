<script lang="ts">
	import { untrack } from 'svelte';
	import { ApiError } from '#lib/api/api-error.js';
	import type {
		DatabaseConnection,
		DatabaseConnectionUsage,
		DatabaseConnectionsClient
	} from '#lib/api/database-connections.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import DangerZone from '#lib/ui/patterns/DangerZone.svelte';
	import DetailItem from '#lib/ui/patterns/DetailItem.svelte';
	import DetailList from '#lib/ui/patterns/DetailList.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import BackLink from '#lib/ui/primitives/BackLink.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import { Draft } from '#lib/ui/save/draft.svelte.js';
	import { SaveStopped } from '#lib/ui/save/save-scope.js';
	import { saveSubject } from '#lib/ui/save/save-subject.js';
	import SaveScope from '#lib/ui/save/SaveScope.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import DateTime from '#lib/ui/time/DateTime.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import {
		bindingRequired,
		configEntries,
		databaseErrorKey,
		draftOf,
		patchOf,
		providerKey,
		type ConnectionDraft,
		type DatabaseConnectionsAccess
	} from './database-connections-model';
	import DatabaseConnectionCredentialCard from './DatabaseConnectionCredentialCard.svelte';
	import DatabaseConnectionForm from './DatabaseConnectionForm.svelte';
	import DatabaseConnectionTestCard from './DatabaseConnectionTestCard.svelte';
	import DatabaseConnectionUsageCard from './DatabaseConnectionUsageCard.svelte';

	/**
	 * Platform → Infrastructure → Database connections → one connection: its settings (saved with
	 * the save bar), credential, test, what uses it, and deletion. A connection made at setup is
	 * only shown. The API keeps no version, so it is read again right before a save: a change made
	 * elsewhere stops it.
	 */
	interface Props {
		client: DatabaseConnectionsClient;
		connectionId: string;
		access: DatabaseConnectionsAccess;
		listHref: string;
		ondeleted: () => void;
	}

	let { client, connectionId, access, listHref, ondeleted }: Props = $props();

	let connection = $state<DatabaseConnection | null>(null);
	let usage = $state<DatabaseConnectionUsage[] | null>(null);
	let usageFailed = $state(false);
	let phase = $state<'loading' | 'ready' | 'notFound' | 'forbidden' | 'failed'>('loading');
	/** Times the connection was read: a test result belongs to one reading. */
	let reads = $state(0);
	let changedElsewhere = $state(false);
	let refusal = $state('');
	let attempted = $state(false);
	const form = new Draft<ConnectionDraft>({
		displayName: '',
		description: '',
		enabled: true,
		bindingRef: '',
		dialect: 'postgres'
	});

	const editable = $derived(connection !== null && !connection.readOnly && access.update);
	const others = $derived(connection ? configEntries(connection, editable) : []);
	const inUse = $derived((usage?.length ?? 0) > 0);

	async function load() {
		phase = 'loading';
		try {
			const next = await client.get(connectionId);
			let nextUsage: DatabaseConnectionUsage[] | null = null;
			let failed = false;
			if (!next.readOnly) {
				try {
					nextUsage = await client.usage(next.id);
				} catch {
					failed = true;
				}
			}
			connection = next;
			usage = nextUsage;
			usageFailed = failed;
			form.reset(draftOf(next));
			reads += 1;
			changedElsewhere = false;
			refusal = '';
			attempted = false;
			phase = 'ready';
		} catch (failure) {
			connection = null;
			const status = failure instanceof ApiError ? failure.status : 0;
			phase = status === 404 ? 'notFound' : status === 403 ? 'forbidden' : 'failed';
		}
	}

	$effect(() => {
		void connectionId;
		if (access.read) untrack(() => void load());
	});

	async function save(value: ConnectionDraft) {
		refusal = '';
		if (!connection || !editable) throw new SaveStopped();
		const needsBinding = bindingRequired(connection.provider) && !value.bindingRef.trim();
		if (!value.displayName.trim() || needsBinding) {
			attempted = true;
			throw new SaveStopped();
		}
		const loaded = connection;
		try {
			if ((await client.get(loaded.id)).updatedAt !== loaded.updatedAt) {
				changedElsewhere = true;
				throw new SaveStopped();
			}
			await client.update(loaded.id, patchOf(loaded, form.saved, value));
		} catch (failure) {
			if (failure instanceof SaveStopped) throw failure;
			refusal = t(databaseErrorKey(failure));
			throw new SaveStopped();
		}
		toast.success(t('dbc.toast.saved'));
		await load();
	}

	async function remove() {
		if (!connection) return;
		refusal = '';
		try {
			await client.remove(connection.id);
		} catch (failure) {
			const used = failure instanceof ApiError && failure.status === 409;
			refusal = t(used ? 'dbc.error.inUse' : databaseErrorKey(failure));
			return;
		}
		toast.success(t('dbc.toast.deleted', { name: connection.displayName }));
		form.discard();
		ondeleted();
	}
</script>

<Page>
	<PageHeader title={connection?.displayName ?? t('nav.data.sources')}>
		{#snippet back()}
			<BackLink href={listHref}>{t('dbc.back')}</BackLink>
		{/snippet}
		{#snippet badges()}
			{#if connection}
				<Badge>{t(providerKey(connection.provider))}</Badge>
				<Badge tone={connection.status === 'active' ? 'success' : 'neutral'} dot>
					{t(`dbc.status.${connection.status}`)}
				</Badge>
				{#if connection.readOnly}<Badge tone="info">{t('dbc.readOnly')}</Badge>{/if}
			{/if}
		{/snippet}
	</PageHeader>

	{#if !access.read || phase === 'forbidden'}
		<EmptyState icon="lock" title={t('access.none.title')} description={t('access.none.body')} />
	{:else if phase === 'notFound'}
		<EmptyState icon="stack" title={t('dbc.notFound')} />
	{:else if phase === 'failed'}
		<EmptyState icon="warningCircle" title={t('dbc.loadFailed')}>
			{#snippet action()}
				<Button size="sm" onclick={load}>{t('common.retry')}</Button>
			{/snippet}
		</EmptyState>
	{:else if phase === 'loading' && !connection}
		<LoadingState label={t('common.loading')} />
	{:else if connection}
		{#if connection.readOnly}
			<Callout icon="eye">{t('dbc.readOnlyNote')}</Callout>
		{/if}

		<Card title={t('dbc.details.title')}>
			<DetailList ruled>
				<DetailItem label={t('dbc.f.name')}><code>{connection.name}</code></DetailItem>
				<DetailItem label={t('dbc.f.provider')}>{t(providerKey(connection.provider))}</DetailItem>
				{#if !editable}
					<DetailItem label={t('dbc.f.description')}>
						{connection.description ?? t('dbc.none')}
					</DetailItem>
				{/if}
				{#each others as entry (entry.key)}
					<DetailItem label={entry.key}>{entry.value ?? t('dbc.hidden')}</DetailItem>
				{/each}
				{#if connection.updatedAt > 0}
					<DetailItem label={t('dbc.details.updated')}>
						<DateTime value={connection.updatedAt} />
					</DetailItem>
				{/if}
			</DetailList>
		</Card>

		{#if editable}
			<SaveScope
				draft={form}
				onsave={save}
				subject={saveSubject(t('nav.data.sources'), connection.displayName)}
			>
				<Card title={t('dbc.settings.title')}>
					<DatabaseConnectionForm
						provider={connection.provider}
						bind:draft={form.value}
						{attempted}
					/>
				</Card>
			</SaveScope>
		{/if}

		{#if changedElsewhere}
			<Callout tone="danger" live>
				{t('dbc.changedElsewhere')}
				<Button size="sm" onclick={load}>{t('dbc.reload')}</Button>
			</Callout>
		{:else if refusal}
			<Callout tone="danger" live>{refusal}</Callout>
		{/if}

		{#if connection.provider !== 'd1' || connection.hasCredential}
			<DatabaseConnectionCredentialCard
				{client}
				{connection}
				{access}
				disabled={form.dirty}
				onchanged={load}
			/>
		{/if}

		{#if access.test}
			{#key reads}
				<DatabaseConnectionTestCard {client} connectionId={connection.id} disabled={form.dirty} />
			{/key}
		{/if}

		<DatabaseConnectionUsageCard {connection} {usage} {usageFailed} />

		{#if !connection.readOnly && access.remove}
			<DangerZone
				title={t('dbc.delete.title')}
				description={t(
					inUse
						? 'dbc.delete.inUse'
						: access.unrestricted
							? 'dbc.delete.description'
							: 'dbc.approvalNote'
				)}
				actionLabel={t('dbc.delete.action')}
				confirmTitle={t('dbc.delete.confirmTitle', { name: connection.displayName })}
				confirmBody={t('dbc.delete.confirmBody')}
				disabled={inUse}
				onconfirm={remove}
			/>
		{/if}
	{/if}
</Page>

<style>
	code {
		font-family: var(--font-mono);
		font-size: var(--fs-small);
	}
</style>

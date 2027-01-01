<script lang="ts">
	import { untrack } from 'svelte';
	import type { AdminAccess } from '#lib/access/access.js';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import { ApiError } from '#lib/api/api-error.js';
	import {
		DirectoryConfigChangedError,
		type DirectoryAuthClient,
		type DirectoryConfig,
		type DirectorySecret
	} from '#lib/api/directory-auth.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import RowStack from '#lib/ui/patterns/RowStack.svelte';
	import SelectRow from '#lib/ui/patterns/SelectRow.svelte';
	import ToggleRow from '#lib/ui/patterns/ToggleRow.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import { Draft } from '#lib/ui/save/draft.svelte.js';
	import { SaveStopped } from '#lib/ui/save/save-scope.js';
	import { saveSubject } from '#lib/ui/save/save-subject.js';
	import SaveScope from '#lib/ui/save/SaveScope.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import Link from '#lib/ui/primitives/Link.svelte';
	import {
		behaviourOf,
		directoryAuthAccess,
		directoryRefusal,
		keepTyped,
		needsDefault,
		withBehaviour,
		type DirectoryBehaviour
	} from './directory-auth-model';
	import DirectoryConnectorsCard from './DirectoryConnectorsCard.svelte';
	import DirectoryPendingCard from './DirectoryPendingCard.svelte';

	/**
	 * Authentication → Directory authentication: whether people may sign in with their directory
	 * password (save bar), the connectors to the directory (saved one by one), and the people
	 * waiting to be linked to a user. All settings are one document without a version: every write
	 * reads it again first and stops when someone else changed it.
	 */
	interface Props {
		client: DirectoryAuthClient;
		/** Who is looking; the signed-in admin unless given (Storybook). */
		access?: AdminAccess;
	}

	let { client, access }: Props = $props();
	const may = $derived(directoryAuthAccess(access ?? adminAccess.current));

	let config = $state.raw<DirectoryConfig | null>(null);
	let phase = $state<'loading' | 'ready' | 'forbidden' | 'failed'>('loading');
	let writing = $state(false);
	let refusal = $state('');
	let changedElsewhere = $state(false);
	const form = new Draft<DirectoryBehaviour>({
		enabled: false,
		default_connector_id: '',
		auto_provision: false
	});

	const connectorOptions = $derived(
		(config?.connectors ?? []).map((c) => ({ value: c.id, label: c.id }))
	);

	async function load() {
		phase = 'loading';
		refusal = '';
		changedElsewhere = false;
		try {
			const next = await client.get();
			config = next;
			form.reset(behaviourOf(next));
			phase = 'ready';
		} catch (failure) {
			config = null;
			phase = failure instanceof ApiError && failure.status === 403 ? 'forbidden' : 'failed';
		}
	}

	$effect(() => {
		if (may.read) untrack(() => void load());
	});

	/** Saves the whole document. What is typed in the behaviour form and not saved yet stays. */
	async function write(next: DirectoryConfig) {
		if (!config || writing) throw new SaveStopped();
		writing = true;
		refusal = '';
		try {
			const saved = await client.save(config, next);
			config = saved;
			const typed = keepTyped(form.saved, form.value, saved);
			form.reset(behaviourOf(saved));
			form.value = typed;
		} catch (failure) {
			if (failure instanceof DirectoryConfigChangedError) changedElsewhere = true;
			throw failure;
		} finally {
			writing = false;
		}
	}

	async function save(value: DirectoryBehaviour) {
		refusal = '';
		if (!config || !may.write || changedElsewhere) throw new SaveStopped();
		if (needsDefault(value, config.connectors)) {
			refusal = t(
				config.connectors.length === 0 ? 'da.error.needConnector' : 'da.error.needDefault'
			);
			throw new SaveStopped();
		}
		try {
			await write(withBehaviour(config, value));
		} catch (failure) {
			if (!(failure instanceof DirectoryConfigChangedError)) refusal = directoryRefusal(failure, t);
			throw new SaveStopped();
		}
		toast.success(t('da.toast.saved'));
	}

	/** The API saved the new key itself; the page's copy follows, or its next save would stop. */
	function secretMade(id: string, made: Pick<DirectorySecret, 'keyId' | 'secretRef'>) {
		if (!config) return;
		config = {
			...config,
			connectors: config.connectors.map((c) =>
				c.id === id ? { ...c, key_id: made.keyId, secret_ref: made.secretRef } : c
			)
		};
	}

	/** Where the connector software is published. */
	const WORDWARDEN_URL = 'https://github.com/authrim/authrim-wordwarden';
</script>

<Page>
	<PageHeader title={t('nav.auth.directory')} />

	{#if !may.read || phase === 'forbidden'}
		<EmptyState icon="lock" title={t('access.none.title')} description={t('access.none.body')} />
	{:else if phase === 'failed'}
		<EmptyState icon="warningCircle" title={t('da.failed')}>
			{#snippet action()}
				<Button size="sm" onclick={load}>{t('common.retry')}</Button>
			{/snippet}
		</EmptyState>
	{:else if phase === 'loading' || !config}
		<LoadingState label={t('common.loading')} />
	{:else}
		{@const [before, after] = t('da.requires').split('{product}')}
		<Callout tone="info">
			{before}<Link href={WORDWARDEN_URL} newTab>Authrim Wordwarden</Link>{after}
		</Callout>
		{#if !may.write}
			<Callout icon="eye" title={t('settings.readOnly.title')}
				>{t('settings.readOnly.body')}</Callout
			>
		{:else if may.capabilityOff}
			<Callout tone="info">{t('da.capabilityOff')}</Callout>
		{/if}
		{#if changedElsewhere}
			<Callout tone="danger" live>
				{t('da.error.changed')}
				<Button size="sm" onclick={load}>{t('da.reload')}</Button>
			</Callout>
		{/if}

		<SaveScope
			draft={form}
			onsave={save}
			bar={may.write}
			subject={saveSubject(t('nav.auth.directory'))}
		>
			<Card title={t('da.behaviour.title')}>
				<RowStack ruled>
					<!-- With the capability off a save may only take away: what is off stays off. -->
					<ToggleRow
						label={t('da.enabled')}
						description={t('da.enabled.desc')}
						disabled={!may.write || (!may.extend && !form.saved.enabled)}
						bind:checked={form.value.enabled}
					/>
					<SelectRow
						label={t('da.defaultConnector')}
						info={t('da.defaultConnector.info')}
						options={connectorOptions}
						placeholder={form.saved.default_connector_id ? false : t('da.defaultConnector.none')}
						disabled={!may.write || connectorOptions.length === 0}
						field="default_connector_id"
						bind:value={form.value.default_connector_id}
					/>
					<ToggleRow
						label={t('da.autoProvision')}
						description={t('da.autoProvision.desc')}
						disabled={!may.write || (!may.extend && !form.saved.auto_provision)}
						bind:checked={form.value.auto_provision}
					/>
				</RowStack>
			</Card>
		</SaveScope>
		{#if refusal}
			<Callout tone="danger" live>{refusal}</Callout>
		{/if}

		<DirectoryConnectorsCard
			{client}
			{config}
			access={may}
			locked={writing || changedElsewhere}
			onwrite={write}
			onsecret={secretMade}
		/>

		<DirectoryPendingCard {client} connectors={config.connectors} canDecide={may.write} />
	{/if}
</Page>

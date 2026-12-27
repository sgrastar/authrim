<script lang="ts">
	import { tick, untrack } from 'svelte';
	import type { AdminAccess } from '#lib/access/access.js';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import { ApiError, ConflictError } from '#lib/api/api-error.js';
	import type { PluginDetail, PluginsClient } from '#lib/api/plugins.js';
	import { hasMessage, t, type MessageKey } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import ConfirmDialog from '#lib/ui/patterns/ConfirmDialog.svelte';
	import DetailItem from '#lib/ui/patterns/DetailItem.svelte';
	import DetailList from '#lib/ui/patterns/DetailList.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import BackLink from '#lib/ui/primitives/BackLink.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import Link from '#lib/ui/primitives/Link.svelte';
	import { Draft } from '#lib/ui/save/draft.svelte.js';
	import { SaveStopped } from '#lib/ui/save/save-scope.js';
	import { saveSubject } from '#lib/ui/save/save-subject.js';
	import SaveScope from '#lib/ui/save/SaveScope.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import DateTime from '#lib/ui/time/DateTime.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import {
		changesOf,
		draftOf,
		fieldsOf,
		problemsOf,
		type ConfigDraft
	} from './plugin-config-model';
	import { descriptionOf, heldBack, pluginAccess, pluginRefusal } from './plugin-model';
	import PluginAccessCard from './PluginAccessCard.svelte';
	import PluginConfigForm from './PluginConfigForm.svelte';
	import PluginStatusCard from './PluginStatusCard.svelte';

	/**
	 * Integrations → Plugins → one plugin: whether it is on, what it is, what an external one was
	 * approved to use, and its settings (saved with the save bar). The API keeps no version of the
	 * settings, so they are read again right before a save: a change made elsewhere stops it.
	 */
	interface Props {
		client: PluginsClient;
		pluginId: string;
		listHref: string;
		/** Who is looking; the signed-in admin unless given (Storybook). */
		access?: AdminAccess;
	}

	let { client, pluginId, listHref, access }: Props = $props();
	const may = $derived(pluginAccess(access ?? adminAccess.current));

	let plugin = $state<PluginDetail | null>(null);
	let phase = $state<'loading' | 'ready' | 'notFound' | 'forbidden' | 'failed'>('loading');
	/** Times the settings were read: the secret fields start over with each. */
	let reads = $state(0);
	let attempted = $state(false);
	let refusal = $state('');
	let changedElsewhere = $state(false);
	let resetting = $state(false);
	let resetBusy = $state(false);
	const form = new Draft<ConfigDraft>({ values: {} });

	const external = $derived(plugin?.kind === 'external');
	const fields = $derived(plugin ? fieldsOf(plugin) : []);
	const editable = $derived(may.write && plugin !== null && heldBack(plugin, may) === null);
	const problems = $derived(problemsOf(fields, form.saved, form.value, external));
	const shown = $derived(
		attempted
			? problems
			: Object.fromEntries(Object.entries(problems).filter(([id]) => form.changed(`values.${id}`)))
	);

	async function load() {
		phase = 'loading';
		try {
			const next = await client.get(pluginId);
			plugin = next;
			form.reset(draftOf(fieldsOf(next), next));
			reads += 1;
			attempted = false;
			refusal = '';
			changedElsewhere = false;
			phase = 'ready';
		} catch (failure) {
			plugin = null;
			// Nothing typed stays behind, a secret least of all.
			form.reset({ values: {} });
			const status = failure instanceof ApiError ? failure.status : 0;
			phase = status === 404 ? 'notFound' : status === 403 ? 'forbidden' : 'failed';
		}
	}

	$effect(() => {
		void pluginId;
		if (may.read) untrack(() => void load());
	});

	async function save(value: ConfigDraft) {
		refusal = '';
		if (!plugin || !editable) throw new SaveStopped();
		if (Object.keys(problemsOf(fields, form.saved, value, external)).length > 0) {
			attempted = true;
			await tick();
			document.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
			throw new SaveStopped();
		}
		const loaded = plugin;
		const lastCheck = async () => {
			if ((await client.get(loaded.id)).revision !== loaded.revision) {
				changedElsewhere = true;
				throw new SaveStopped();
			}
		};
		try {
			await client.saveConfig(
				loaded.id,
				changesOf(fields, form.saved, value),
				lastCheck,
				loaded.configRevision
			);
		} catch (failure) {
			if (failure instanceof SaveStopped) throw failure;
			if (failure instanceof ConflictError) changedElsewhere = true;
			else refusal = pluginRefusal(failure, t);
			throw new SaveStopped();
		}
		toast.success(t('pl.toast.saved', { name: loaded.name }));
		await load();
	}

	async function reset() {
		if (!plugin) return;
		resetBusy = true;
		try {
			await client.resetConfig(plugin.id, plugin.configRevision);
			toast.success(t('pl.toast.reset', { name: plugin.name }));
			await load();
		} catch (failure) {
			toast.error(pluginRefusal(failure, t));
		} finally {
			resetBusy = false;
			resetting = false;
		}
	}

	const stabilityLabel = (stability: string) => {
		const key = `pl.stability.${stability}`;
		return hasMessage(key) ? t(key as MessageKey) : '';
	};
</script>

<Page>
	<PageHeader title={plugin?.name ?? pluginId}>
		{#snippet back()}
			<BackLink href={listHref}>{t('pl.back')}</BackLink>
		{/snippet}
		{#snippet badges()}
			{#if plugin}
				<Badge>{t(external ? 'pl.kind.external' : 'pl.kind.builtin')}</Badge>
				{#if stabilityLabel(plugin.stability)}
					<Badge>{stabilityLabel(plugin.stability)}</Badge>
				{/if}
			{/if}
		{/snippet}
	</PageHeader>

	{#if !may.read || phase === 'forbidden'}
		<EmptyState icon="lock" title={t('access.none.title')} description={t('access.none.body')} />
	{:else if phase === 'notFound'}
		<EmptyState icon="plug" title={t('pl.notFound')} />
	{:else if phase === 'failed'}
		<EmptyState icon="warningCircle" title={t('pl.failed')}>
			{#snippet action()}
				<Button size="sm" onclick={load}>{t('common.retry')}</Button>
			{/snippet}
		</EmptyState>
	{:else if phase === 'loading' && !plugin}
		<LoadingState label={t('common.loading')} />
	{:else if plugin}
		{#if !may.write}
			<Callout icon="eye" title={t('settings.readOnly.title')}
				>{t('settings.readOnly.body')}</Callout
			>
		{/if}
		{#if plugin.thirdParty}
			<Callout tone="warning">{t('pl.thirdParty')}</Callout>
		{/if}

		<PluginStatusCard
			{plugin}
			{client}
			access={may}
			{listHref}
			onswitched={(result) => {
				if (plugin) plugin = { ...plugin, ...result };
			}}
			onapprovalchanged={load}
		/>

		<Card title={t('pl.about.title')}>
			<DetailList ruled>
				<DetailItem label={t('pl.about.description')}>{descriptionOf(plugin, t)}</DetailItem>
				<DetailItem label={t('pl.about.id')}><code>{plugin.id}</code></DetailItem>
				<DetailItem label={t('pl.about.version')}><code>{plugin.version}</code></DetailItem>
				{#if plugin.author}
					<DetailItem label={t('pl.about.author')}>{plugin.author}</DetailItem>
				{/if}
				{#if plugin.documentationUrl}
					<DetailItem label={t('pl.about.docs')}>
						<Link href={plugin.documentationUrl} newTab>{plugin.documentationUrl}</Link>
					</DetailItem>
				{/if}
				<DetailItem label={t('pl.about.health')}>
					{#if plugin.health}
						{t(`pl.health.${plugin.health.status}`)}
						{#if plugin.health.at !== null}<DateTime value={plugin.health.at} />{/if}
					{:else}
						{t('pl.health.none')}
					{/if}
				</DetailItem>
			</DetailList>
		</Card>

		{#if external}<PluginAccessCard {plugin} />{/if}

		<SaveScope
			draft={form}
			onsave={save}
			bar={editable}
			subject={saveSubject(t('nav.int.plugins'), plugin.name)}
		>
			<Card
				title={t('pl.config.title')}
				description={fields.length === 0
					? undefined
					: external
						? t('pl.config.external')
						: t(plugin.hasTenantConfig ? 'pl.config.own' : 'pl.config.inherited')}
			>
				{#snippet actions()}
					{#if editable && plugin?.hasTenantConfig}
						<Button size="sm" icon="reset" disabled={form.dirty} onclick={() => (resetting = true)}
							>{t('pl.reset.action')}</Button
						>
					{/if}
				{/snippet}
				{#if fields.length === 0}
					{t('pl.config.none')}
				{:else}
					{#key reads}
						<PluginConfigForm
							kind={plugin.kind}
							{fields}
							bind:draft={form.value}
							problems={shown}
							disabled={!editable}
						/>
					{/key}
				{/if}
			</Card>
		</SaveScope>

		{#if changedElsewhere}
			<Callout tone="danger" live>
				{t('pl.changedElsewhere')}
				<Button size="sm" onclick={load}>{t('pl.reload')}</Button>
			</Callout>
		{:else if refusal}
			<Callout tone="danger" live>{refusal}</Callout>
		{/if}
	{/if}
</Page>

<ConfirmDialog
	open={resetting}
	busy={resetBusy}
	tone="danger"
	title={t('pl.reset.title', { name: plugin?.name ?? '' })}
	body={t('pl.reset.body')}
	confirmLabel={t('pl.reset.action')}
	onconfirm={() => void reset()}
	oncancel={() => (resetting = false)}
/>

<script lang="ts">
	import { hasPermission, type AdminAccess } from '#lib/access/access.js';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import type { LogPlatformArchive, LogPlatformClient } from '#lib/api/log-platform.js';
	import type { SettingsClient } from '#lib/api/settings.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { PLATFORM_STORAGE_TOPOLOGY } from '#lib/settings/placement.js';
	import SettingsPage from '#lib/settings/SettingsPage.svelte';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import DetailItem from '#lib/ui/patterns/DetailItem.svelte';
	import DetailList from '#lib/ui/patterns/DetailList.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import DateTime from '#lib/ui/time/DateTime.svelte';
	import { hotManifestsDue, storageWarnings } from './storage-topology-model';

	/**
	 * Platform → Infrastructure → Storage topology: where the platform keeps its data. Only the
	 * log archive so far: a read-only picture of how it is read now (mode, engine and where that
	 * setting comes from, whether the R2 SQL read token is deployed; the value is never shown) with
	 * the settings that change it below, saved at the platform scope by the ordinary settings page
	 * (access, step-up and conflicts are handled there). The state is read again after each save.
	 * The other Infrastructure pages stay under construction.
	 */
	interface Props {
		logPlatform: LogPlatformClient;
		settings: SettingsClient;
		/** Who is looking; the signed-in admin unless given (Storybook). */
		access?: AdminAccess;
	}

	let { logPlatform, settings, access }: Props = $props();

	const who = $derived(access ?? adminAccess.current);
	const canRead = $derived(hasPermission(who, 'admin:admin_logging:overview:read'));

	let archive = $state<LogPlatformArchive | null>(null);
	let phase = $state<'loading' | 'ready' | 'failed' | 'hidden'>('loading');

	let generation = 0;
	async function load(): Promise<void> {
		const mine = ++generation;
		if (!canRead) {
			phase = 'hidden';
			return;
		}
		try {
			const status = await logPlatform.status();
			if (mine !== generation) return;
			archive = status.archive;
			phase = status.archive.query_engine ? 'ready' : 'hidden';
		} catch {
			if (mine !== generation) return;
			phase = 'failed';
		}
	}

	$effect(() => {
		void load();
	});

	// After a save finishes, the engine in use may have changed.
	let wasSaving = false;
	function onstate(state: { dirty: boolean; saving: boolean }): void {
		if (wasSaving && !state.saving) void load();
		wasSaving = state.saving;
	}

	const warnings = $derived(archive ? storageWarnings(archive) : []);
	const hotDue = $derived(archive ? hotManifestsDue(archive) : false);
	const modeKey = $derived(
		!archive || !archive.configured
			? 'stor.mode.unconfigured'
			: archive.local_staging_only
				? 'stor.mode.localStaging'
				: archive.mode === 'pipeline'
					? 'stor.mode.pipeline'
					: 'stor.mode.scheduled'
	);
</script>

<Page>
	<PageHeader title={t(PLATFORM_STORAGE_TOPOLOGY.title)} description={t('stor.page.desc')} />

	{#if phase === 'ready' && archive?.query_engine}
		{@const engine = archive.query_engine}
		<Card title={t('stor.status.title')}>
			<DetailList ruled>
				<DetailItem label={t('stor.mode')}>{t(modeKey)}</DetailItem>
				<DetailItem label={t('stor.engine')}>
					{t(`stor.engine.${engine.selected}`)}
				</DetailItem>
				<DetailItem label={t('stor.engine.source')}>
					{t(`stor.source.${engine.source}`)}
				</DetailItem>
				<DetailItem label={t('stor.token')}>
					<Badge tone={engine.r2_sql_token_bound ? 'success' : 'neutral'}>
						{t(engine.r2_sql_token_bound ? 'stor.token.bound' : 'stor.token.missing')}
					</Badge>
				</DetailItem>
				{#if archive.hot_manifests}
					<DetailItem label={t('stor.manifests')}>
						{archive.hot_manifests.data_manifests} / {archive.hot_manifests.rewrite_threshold}
					</DetailItem>
					<DetailItem label={t('stor.manifests.last')}>
						{#if archive.hot_manifests.last_rewrite_at !== null}
							<DateTime value={archive.hot_manifests.last_rewrite_at} />
						{:else}
							{t('stor.manifests.never')}
						{/if}
					</DetailItem>
				{/if}
			</DetailList>
			{#if hotDue}
				<Callout tone="info">{t('stor.manifests.due')}</Callout>
			{/if}
			{#each warnings as warning (warning)}
				<Callout tone={warning === 'token_missing' ? 'danger' : 'warning'} live>
					{t(
						warning === 'token_missing'
							? 'stor.warn.tokenMissing'
							: warning === 'not_honoured'
								? 'stor.warn.notHonoured'
								: 'stor.warn.tokenMissingPick'
					)}
				</Callout>
			{/each}
		</Card>
	{:else if phase === 'failed'}
		<Callout tone="warning">{t('stor.loadFailed')}</Callout>
	{/if}

	<SettingsPage
		page={PLATFORM_STORAGE_TOPOLOGY}
		client={settings}
		target={{ level: 'platform' }}
		{access}
		framed={false}
		{onstate}
	/>
</Page>

<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, within } from 'storybook/test';
	import type { AdminAccess } from '#lib/access/access.js';
	import { persona } from '#lib/access/personas.js';
	import { createFakeLogPlatform } from '#lib/api/fake/log-platform-fake.js';
	import { createFakeSettings } from '#lib/api/fake/settings-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import StorageTopology from './StorageTopology.svelte';

	const { Story } = defineMeta({
		title: 'Pages/Platform/Infrastructure/Storage topology',
		component: StorageTopology,
		tags: ['autodocs'],
		parameters: {
			layout: 'fullscreen',
			docs: {
				description: {
					component:
						'Platform → Infrastructure → Storage topology. Only the log archive so far. A read-only state card (archive mode, the query engine in use and where that setting comes from, whether the R2 SQL read token is deployed; never its value) from the platform status API (`archive.query_engine`, platform callers only), then the `log-storage` settings (`archive_query_engine`, `d1_retention_days`, `archive_read_concurrency`) as the ordinary settings page at the platform scope: access, step-up, conflicts and where each value comes from are handled there. The state is read again after each save. The settings cannot refuse `r2_sql` themselves, so the card warns instead: selecting it without the token fails every log read (danger), and the Pipelines-only rule is stated when the archive is in another mode. The page is `PLATFORM_STORAGE_TOPOLOGY` (`settings/placement.ts`). The other Infrastructure pages stay under construction.'
				}
			}
		}
	});

	const platform = persona('platform').access;
	// Settings access follows the role; the status read follows the permission, which this admin lacks.
	const noOverview: AdminAccess = { ...platform, permissions: [] };
</script>

<Story
	name="Current engine, token deployed"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('stor.status.title'));
		await expect(canvas.getByText(t('stor.token.bound'))).toBeInTheDocument();
		await expect(canvas.queryByText(t('stor.warn.tokenMissing'))).toBeNull();
	}}
>
	{#snippet template()}
		<StorageTopology
			logPlatform={createFakeLogPlatform({ scenario: 'token-ready', delay: 80 })}
			settings={createFakeSettings({ access: () => platform, latency: 100 })}
			access={platform}
		/>
	{/snippet}
</Story>

<Story
	name="r2_sql selected"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('stor.status.title'));
		await expect(canvas.getByText(t('stor.engine.r2_sql'))).toBeInTheDocument();
		await expect(canvas.getByText(t('stor.source.kv'))).toBeInTheDocument();
	}}
>
	{#snippet template()}
		<StorageTopology
			logPlatform={createFakeLogPlatform({ scenario: 'r2-sql', delay: 80 })}
			settings={createFakeSettings({
				access: () => platform,
				latency: 100,
				stored: { platform: { 'log-storage.archive_query_engine': 'r2_sql' } }
			})}
			access={platform}
		/>
	{/snippet}
</Story>

<Story
	name="r2_sql selected without the token"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('stor.warn.tokenMissing'));
		await expect(canvas.getByText(t('stor.token.missing'))).toBeInTheDocument();
	}}
>
	{#snippet template()}
		<StorageTopology
			logPlatform={createFakeLogPlatform({ scenario: 'r2-sql-no-token', delay: 80 })}
			settings={createFakeSettings({
				access: () => platform,
				latency: 100,
				stored: { platform: { 'log-storage.archive_query_engine': 'r2_sql' } }
			})}
			access={platform}
		/>
	{/snippet}
</Story>

<Story
	name="Manifests over the threshold"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('stor.manifests.due'));
		await expect(canvas.getByText('34 / 16')).toBeInTheDocument();
		await expect(canvas.getByText(t('stor.manifests.never'))).toBeInTheDocument();
	}}
>
	{#snippet template()}
		<StorageTopology
			logPlatform={createFakeLogPlatform({ scenario: 'manifests-due', delay: 80 })}
			settings={createFakeSettings({ access: () => platform, latency: 100 })}
			access={platform}
		/>
	{/snippet}
</Story>

<Story
	name="Token not deployed yet"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('stor.warn.tokenMissingPick'));
	}}
>
	{#snippet template()}
		<StorageTopology
			logPlatform={createFakeLogPlatform({ scenario: 'healthy', delay: 80 })}
			settings={createFakeSettings({ access: () => platform, latency: 100 })}
			access={platform}
		/>
	{/snippet}
</Story>

<Story
	name="Archive in scheduled mode"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('stor.mode.scheduled'));
	}}
>
	{#snippet template()}
		<StorageTopology
			logPlatform={createFakeLogPlatform({ scenario: 'scheduled', delay: 80 })}
			settings={createFakeSettings({ access: () => platform, latency: 100 })}
			access={platform}
		/>
	{/snippet}
</Story>

<Story
	name="State cannot be read"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('stor.loadFailed'));
		// The settings stay editable.
		await expect(
			(await canvas.findAllByText(t('set.k.log-storage.d1_retention_days')))[0]
		).toBeVisible();
	}}
>
	{#snippet template()}
		<StorageTopology
			logPlatform={createFakeLogPlatform({ fail: 500 })}
			settings={createFakeSettings({ access: () => platform, latency: 100 })}
			access={platform}
		/>
	{/snippet}
</Story>

<Story
	name="Without permission to read the state"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findAllByText(t('set.k.log-storage.d1_retention_days'));
		await expect(canvas.queryByText(t('stor.status.title'))).toBeNull();
	}}
>
	{#snippet template()}
		<StorageTopology
			logPlatform={createFakeLogPlatform({ scenario: 'token-ready' })}
			settings={createFakeSettings({ access: () => noOverview, latency: 100 })}
			access={noOverview}
		/>
	{/snippet}
</Story>

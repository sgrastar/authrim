<script lang="ts">
	import type { AdminAccess } from '#lib/access/access.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import type {
		ListedSetting,
		SettingHandling,
		SettingsListGroup
	} from '#lib/settings/all-settings.js';
	import { settingText } from '#lib/settings/setting-text.js';
	import { fieldOf, metaOf } from '#lib/settings/settings-model.js';
	import type { SettingsContent } from '#lib/settings/SettingsPage.svelte';
	import { navItemLevel } from '#lib/shell/nav-access.js';
	import { navHref } from '#lib/shell/nav.js';
	import DetailItem from '#lib/ui/patterns/DetailItem.svelte';
	import DetailList from '#lib/ui/patterns/DetailList.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import Link from '#lib/ui/primitives/Link.svelte';
	import OnOff from '#lib/ui/primitives/OnOff.svelte';
	import {
		effectiveOf,
		FIELDS_AT_A_TIME,
		handlingNow,
		readValue,
		type ReadSource
	} from './all-settings-view';

	/**
	 * One page's settings in the list: first the ones changed here, then the ones only shown, each
	 * kind under a line saying where it is changed.
	 */
	interface Props {
		view: SettingsContent;
		group: SettingsListGroup;
		settings: readonly ListedSetting[];
		/** Unsaved, refused or invalid: drawn even past the first fields. */
		needsAttention: (setting: ListedSetting) => boolean;
		who: AdminAccess;
	}

	let { view, group, settings, needsAttention, who }: Props = $props();

	let all = $state(false);

	const handledAs = (handling: SettingHandling) =>
		settings.filter((setting) => handlingNow(setting, view.values, view.saved) === handling);
	const here = $derived(handledAs('here'));
	const fields = $derived(
		all ? here : here.filter((setting, i) => i < FIELDS_AT_A_TIME || needsAttention(setting))
	);
	const manual = $derived(handledAs('manual'));
	const onPage = $derived(handledAs('page'));
	const platform = $derived(handledAs('platform'));

	/** The page's address, for an admin who can open it. */
	const href = $derived.by(() => {
		const { item, kind, area } = group;
		if (!item || (kind === 'platform' && !who.platform)) return undefined;
		return navItemLevel(item, who, kind) === 'none' ? undefined : navHref(kind, area, item.id);
	});

	function sourceText(source: ReadSource): string {
		switch (source) {
			case 'platform':
				return t('inherit.usingDefault', { source: t('inherit.sourcePlatform') });
			case 'deployment':
				return t('inherit.usingDeployment');
			default:
				return t('inherit.usingDefault', { source: t('inherit.sourceBuiltIn') });
		}
	}
</script>

{#snippet values(list: readonly ListedSetting[])}
	<DetailList ruled>
		{#each list as setting (setting.key)}
			{@const meta = metaOf(setting.key)!}
			{@const entry = view.values[fieldOf(setting.key)]}
			{@const { value, source } = effectiveOf(setting.key, setting.category, view.loaded, entry)}
			<DetailItem label={t(settingText(setting.key).label)}>
				<span class="body__value">
					{#if meta.type === 'boolean'}
						<OnOff on={value === true} />
					{:else}
						<span>{readValue(setting.key, meta, value)}</span>
					{/if}
					{#if meta.status === 'in_development'}
						<Badge>{t('settings.badge.inDevelopment')}</Badge>
					{:else if entry.locked}
						<Badge>{t('settings.badge.locked')}</Badge>
					{:else if source === 'tenant'}
						<Badge>{t('settings.badge.here')}</Badge>
					{/if}
					{#if source !== 'tenant'}<span class="body__source">{sourceText(source)}</span>{/if}
				</span>
			</DetailItem>
		{/each}
	</DetailList>
{/snippet}

{#snippet part(title: string, list: readonly ListedSetting[], to?: string)}
	{#if list.length > 0}
		<section class="body__part">
			<header class="body__head">
				<h3>{title}</h3>
				{#if to}
					<Link href={to} standalone>{t('allset.open', { page: t(group.label) })}</Link>
				{/if}
			</header>
			{@render values(list)}
		</section>
	{/if}
{/snippet}

<div class="body">
	{#if here.length > 0}
		<div>
			{@render view.rows(
				{ id: group.id, title: group.label, settings: [] },
				fields.map(({ key, decimal }) => ({ key, depth: 'primary', decimal }))
			)}
			{#if fields.length < here.length}
				<div class="body__more">
					<Button size="sm" onclick={() => (all = true)}
						>{t('allset.more', { n: here.length - fields.length })}</Button
					>
				</div>
			{/if}
		</div>
	{/if}
	{@render part(t('allset.part.page'), onPage, href)}
	{@render part(t('allset.part.manual'), manual)}
	{@render part(
		t('allset.part.platform'),
		platform,
		platform.some((setting) => setting.onPage) ? href : undefined
	)}
</div>

<style>
	/* One name column for the fields and the values below them. */
	.body {
		display: grid;
		gap: var(--space-section);
		container-type: inline-size;
		--row-name-col: calc((100cqi - var(--space-columns)) * 0.4);
	}

	.body__part {
		display: grid;
		gap: var(--space-related);
	}

	.body__head {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		justify-content: space-between;
		gap: 4px 16px;
	}

	h3 {
		margin: 0;
		color: var(--text-secondary);
		font-size: var(--fs-label);
		font-weight: var(--fw-semibold);
	}

	.body__value {
		display: inline-flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 4px 8px;
		min-width: 0;
		overflow-wrap: anywhere;
	}

	.body__source {
		color: var(--text-muted);
		font-size: var(--fs-caption);
		font-weight: var(--fw-regular);
	}

	.body__more {
		padding-top: var(--space-related);
	}
</style>

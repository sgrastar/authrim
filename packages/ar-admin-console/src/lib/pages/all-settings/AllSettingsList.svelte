<script lang="ts">
	import { SvelteSet } from 'svelte/reactivity';
	import type { AdminAccess } from '#lib/access/access.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import type { ListedSetting, SettingsListGroup } from '#lib/settings/all-settings.js';
	import { settingText } from '#lib/settings/setting-text.js';
	import { fieldOf } from '#lib/settings/settings-model.js';
	import type { SettingsContent } from '#lib/settings/SettingsPage.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import Disclosure from '#lib/ui/patterns/Disclosure.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import FilterBar from '#lib/ui/patterns/FilterBar.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Checkbox from '#lib/ui/primitives/Checkbox.svelte';
	import SearchField from '#lib/ui/primitives/SearchField.svelte';
	import SettingsGroupBody from './SettingsGroupBody.svelte';
	import { effectiveOf, groupsToOpen, isChanged, matchesQuery } from './all-settings-view';

	/**
	 * The list itself: one card per header category, one closed box per page, and a search over
	 * names, descriptions and API keys. Only open boxes draw their settings.
	 */
	interface Props {
		view: SettingsContent;
		groups: readonly SettingsListGroup[];
		who: AdminAccess;
	}

	let { view, groups, who }: Props = $props();

	let typed = $state('');
	let query = $state('');
	let tenantOnly = $state(false);
	/** Boxes the admin opened or closed since the filter last changed. */
	let byHand = $state<Record<string, boolean>>({});
	/** Boxes that have been open: they stay drawn, so a closed one still marks unsaved changes. */
	const drawn = new SvelteSet<string>();

	const active = $derived(query !== '' || tenantOnly);

	function narrow(change: () => void): void {
		change();
		byHand = {};
		drawn.clear();
	}

	function clear(): void {
		narrow(() => {
			typed = '';
			query = '';
			tenantOnly = false;
		});
	}

	function setHere(setting: ListedSetting): boolean {
		const entry = view.values[fieldOf(setting.key)];
		return (
			entry.here ||
			effectiveOf(setting.key, setting.category, view.loaded, entry).source === 'tenant'
		);
	}

	function matches(setting: ListedSetting): boolean {
		if (tenantOnly && !setHere(setting)) return false;
		if (query === '') return true;
		const text = settingText(setting.key);
		return matchesQuery(
			[t(text.label), text.description && t(text.description), setting.key],
			query
		);
	}

	/**
	 * Unsaved, refused, or holding text that does not fit: kept in view whatever the filter, so
	 * Save never sends it unseen and typed text is never lost.
	 */
	const needsAttention = (setting: ListedSetting) =>
		view.invalid.has(setting.key) ||
		setting.key in view.refusals ||
		isChanged(setting.key, view.values, view.saved);

	const shown = $derived(
		groups
			.map((group) => {
				const loaded = group.settings.filter((setting) => fieldOf(setting.key) in view.values);
				return {
					group,
					settings: active
						? loaded.filter((setting) => matches(setting) || needsAttention(setting))
						: loaded,
					attention: loaded.some(needsAttention)
				};
			})
			.filter(({ settings }) => settings.length > 0)
	);
	const total = $derived(shown.reduce((sum, { settings }) => sum + settings.length, 0));
	const opened = $derived(
		active
			? groupsToOpen(shown.map(({ group, settings }) => ({ id: group.id, size: settings.length })))
			: new Set<string>()
	);

	const areas = $derived.by(() => {
		const list: { id: string; label: string; boxes: typeof shown }[] = [];
		for (const box of shown) {
			let area = list.find((candidate) => candidate.id === box.group.area);
			if (!area) {
				area = { id: box.group.area, label: t(box.group.areaLabel), boxes: [] };
				list.push(area);
			}
			area.boxes.push(box);
		}
		return list;
	});

	const isOpen = (box: (typeof shown)[number]) =>
		byHand[box.group.id] ?? (box.attention || opened.has(box.group.id));

	/** A box does not close over text that does not fit: the click leads to that field instead. */
	const holdOpen = (box: (typeof shown)[number]) => (event: MouseEvent) => {
		if (!box.settings.some((setting) => view.invalid.has(setting.key))) return;
		if (!(event.target as Element).closest('summary')) return;
		event.preventDefault();
		event.stopPropagation();
		(event.currentTarget as Element).querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
	};

	function toggle(id: string, open: boolean): void {
		byHand[id] = open;
		drawn.add(id);
	}
</script>

<div class="all-settings">
	<FilterBar results={total} {active} onclear={clear}>
		{#snippet search()}
			<SearchField
				size="sm"
				label={t('allset.search')}
				placeholder={t('allset.search.placeholder')}
				bind:value={typed}
				onsearch={(next) => next !== query && narrow(() => (query = next))}
			/>
		{/snippet}
		<Checkbox
			size="sm"
			checked={tenantOnly}
			onchange={(event) => {
				const { checked } = event.currentTarget;
				narrow(() => (tenantOnly = checked));
			}}>{t('allset.tenantOnly')}</Checkbox
		>
	</FilterBar>

	{#each areas as area (area.id)}
		<Card title={area.label}>
			<div class="all-settings__boxes">
				{#each area.boxes as box (box.group.id)}
					{@const { id, label } = box.group}
					{@const set = box.settings.filter(setHere).length}
					<div role="presentation" onclickcapture={holdOpen(box)}>
						<Disclosure
							boxed
							title={t(label)}
							description={t('allset.count', { n: box.settings.length })}
							bind:open={() => isOpen(box), (open) => toggle(id, open)}
						>
							{#snippet meta()}
								{#if set > 0}<Badge>{t('settings.setHere', { n: set })}</Badge>{/if}
							{/snippet}
							{#if isOpen(box) || drawn.has(id)}
								<SettingsGroupBody
									{view}
									group={box.group}
									settings={box.settings}
									{needsAttention}
									{who}
								/>
							{/if}
						</Disclosure>
					</div>
				{/each}
			</div>
		</Card>
	{:else}
		<Card>
			<EmptyState
				icon="search"
				title={t('allset.empty.title')}
				description={t('allset.empty.body')}
			/>
		</Card>
	{/each}
</div>

<style>
	.all-settings {
		display: grid;
		gap: var(--space-section);
	}

	.all-settings__boxes {
		display: grid;
		gap: var(--space-related);
	}
</style>

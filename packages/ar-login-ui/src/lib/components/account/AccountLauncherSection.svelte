<script lang="ts">
	/** Loads the account's launchers and saves favourites for the launcher widget. */
	import { onMount } from 'svelte';
	import { LL } from '$i18n/i18n-svelte';
	import { accountAPI, type AccountLauncher } from '#lib/api/account.js';
	import { launchersInSlot } from './account-launcher-filter.js';
	import AccountLauncherWidget from './widgets/AccountLauncherWidget.svelte';
	import type { AccountWidgetHeadingLevel } from './widgets/types';

	let {
		title = '',
		headingLevel = 2,
		launcherIds,
		showTitle = true,
		showSearch = false,
		showFavorites = false
	}: {
		title?: string;
		headingLevel?: AccountWidgetHeadingLevel;
		/** The launchers this slot shows, by id; absent: every launcher the account may open. */
		launcherIds?: readonly string[];
		showTitle?: boolean;
		showSearch?: boolean;
		showFavorites?: boolean;
	} = $props();

	let launchers = $state<AccountLauncher[]>([]);
	let loading = $state(true);
	let error = $state('');
	let favoriteError = $state('');
	let favoriteLoading = $state<string[]>([]);

	async function loadLaunchers() {
		loading = true;
		error = '';
		favoriteError = '';
		const result = await accountAPI.getLaunchers();
		if (result.error) {
			error = $LL.account_launcherLoadFailed();
		} else {
			const all = result.data?.launchers ?? [];
			launchers = launchersInSlot(all, launcherIds);
		}
		loading = false;
	}

	async function toggleFavorite(launcher: AccountLauncher) {
		if (favoriteLoading.includes(launcher.id)) return;
		favoriteError = '';
		favoriteLoading = [...favoriteLoading, launcher.id];
		const nextFavorite = !launcher.favorite;
		const result = await accountAPI.setLauncherFavorite(launcher.id, nextFavorite);
		if (!result.error) {
			launchers = launchers.map((entry) =>
				entry.id === launcher.id ? { ...entry, favorite: nextFavorite } : entry
			);
		} else {
			favoriteError = $LL.account_launcherFavoriteUpdateFailed();
		}
		favoriteLoading = favoriteLoading.filter((id) => id !== launcher.id);
	}

	onMount(() => void loadLaunchers());
</script>

<AccountLauncherWidget
	{launchers}
	{loading}
	{error}
	{favoriteError}
	{favoriteLoading}
	{title}
	{headingLevel}
	{showTitle}
	{showSearch}
	{showFavorites}
	onRetry={loadLaunchers}
	onToggleFavorite={toggleFavorite}
/>

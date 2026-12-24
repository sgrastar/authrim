<script lang="ts">
	import { hasPermission, settingsLevel, type AdminAccess } from '#lib/access/access.js';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import type { AccountLifecycleClient } from '#lib/api/account-lifecycle.js';
	import type { SettingsClient } from '#lib/api/settings.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { LIFECYCLE } from '#lib/settings/placement.js';
	import SettingsPage from '#lib/settings/SettingsPage.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import GuestAccountsCard from './GuestAccountsCard.svelte';
	import GuestRetentionCard from './GuestRetentionCard.svelte';

	/**
	 * Users → Account lifecycle: the open tenant's guest accounts, applying the saved guest
	 * retention to existing ones, then the settings for guests, unfinished sign-ups and deleted
	 * accounts (`LIFECYCLE`). The guest API takes the `account-lifecycle` settings permissions.
	 */
	interface Props {
		lifecycle: AccountLifecycleClient;
		settings: SettingsClient;
		tenantId: string;
		userHref: (userId: string) => string;
		/** Who is looking; the signed-in admin unless given (Storybook). */
		access?: AdminAccess;
	}

	let { lifecycle, settings, tenantId, userHref, access }: Props = $props();
	const who = $derived(access ?? adminAccess.current);
	const level = $derived(settingsLevel(who, 'account-lifecycle', 'tenant'));
	const canRead = $derived(level !== 'none' && hasPermission(who, 'admin:settings:read'));
	const canApply = $derived(level === 'edit' && hasPermission(who, 'admin:settings:write'));
	const linkTo = $derived(hasPermission(who, 'admin:users:read') ? userHref : undefined);

	let unsaved = $state(false);
	let saving = false;
	/** Saves of the settings so far: an open preview belongs to the setting before them. */
	let revision = $state(0);
	/** Times dates were applied: the account list is read again. */
	let applied = $state(0);

	function settingsState(state: { dirty: boolean; saving: boolean }): void {
		unsaved = state.dirty;
		if (saving && !state.saving) revision += 1;
		saving = state.saving;
	}
</script>

<Page>
	<PageHeader title={t(LIFECYCLE.title)} />
	{#if canRead}
		{#key applied}
			<GuestAccountsCard client={lifecycle} userHref={linkTo} />
		{/key}
		<GuestRetentionCard
			client={lifecycle}
			{canApply}
			userHref={linkTo}
			{unsaved}
			{revision}
			onapplied={() => (applied += 1)}
		/>
	{/if}
	<SettingsPage
		page={LIFECYCLE}
		client={settings}
		target={{ level: 'tenant', tenantId }}
		{access}
		framed={false}
		onstate={settingsState}
	/>
</Page>

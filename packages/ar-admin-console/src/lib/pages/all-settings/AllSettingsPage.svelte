<script lang="ts">
	import type { AdminAccess } from '#lib/access/access.js';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import type { SettingsClient } from '#lib/api/settings.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { settingsListFor, settingsListPage } from '#lib/settings/all-settings.js';
	import SettingsPage from '#lib/settings/SettingsPage.svelte';
	import { saveSubject } from '#lib/ui/save/save-subject.js';
	import AllSettingsList from './AllSettingsList.svelte';

	/**
	 * Settings → Behavior: every setting of the tenant in one searchable list. A setting that has a
	 * page of its own is shown with the way there; the others are changed here. Loading, access,
	 * saving per category and conflicts are SettingsPage's.
	 */
	interface Props {
		client: SettingsClient;
		tenantId: string;
		/** Who is looking; the signed-in admin unless given (Storybook). */
		access?: AdminAccess;
	}

	let { client, tenantId, access }: Props = $props();

	const who = $derived(access ?? adminAccess.current);
	const groups = $derived(settingsListFor(who));
	const page = $derived(settingsListPage(groups));
</script>

<SettingsPage
	{page}
	{client}
	target={{ level: 'tenant', tenantId }}
	{access}
	subject={saveSubject(t('nav.set.tenantConfig'))}
>
	{#snippet content(view)}
		<AllSettingsList {view} {groups} {who} />
	{/snippet}
</SettingsPage>

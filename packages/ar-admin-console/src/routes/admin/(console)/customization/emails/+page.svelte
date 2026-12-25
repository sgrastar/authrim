<script lang="ts">
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import { httpEmailSettings } from '#lib/api/email-settings.js';
	import { tenantScope } from '#lib/auth/tenant-scope.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { emailSettingsAccess } from '#lib/pages/email-settings/email-settings-model.js';
	import EmailSettingsPage from '#lib/pages/email-settings/EmailSettingsPage.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';

	const access = $derived(emailSettingsAccess(adminAccess.current));
	const pluginHref = (id: string) => `/admin/integrations/plugins/${encodeURIComponent(id)}`;
</script>

<svelte:head><title>{t('nav.custom.emails')} — {t('app.brand')}</title></svelte:head>

{#if !access.read}
	<EmptyState icon="lock" title={t('access.none.title')} description={t('access.none.body')} />
{:else if tenantScope.tenantId}
	{#key tenantScope.tenantId}
		<EmailSettingsPage
			client={httpEmailSettings(tenantScope.tenantId)}
			{pluginHref}
			deliveriesHref="/admin/monitoring/deliveries"
		/>
	{/key}
{/if}

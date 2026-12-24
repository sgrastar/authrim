<script lang="ts">
	import { untrack, type Snippet } from 'svelte';
	import type { AdminTeamClient, CrossTenantAdmins } from '#lib/api/admin-team.js';
	import { ApiError, isUnexposedRouteError } from '#lib/api/api-error.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import Page from '#lib/ui/templates/Page.svelte';

	/**
	 * What every page of the platform's administrators and their roles starts with: they belong
	 * to the deployment's default tenant, whichever tenant the console has selected, so that
	 * tenant is read first and handed to the page. Without the right to see them, says so.
	 *
	 * The Admin API names the default tenant only with the list of administrators elsewhere
	 * (`admin:admin_users:read`), so every page here needs that permission, the roles' too. Without
	 * the tenant confirmed, no page is shown (and so nothing that writes).
	 */
	interface Props {
		client: Pick<AdminTeamClient, 'crossTenantAdmins'>;
		/** The admin may see the page. */
		allowed: boolean;
		title: string;
		/** Why the page cannot be shown, when the API refuses to name the default tenant. */
		refusedNote?: string;
		children: Snippet<[CrossTenantAdmins]>;
	}

	let { client, allowed, title, refusedNote, children }: Props = $props();

	let home = $state<CrossTenantAdmins | null>(null);
	let phase = $state<'loading' | 'refused' | 'unexposed' | 'failed'>('loading');

	async function load() {
		phase = 'loading';
		try {
			home = await client.crossTenantAdmins();
		} catch (error) {
			phase = isUnexposedRouteError(error)
				? 'unexposed'
				: error instanceof ApiError && error.status === 403
					? 'refused'
					: 'failed';
		}
	}

	$effect(() => {
		if (allowed) untrack(() => void load());
	});
</script>

{#if allowed && home}
	{@render children(home)}
{:else}
	<Page>
		<PageHeader {title} />
		{#if !allowed || phase === 'unexposed'}
			<EmptyState icon="lock" title={t('access.none.title')} />
		{:else if phase === 'refused'}
			<EmptyState icon="lock" title={t('access.none.title')} description={refusedNote} />
		{:else if phase === 'loading'}
			<LoadingState label={t('common.loading')} />
		{:else}
			<EmptyState icon="warningCircle" title={t('pa.home.failed')}>
				{#snippet action()}
					<Button size="sm" onclick={load}>{t('common.retry')}</Button>
				{/snippet}
			</EmptyState>
		{/if}
	</Page>
{/if}

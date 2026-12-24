<script lang="ts">
	import { untrack } from 'svelte';
	import { settingsLevel, widest, type AdminAccess } from '#lib/access/access.js';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import type { AdminTeamClient } from '#lib/api/admin-team.js';
	import { ApiError, isUnexposedRouteError } from '#lib/api/api-error.js';
	import type { SettingsClient } from '#lib/api/settings.js';
	import type { SupportActionInfo, SupportOpsClient } from '#lib/api/support-ops.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { categoriesOf, SUPPORT } from '#lib/settings/placement.js';
	import SettingsPage from '#lib/settings/SettingsPage.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import SupportActionsCard from './SupportActionsCard.svelte';
	import SupportCountCard from './SupportCountCard.svelte';
	import SupportRequestsCard from './SupportRequestsCard.svelte';
	import { supportAccess } from './support-model';

	/**
	 * Users → Support actions: the actions on many accounts that need approval (which there are,
	 * how many accounts one would reach, the requests made so far), then the settings of passkey
	 * registration links and of approvals (`SUPPORT`). It reads only: actions are requested,
	 * approved and run through the Admin API. Each part shows for admins the API lets read it.
	 */
	interface Props {
		support: SupportOpsClient;
		team: Pick<AdminTeamClient, 'listAdmins'>;
		settings: SettingsClient;
		tenantId: string;
		/** Who is looking; the signed-in admin unless given (Storybook). */
		access?: AdminAccess;
	}

	let { support, team, settings, tenantId, access }: Props = $props();
	const who = $derived(access ?? adminAccess.current);
	const can = $derived(supportAccess(who));
	// With nothing else to show, the settings part says the page cannot be used.
	const showSettings = $derived(
		(!can.registry && !can.requests) ||
			widest(categoriesOf(SUPPORT).map((category) => settingsLevel(who, category, 'tenant'))) !==
				'none'
	);

	let actions = $state<SupportActionInfo[]>([]);
	let phase = $state<'loading' | 'ready' | 'forbidden' | 'unavailable' | 'failed'>('loading');
	/** Counting asks what a suspension would reach, so it goes with that action. */
	const canCount = $derived(
		phase === 'ready' && can.count && actions.some((action) => action.name === 'suspend')
	);

	async function load() {
		phase = 'loading';
		try {
			actions = (await support.registry()).filter((action) => action.implemented);
			phase = 'ready';
		} catch (failure) {
			phase =
				failure instanceof ApiError && failure.forbidden
					? 'forbidden'
					: isUnexposedRouteError(failure)
						? 'unavailable'
						: 'failed';
		}
	}
	$effect(() => {
		if (can.registry) untrack(() => void load());
	});
</script>

<Page>
	<PageHeader title={t(SUPPORT.title)} />
	{#if can.registry}
		{#if phase === 'ready'}
			<SupportActionsCard {actions} />
		{:else}
			<Card title={t('sop.actions.title')}>
				{#if phase === 'loading'}
					<LoadingState label={t('common.loading')} />
				{:else if phase === 'forbidden'}
					<EmptyState icon="lock" title={t('sop.actions.forbidden')} />
				{:else if phase === 'unavailable'}
					<EmptyState icon="info" title={t('sop.actions.unavailable')} />
				{:else}
					<EmptyState
						icon="warning"
						title={t('load.error.title')}
						description={t('load.error.body')}
					>
						{#snippet action()}<Button onclick={load}>{t('load.retry')}</Button>{/snippet}
					</EmptyState>
				{/if}
			</Card>
		{/if}
	{/if}
	{#if canCount}
		<SupportCountCard client={support} />
	{/if}
	{#if can.requests}
		<SupportRequestsCard
			client={support}
			team={can.admins ? team : undefined}
			canReadResult={can.result}
		/>
	{/if}
	{#if showSettings}
		<SettingsPage
			page={SUPPORT}
			client={settings}
			target={{ level: 'tenant', tenantId }}
			{access}
			framed={false}
		/>
	{/if}
</Page>

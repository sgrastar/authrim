<script lang="ts">
	import { untrack } from 'svelte';
	import { ApiError } from '#lib/api/api-error.js';
	import type { AgentGrant, ConsoleAgentsClient } from '#lib/api/console-agents.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import ConfirmDialog from '#lib/ui/patterns/ConfirmDialog.svelte';
	import DangerZone from '#lib/ui/patterns/DangerZone.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import BackLink from '#lib/ui/primitives/BackLink.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import { adminNames, type AdminLookup } from './admin-names';
	import {
		consoleAgentsErrorKey,
		shownStatus,
		type ConsoleAgentsAccess
	} from './console-agents-model';
	import GrantFacts from './GrantFacts.svelte';
	import GrantHistory from './GrantHistory.svelte';
	import GrantStatusBadge from './GrantStatusBadge.svelte';

	/**
	 * Platform → Administrators → Console agents → one grant: what the agent may do and for whom,
	 * its history, and stopping it for a while or for good. The API revokes an active grant only,
	 * so a suspended one says that it has to be resumed first.
	 */
	interface Props {
		client: ConsoleAgentsClient;
		admins: AdminLookup;
		grantId: string;
		access: ConsoleAgentsAccess;
		listHref: string;
		elevationsHref: string;
	}

	let { client, admins, grantId, access, listHref, elevationsHref }: Props = $props();

	let grant = $state<AgentGrant | null>(null);
	let phase = $state<'loading' | 'ready' | 'notFound' | 'forbidden' | 'failed'>('loading');
	let names = $state<ReadonlyMap<string, string>>(new Map());
	let asking = $state<'suspend' | 'resume' | null>(null);
	let busy = $state(false);
	let revision = $state(0);

	const status = $derived(grant ? shownStatus(grant) : null);

	async function load(quiet = false) {
		if (!quiet) phase = 'loading';
		try {
			grant = await client.getGrant(grantId);
			phase = 'ready';
		} catch (failure) {
			grant = null;
			const code = failure instanceof ApiError ? failure.status : 0;
			phase = code === 404 ? 'notFound' : code === 403 ? 'forbidden' : 'failed';
		}
	}

	$effect(() => {
		void grantId;
		untrack(() => {
			if (!access.read) return;
			void load();
			if (access.admins) void adminNames(admins).then((found) => (names = found));
		});
	});

	const DONE = {
		suspend: 'cag.toast.suspended',
		resume: 'cag.toast.resumed',
		revoke: 'cag.toast.revoked'
	} as const;

	async function act(action: 'suspend' | 'resume' | 'revoke') {
		if (busy) return;
		busy = true;
		try {
			await client[action](grantId);
			toast.success(t(DONE[action]));
		} catch (failure) {
			toast.error(t(consoleAgentsErrorKey(failure)));
		}
		// After a refusal too: the grant may have changed since it was read.
		await load(true);
		revision += 1;
		asking = null;
		busy = false;
	}
</script>

<Page>
	<PageHeader title={grant?.clientId ?? t('nav.pa.agents')}>
		{#snippet back()}<BackLink href={listHref}>{t('cag.d.back')}</BackLink>{/snippet}
		{#snippet badges()}{#if grant}<GrantStatusBadge {grant} />{/if}{/snippet}
		{#snippet actions()}
			{#if access.elevations}
				<Button href={elevationsHref}>{t('nav.pv.elevations')}</Button>
			{/if}
			{#if grant && access.write}
				{#if grant.status === 'active'}
					<Button disabled={busy} onclick={() => (asking = 'suspend')}>{t('cag.suspend')}</Button>
				{:else if grant.status === 'suspended'}
					<Button variant="primary" disabled={busy} onclick={() => (asking = 'resume')}
						>{t('cag.resume')}</Button
					>
				{/if}
			{/if}
		{/snippet}
	</PageHeader>

	{#if !access.read || phase === 'forbidden'}
		<EmptyState icon="lock" title={t('access.none.title')} />
	{:else if phase === 'loading'}
		<LoadingState label={t('common.loading')} />
	{:else if phase === 'notFound'}
		<EmptyState icon="robot" title={t('cag.d.notFound')} />
	{:else if phase === 'failed' || !grant}
		<EmptyState icon="warningCircle" title={t('cag.d.failed')}>
			{#snippet action()}
				<Button size="sm" onclick={() => void load()}>{t('common.retry')}</Button>
			{/snippet}
		</EmptyState>
	{:else}
		{#if status === 'expired'}
			<Callout tone="warning">{t('cag.d.expiredNote')}</Callout>
		{:else if status === 'suspended'}
			<Callout tone="warning">{t('cag.d.suspendedNote')}</Callout>
		{:else if status === 'active' && grant.consentCurrent === false}
			<Callout tone="warning">
				{t(
					grant.delegationMode === 'admin_pre_authorized'
						? 'cag.d.preauthorizationNeeded'
						: 'cag.d.consentNeeded'
				)}
			</Callout>
		{/if}

		<GrantFacts {grant} {names} />
		<GrantHistory {client} {grantId} {names} {revision} />

		{#if access.revoke && grant.status === 'active'}
			<DangerZone
				title={t('cag.revoke.title')}
				description={t('cag.revoke.desc')}
				actionLabel={t('cag.revoke')}
				confirmTitle={t('cag.revoke.confirmTitle', { name: grant.clientId })}
				confirmBody={t('cag.revoke.confirmBody')}
				disabled={busy}
				onconfirm={() => act('revoke')}
			/>
		{:else if access.revoke && grant.status === 'suspended'}
			<Card title={t('cag.revoke.title')}>{t('cag.revoke.suspended')}</Card>
		{/if}
	{/if}
</Page>

<ConfirmDialog
	open={asking !== null}
	title={t(asking === 'resume' ? 'cag.resume.title' : 'cag.suspend.title')}
	body={t(asking === 'resume' ? 'cag.resume.body' : 'cag.suspend.body')}
	confirmLabel={t(asking === 'resume' ? 'cag.resume' : 'cag.suspend')}
	{busy}
	onconfirm={() => asking && void act(asking)}
	oncancel={() => (asking = null)}
/>

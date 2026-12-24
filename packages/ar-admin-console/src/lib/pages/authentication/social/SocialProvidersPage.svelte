<script lang="ts">
	import { untrack } from 'svelte';
	import type { AdminAccess } from '#lib/access/access.js';
	import { StepUpCancelledError } from '#lib/api/admin-step-up.js';
	import { ApiError } from '#lib/api/api-error.js';
	import type { ExternalProvider, ExternalProvidersClient } from '#lib/api/external-providers.js';
	import type { SettingsClient } from '#lib/api/settings.js';
	import type { TenantInfoClient } from '#lib/api/tenant-info.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { SOCIAL } from '#lib/settings/placement.js';
	import SettingsPage from '#lib/settings/SettingsPage.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import ConfirmDialog from '#lib/ui/patterns/ConfirmDialog.svelte';
	import DataTable, { type Column } from '#lib/ui/patterns/DataTable.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import CopyButton from '#lib/ui/primitives/CopyButton.svelte';
	import IconButton from '#lib/ui/primitives/IconButton.svelte';
	import Link from '#lib/ui/primitives/Link.svelte';
	import Toggle from '#lib/ui/primitives/Toggle.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import AddSocialProviderDialog from './AddSocialProviderDialog.svelte';
	import { addressOf, callbackUri, hostOf, isSocial, socialKind } from './social-model';

	/**
	 * Authentication → Social connections: an entrance to the tenant's consumer sign-in providers.
	 * They are upstream providers of service flows, shown here when they are social ones, and are
	 * edited there: a row, and a provider just added, open their service flow (`onopen`). The
	 * account creation settings that apply to every external provider follow the list.
	 */
	interface Props {
		client: ExternalProvidersClient;
		info: TenantInfoClient;
		settings: SettingsClient;
		tenantId: string;
		canRead: boolean;
		canWrite: boolean;
		canDelete: boolean;
		serviceFlowsHref: string;
		/** Opens the provider's service flow. */
		onopen: (id: string) => void;
		/** Who is looking, for the settings; the signed-in admin unless given (Storybook). */
		access?: AdminAccess;
	}

	let {
		client,
		info,
		settings,
		tenantId,
		canRead,
		canWrite,
		canDelete,
		serviceFlowsHref,
		onopen,
		access
	}: Props = $props();

	let providers = $state<ExternalProvider[]>([]);
	let issuer = $state('');
	let phase = $state<'loading' | 'ready' | 'forbidden' | 'failed'>('loading');
	let adding = $state(false);
	let removing = $state<ExternalProvider | null>(null);
	/** A change is on its way: the list takes no other one meanwhile. */
	let busy = $state(false);

	async function load() {
		phase = 'loading';
		if (!canRead) {
			phase = 'forbidden';
			return;
		}
		try {
			providers = await client.list();
			phase = 'ready';
		} catch (failure) {
			phase = failure instanceof ApiError && failure.forbidden ? 'forbidden' : 'failed';
		}
	}

	$effect(() => {
		untrack(() => {
			void load();
			// Only for the callback addresses: without it the page still works.
			info
				.get(tenantId)
				.then((tenant) => (issuer = tenant.issuer))
				.catch(() => {});
		});
	});

	const rows = $derived(providers.filter(isSocial));
	const taken = $derived(providers.flatMap((provider) => [provider.id, provider.slug]));
	const redirectOf = (provider: ExternalProvider) =>
		callbackUri(issuer, provider.slug || provider.id);

	function failed(failure: unknown) {
		if (failure instanceof StepUpCancelledError) toast.error(t('settings.stepUpCancelled'));
		else if (failure instanceof ApiError && failure.status === 409) {
			toast.error(t('soc.error.conflict'));
			void load();
		} else
			toast.error(
				t(
					failure instanceof ApiError && failure.forbidden
						? 'soc.error.forbidden'
						: 'soc.error.change'
				)
			);
	}

	/** The switch takes effect at once; it goes back when the change was not made. */
	async function setEnabled(provider: ExternalProvider, enabled: boolean) {
		if (busy) return;
		busy = true;
		provider.enabled = enabled;
		try {
			const saved = await client.update(provider.id, {
				enabled,
				expected_updated_at: provider.updatedAt
			});
			providers = providers.map((other) => (other.id === saved.id ? saved : other));
			toast.success(t(enabled ? 'soc.toast.enabled' : 'soc.toast.disabled', { name: saved.name }));
		} catch (failure) {
			provider.enabled = !enabled;
			failed(failure);
		} finally {
			busy = false;
		}
	}

	async function remove() {
		const target = removing;
		if (!target || busy) return;
		busy = true;
		try {
			await client.remove(target.id);
			providers = providers.filter((provider) => provider.id !== target.id);
			toast.success(t('soc.toast.deleted', { name: target.name }));
		} catch (failure) {
			failed(failure);
		} finally {
			removing = null;
			busy = false;
		}
	}

	const columns = $derived<Column[]>([
		{ key: 'name', label: t('soc.col.name') },
		{ key: 'type', label: t('soc.col.type'), width: '13%' },
		{ key: 'host', label: t('soc.col.host'), width: '22%' },
		{ key: 'redirect', label: t('soc.col.redirect'), width: '14%' },
		{ key: 'enabled', label: t('soc.col.enabled'), width: '10%' },
		...(canDelete ? [{ key: 'actions', label: t('soc.col.actions'), width: '9%' }] : [])
	]);
</script>

{#snippet cell(row: ExternalProvider, column: Column)}
	{#if column.key === 'name'}
		<strong>{row.name}</strong>
	{:else if column.key === 'type'}
		{socialKind(row)}
	{:else if column.key === 'host'}
		<code dir="ltr">{hostOf(addressOf(row)) || '—'}</code>
	{:else if column.key === 'redirect'}
		{#if redirectOf(row)}
			<CopyButton text={redirectOf(row)} label={`${t('soc.col.redirect')} (${row.name})`} />
		{:else}—{/if}
	{:else if column.key === 'enabled'}
		<Toggle
			label={t('soc.enable', { name: row.name })}
			checked={row.enabled}
			disabled={!canWrite || busy}
			onchange={(checked) => void setEnabled(row, checked)}
		/>
	{:else}
		<IconButton
			icon="trash"
			size="sm"
			label={t('soc.delete', { name: row.name })}
			disabled={busy}
			onclick={() => (removing = row)}
		/>
	{/if}
{/snippet}

<Page>
	<PageHeader title={t('nav.auth.social')}>
		{#snippet actions()}
			{#if canWrite && phase === 'ready'}
				<Button variant="primary" icon="plus" onclick={() => (adding = true)}>{t('soc.add')}</Button
				>
			{/if}
		{/snippet}
	</PageHeader>

	{#if phase === 'loading'}
		<LoadingState label={t('common.loading')} />
	{:else if phase === 'forbidden'}
		<EmptyState icon="lock" title={t('soc.noAccess')} />
	{:else if phase === 'failed'}
		<EmptyState icon="warningCircle" title={t('soc.loadFailed')}>
			{#snippet action()}
				<Button size="sm" onclick={load}>{t('common.retry')}</Button>
			{/snippet}
		</EmptyState>
	{:else}
		<Card title={t('soc.list.title')} description={t('soc.list.desc')} flush>
			{#snippet actions()}
				<Link href={serviceFlowsHref}>{t('soc.serviceFlows')}</Link>
			{/snippet}
			<DataTable
				caption={t('soc.list.title')}
				{columns}
				minWidth="760px"
				{rows}
				rowKey={(row) => row.id}
				onrowopen={(row) => onopen(row.id)}
				rowOpenLabel={(row) => t('soc.open', { name: row.name })}
				{cell}
			>
				{#snippet empty()}
					<EmptyState icon="link" title={t('soc.empty')} />
				{/snippet}
			</DataTable>
		</Card>
	{/if}

	<SettingsPage
		page={SOCIAL}
		client={settings}
		target={{ level: 'tenant', tenantId }}
		{access}
		framed={false}
	/>
</Page>

<AddSocialProviderDialog
	open={adding}
	{client}
	{taken}
	{issuer}
	{serviceFlowsHref}
	oncancel={() => (adding = false)}
	onadded={(provider) => {
		adding = false;
		toast.success(t('soc.toast.added', { name: provider.name }));
		onopen(provider.id);
	}}
/>
<ConfirmDialog
	open={removing !== null}
	tone="danger"
	title={t('soc.delete.title', { name: removing?.name ?? '' })}
	body={t('soc.delete.body')}
	confirmLabel={t('soc.delete.confirm')}
	{busy}
	onconfirm={remove}
	oncancel={() => (removing = null)}
/>

<style>
	code {
		font-family: var(--font-mono);
		font-size: var(--fs-small);
	}
</style>

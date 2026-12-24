<script lang="ts">
	import { untrack } from 'svelte';
	import { ApiError, isUnexposedRouteError } from '#lib/api/api-error.js';
	import {
		HOSTNAME_MAX,
		hostnameValid,
		normalizeHostname,
		type TenantDomain,
		type OwnTenantDomainsClient,
		type TenantDomainStatus,
		type TenantDomainsClient
	} from '#lib/api/tenant-domains.js';
	import type { Tenant, TenantsClient } from '#lib/api/tenants.js';
	import { t, type MessageKey } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import ConfirmDialog from '#lib/ui/patterns/ConfirmDialog.svelte';
	import DataTable, { type Column } from '#lib/ui/patterns/DataTable.svelte';
	import Disclosure from '#lib/ui/patterns/Disclosure.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import FormDialog from '#lib/ui/patterns/FormDialog.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import ActionMenu, { type MenuAction } from '#lib/ui/primitives/ActionMenu.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import Checkbox from '#lib/ui/primitives/Checkbox.svelte';
	import CopyButton from '#lib/ui/primitives/CopyButton.svelte';
	import Link from '#lib/ui/primitives/Link.svelte';
	import Select from '#lib/ui/primitives/Select.svelte';
	import TextField from '#lib/ui/primitives/TextField.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import { domainErrorText } from '../tenants/tenant-errors';

	/**
	 * Custom domains: each hostname with its state, which one is primary (the address tokens carry
	 * as `iss`), and for a domain not yet working the records its owner has to publish. Adding,
	 * making primary, checking and removing happen here. With `tenantId` it is one tenant's list
	 * (the tenant's page and Settings → Custom domains); without it, every tenant's, with a column
	 * saying which tenant each hostname goes to (Platform → Tenants → Custom domains).
	 */
	interface Props {
		client: OwnTenantDomainsClient & Partial<Pick<TenantDomainsClient, 'listAll'>>;
		tenantId?: string;
		/** Without `tenantId`: names the tenants and offers the ones a domain can be added to. */
		tenants?: Pick<TenantsClient, 'list'>;
		/** Without `tenantId`: the page of a tenant. */
		tenantHref?: (tenantId: string) => string;
		/** Domains can be added and changed. */
		canEdit: boolean;
		/** Domains can be removed (its own permission); as `canEdit` unless given. */
		canRemove?: boolean;
		/** The card's heading, where the page's own already says "Custom domains". */
		title?: string;
	}

	let {
		client,
		tenantId,
		tenants,
		tenantHref,
		canEdit,
		canRemove = canEdit,
		title
	}: Props = $props();

	const everyTenant = $derived(tenantId === undefined);
	const heading = $derived(title ?? t(everyTenant ? 'dom.all.title' : 'tn.dom.title'));
	/** Null until read, or when it could not be read: ids are shown and nothing can be added. */
	let directory = $state<Tenant[] | null>(null);
	const tenantOf = (id: string) => directory?.find((tenant) => tenant.id === id);
	const activeTenants = $derived(
		(directory ?? []).filter((tenant) => tenant.lifecycleState === 'active')
	);
	/** A tenant that is not running is left as it is (its own page offers no domain actions). */
	const editable = (domain: TenantDomain) =>
		(tenantOf(domain.tenantId)?.lifecycleState ?? 'active') === 'active';
	const canAdd = $derived(canEdit && (!everyTenant || activeTenants.length > 0));

	let domains = $state<TenantDomain[]>([]);
	let cloudflareConfigured = $state(false);
	let phase = $state<'loading' | 'ready' | 'forbidden' | 'unavailable' | 'failed'>('loading');
	let busy = $state(false);

	async function load(quiet = false) {
		if (!quiet) phase = 'loading';
		try {
			const [list, known] = await Promise.all([
				tenantId === undefined ? client.listAll!() : client.list(tenantId),
				tenantId === undefined && tenants
					? tenants.list().then(
							(result) => result.tenants,
							() => null
						)
					: null
			]);
			directory = known;
			domains = list.domains;
			cloudflareConfigured = list.cloudflareConfigured;
			phase = 'ready';
		} catch (failure) {
			if (quiet) {
				toast.error(t('tn.dom.loadFailed'));
				return;
			}
			phase =
				failure instanceof ApiError && failure.status === 403
					? 'forbidden'
					: isUnexposedRouteError(failure)
						? 'unavailable'
						: 'failed';
		}
	}

	$effect(() => {
		void tenantId;
		untrack(() => void load());
	});

	const STATUS_TONE: Record<TenantDomainStatus, 'success' | 'info' | 'warning' | 'danger'> = {
		active: 'success',
		pending: 'info',
		pending_manual: 'warning',
		failed: 'danger'
	};
	const statusKey = (domain: TenantDomain): MessageKey =>
		domain.isActive ? `tn.dom.status.${domain.status}` : 'tn.dom.status.inactive';
	const statusTone = (domain: TenantDomain) =>
		domain.isActive ? STATUS_TONE[domain.status] : 'neutral';
	const hasPrimary = (id: string) =>
		domains.some((domain) => domain.tenantId === id && domain.isPrimary);
	/** Refused by Cloudflare when added: removing and adding again is the way back. */
	const failed = $derived(
		domains.filter((domain) => domain.isActive && domain.status === 'failed')
	);
	/** Domains still waiting for their owner: what to publish, or what to set up by hand. */
	const waiting = $derived(
		domains.filter(
			(domain) => domain.isActive && domain.status !== 'active' && domain.status !== 'failed'
		)
	);

	const columns = $derived<Column[]>([
		{ key: 'hostname', label: t('tn.dom.col.hostname') },
		...(everyTenant ? [{ key: 'tenant', label: t('dom.col.tenant'), width: '28%' }] : []),
		{ key: 'status', label: t('tn.dom.col.status'), width: '22%' },
		{ key: 'actions', label: t('tn.dom.col.actions'), width: '56px', hideLabel: true }
	]);

	// ---- add
	let adding = $state(false);
	let hostname = $state('');
	/** The tenant a domain is added to (the open one, or picked). */
	let target = $state('');
	let targetError = $state('');
	let makePrimary = $state(false);
	let addError = $state('');
	let hostnameError = $state('');

	function openAdd() {
		hostname = '';
		target = tenantId ?? '';
		makePrimary = target !== '' && !hasPrimary(target);
		addError = hostnameError = targetError = '';
		adding = true;
	}

	async function add() {
		addError = hostnameError = targetError = '';
		if (!target) targetError = t('dom.f.tenantRequired');
		if (!hostnameValid(hostname)) hostnameError = t('tn.dom.f.hostnameInvalid');
		if (targetError || hostnameError) return;
		if (
			domains.some((domain) => domain.isActive && domain.hostname === normalizeHostname(hostname))
		) {
			hostnameError = t('tn.dom.f.hostnameTaken');
			return;
		}
		if (busy) return;
		busy = true;
		try {
			const { domain, cloudflareError } = await client.add(target, hostname, makePrimary);
			adding = false;
			// The domain is kept even when Cloudflare refused it: say why, once (the list does not).
			if (domain.status === 'failed') {
				toast.error(
					t('tn.dom.toast.addedFailed', {
						hostname: domain.hostname,
						reason: cloudflareError ?? t('tn.dom.unknownReason')
					})
				);
			} else {
				toast.success(t('tn.dom.toast.added', { hostname: domain.hostname }));
			}
			await load(true);
		} catch (failure) {
			addError = domainErrorText(failure);
		} finally {
			busy = false;
		}
	}

	// ---- actions behind a confirmation
	type Pending = { kind: 'primary' | 'manualVerify' | 'remove'; domain: TenantDomain };
	let confirming = $state<Pending | null>(null);

	/** One action at a time; `pending` is the confirmation it came from, closed when it ends. */
	async function run(
		action: () => Promise<unknown>,
		done: MessageKey,
		domain: TenantDomain,
		pending: Pending | null = null
	) {
		if (busy) return;
		busy = true;
		try {
			await action();
			toast.success(t(done, { hostname: domain.hostname }));
			await load(true);
		} catch (failure) {
			toast.error(domainErrorText(failure));
		} finally {
			busy = false;
			if (pending && confirming === pending) confirming = null;
		}
	}

	function confirmPending() {
		const pending = confirming;
		if (!pending) return;
		const { domain } = pending;
		if (pending.kind === 'primary') {
			void run(() => client.makePrimary(domain.id), 'tn.dom.toast.primary', domain, pending);
		} else if (pending.kind === 'manualVerify') {
			void run(() => client.verify(domain.id), 'tn.dom.toast.verified', domain, pending);
		} else {
			void run(() => client.remove(domain.id), 'tn.dom.toast.removed', domain, pending);
		}
	}

	/** Checking a Cloudflare-managed domain only reads its state: no confirmation. */
	function check(domain: TenantDomain) {
		void run(() => client.verify(domain.id), 'tn.dom.toast.checked', domain);
	}

	function actionsOf(domain: TenantDomain): MenuAction[] {
		const actions: MenuAction[] = [];
		if (!editable(domain)) return actions;
		if (canEdit && !domain.isPrimary && domain.isActive && domain.status === 'active') {
			actions.push({
				label: t('tn.dom.makePrimary'),
				icon: 'star',
				onselect: () => (confirming = { kind: 'primary', domain })
			});
		}
		if (canEdit && domain.managedByCloudflare) {
			actions.push({ label: t('tn.dom.check'), icon: 'reset', onselect: () => check(domain) });
		} else if (canEdit && domain.status !== 'active') {
			actions.push({
				label: t('tn.dom.markVerified'),
				icon: 'check',
				onselect: () => (confirming = { kind: 'manualVerify', domain })
			});
		}
		if (canRemove) {
			actions.push({
				label: t('tn.dom.remove'),
				icon: 'trash',
				danger: true,
				onselect: () => (confirming = { kind: 'remove', domain })
			});
		}
		return actions;
	}

	const confirmText = $derived.by(() => {
		if (!confirming) return null;
		const hostname = confirming.domain.hostname;
		switch (confirming.kind) {
			case 'primary':
				return {
					title: t('tn.dom.primary.title', { hostname }),
					body: t('tn.dom.primary.body', { hostname }),
					label: t('tn.dom.makePrimary'),
					tone: 'default' as const
				};
			case 'manualVerify':
				return {
					title: t('tn.dom.manual.title', { hostname }),
					body: t('tn.dom.manual.body', { hostname }),
					label: t('tn.dom.markVerified'),
					tone: 'default' as const
				};
			default:
				return {
					title: t('tn.dom.remove.title', { hostname }),
					body: t(
						confirming.domain.isPrimary ? 'tn.dom.remove.bodyPrimary' : 'tn.dom.remove.body',
						{
							hostname
						}
					),
					label: t('tn.dom.remove'),
					tone: 'danger' as const
				};
		}
	});

	const recordKind = (kind: 'ownership' | 'certificate') =>
		t(kind === 'ownership' ? 'tn.dom.record.ownership' : 'tn.dom.record.certificate');
	/** A TXT record goes in DNS; an HTTP check is a file served at a URL on the domain. */
	const recordLabels = (type: 'TXT' | 'HTTP') =>
		type === 'TXT'
			? {
					how: t('tn.dom.record.howTxt'),
					name: t('tn.dom.record.name'),
					value: t('tn.dom.record.value')
				}
			: {
					how: t('tn.dom.record.howHttp'),
					name: t('tn.dom.record.url'),
					value: t('tn.dom.record.body')
				};
</script>

{#snippet cell(row: TenantDomain, column: Column)}
	{#if column.key === 'hostname'}
		<span class="host">
			<code>{row.hostname}</code>
			{#if row.isPrimary}<Badge tone="info">{t('tn.dom.primary')}</Badge>{/if}
		</span>
	{:else if column.key === 'tenant'}
		{@const name = tenantOf(row.tenantId)?.name ?? row.tenantId}
		{#if tenantHref}<Link href={tenantHref(row.tenantId)}>{name}</Link>{:else}{name}{/if}
	{:else if column.key === 'status'}
		<Badge tone={statusTone(row)} dot>{t(statusKey(row))}</Badge>
	{:else if actionsOf(row).length > 0}
		<ActionMenu
			size="sm"
			label={t('tn.dom.actions', { hostname: row.hostname })}
			actions={actionsOf(row)}
			disabled={busy}
		/>
	{/if}
{/snippet}

{#if phase !== 'unavailable' || everyTenant}
	<Card title={heading} description={t(everyTenant ? 'dom.all.desc' : 'tn.dom.desc')} flush>
		{#snippet actions()}
			{#if canAdd && phase === 'ready'}
				<Button size="sm" icon="plus" disabled={busy} onclick={openAdd}>{t('tn.dom.add')}</Button>
			{/if}
		{/snippet}
		{#if phase === 'loading'}
			<LoadingState label={t('common.loading')} />
		{:else if phase === 'forbidden'}
			<EmptyState icon="lock" title={t('tn.dom.noAccess')} />
		{:else if phase === 'unavailable'}
			<EmptyState icon="globe" title={t('dom.unavailable')} />
		{:else if phase === 'failed'}
			<EmptyState icon="warningCircle" title={t('tn.dom.loadFailed')}>
				{#snippet action()}
					<Button size="sm" onclick={() => load()}>{t('common.retry')}</Button>
				{/snippet}
			</EmptyState>
		{:else}
			<DataTable caption={heading} {columns} rows={domains} rowKey={(row) => row.id} {cell} dense>
				{#snippet empty()}
					<EmptyState
						icon="globe"
						title={t('tn.dom.empty')}
						description={t(everyTenant ? 'dom.all.emptyBody' : 'tn.dom.emptyBody')}
					/>
				{/snippet}
			</DataTable>

			{#if waiting.length > 0 || failed.length > 0}
				<div class="waiting">
					{#if failed.length > 0}
						<Callout tone="warning">
							{t('tn.dom.failedNote', {
								hostnames: failed.map((domain) => domain.hostname).join(', ')
							})}
						</Callout>
					{/if}
					{#if !cloudflareConfigured && waiting.some((domain) => !domain.managedByCloudflare)}
						<Callout tone="info">{t('tn.dom.manualNote')}</Callout>
					{/if}
					{#each waiting as domain (domain.id)}
						{#if domain.validationRecords.length > 0}
							<Disclosure
								title={t('tn.dom.records.title', { hostname: domain.hostname })}
								description={t('tn.dom.records.desc')}
								boxed
							>
								<ul class="records">
									{#each domain.validationRecords as entry, index (index)}
										{@const labels = recordLabels(entry.type)}
										<li class="record">
											<span class="record__kind">{recordKind(entry.kind)} · {entry.type}</span>
											<span class="record__how">{labels.how}</span>
											<span class="record__label">{labels.name}</span>
											<span class="record__value">
												<code>{entry.name}</code>
												<CopyButton text={entry.name} label={labels.name} variant="icon" />
											</span>
											<span class="record__label">{labels.value}</span>
											<span class="record__value">
												<code>{entry.value}</code>
												<CopyButton text={entry.value} label={labels.value} variant="icon" />
											</span>
										</li>
									{/each}
								</ul>
							</Disclosure>
						{/if}
					{/each}
				</div>
			{/if}
		{/if}
	</Card>

	<FormDialog
		open={adding}
		title={t('tn.dom.add.title')}
		description={t(cloudflareConfigured ? 'tn.dom.add.descCloudflare' : 'tn.dom.add.descManual')}
		submitLabel={t('tn.dom.add.submit')}
		{busy}
		error={addError}
		onsubmit={add}
		oncancel={() => (adding = false)}
	>
		{#if everyTenant}
			<Select
				label={t('dom.col.tenant')}
				required
				placeholder={t('dom.f.tenantPlaceholder')}
				options={activeTenants.map((tenant) => ({
					value: tenant.id,
					label: `${tenant.name} (${tenant.id})`
				}))}
				error={targetError}
				bind:value={target}
				onchange={(value) => (makePrimary = !hasPrimary(value))}
			/>
		{/if}
		<TextField
			label={t('tn.dom.f.hostname')}
			required
			maxlength={HOSTNAME_MAX}
			placeholder="login.example.com"
			hint={t('tn.dom.f.hostnameHint')}
			error={hostnameError}
			bind:value={hostname}
		/>
		<Checkbox bind:checked={makePrimary} description={t('tn.dom.f.primaryHint')}>
			{t('tn.dom.f.primary')}
		</Checkbox>
	</FormDialog>

	<ConfirmDialog
		open={confirming !== null}
		title={confirmText?.title ?? ''}
		body={confirmText?.body ?? ''}
		confirmLabel={confirmText?.label ?? ''}
		tone={confirmText?.tone ?? 'default'}
		{busy}
		onconfirm={confirmPending}
		oncancel={() => (confirming = null)}
	/>
{/if}

<style>
	.host {
		display: inline-flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.5em;
	}

	code {
		font-family: var(--font-mono);
		font-size: var(--fs-small);
		overflow-wrap: anywhere;
	}

	.waiting {
		display: grid;
		gap: var(--space-related);
		padding: var(--space-related);
	}

	.records {
		display: grid;
		gap: var(--space-related);
		margin: 0;
		padding: 0;
		list-style: none;
	}

	.record {
		display: grid;
		grid-template-columns: max-content 1fr;
		gap: 2px var(--space-related);
		align-items: center;
	}

	.record__kind {
		grid-column: 1 / -1;
		font-size: var(--fs-small);
		font-weight: var(--fw-semibold);
	}

	.record__how {
		grid-column: 1 / -1;
		font-size: var(--fs-small);
		color: var(--text-secondary);
	}

	.record__label {
		font-size: var(--fs-small);
		color: var(--text-secondary);
	}

	.record__value {
		display: inline-flex;
		align-items: center;
		gap: 0.25em;
		min-width: 0;
	}
</style>

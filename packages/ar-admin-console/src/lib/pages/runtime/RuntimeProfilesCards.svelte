<script lang="ts">
	import { onMount } from 'svelte';
	import { StepUpCancelledError } from '#lib/api/admin-step-up.js';
	import { ApiError } from '#lib/api/api-error.js';
	import type {
		AuditProfileSummary,
		ProfileKind,
		ResidencyProfileSummary,
		RuntimeProfilesClient,
		RuntimeProfilesState
	} from '#lib/api/runtime-profiles.js';
	import { hasMessage, i18n, t, type MessageKey } from '#lib/i18n/i18n.svelte.js';
	import Card from '#lib/ui/patterns/Card.svelte';
	import CellText from '#lib/ui/patterns/CellText.svelte';
	import ConfirmDialog from '#lib/ui/patterns/ConfirmDialog.svelte';
	import DataTable from '#lib/ui/patterns/DataTable.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import { formatNumber } from '#lib/ui/format.js';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import LoadFailed from './LoadFailed.svelte';
	import { loadFailure, type LoadFailure } from './load-state';

	/**
	 * The platform's audit and residency profiles, read-only (making and editing them is not in
	 * this console), and which one of each kind is the default: that one can be changed, confirmed
	 * first, and the API may ask the admin to confirm it is them.
	 */
	interface Props {
		client: RuntimeProfilesClient;
	}

	let { client }: Props = $props();

	type Profile = AuditProfileSummary | ResidencyProfileSummary;

	let data = $state<RuntimeProfilesState>();
	let failure = $state<LoadFailure>();
	let asking = $state<{ kind: ProfileKind; profile: Profile } | null>(null);
	let changing = $state<string | null>(null);

	async function load(): Promise<void> {
		failure = undefined;
		try {
			data = await client.get();
		} catch (error) {
			failure = loadFailure(error);
		}
	}
	onMount(load);

	async function change(): Promise<void> {
		if (!asking) return;
		const { kind, profile } = asking;
		// Closed before the request: a step-up opens its own dialog.
		asking = null;
		changing = profile.id;
		try {
			await client.setDefault(kind, profile.id);
			toast.success(t('rt.default.changed', { name: profile.label }));
			await load();
		} catch (error) {
			if (error instanceof StepUpCancelledError) toast.error(t('rt.default.cancelled'));
			else if (error instanceof ApiError && error.status === 409) {
				toast.error(t('rt.default.conflict'));
				await load();
			} else {
				toast.error(
					error instanceof Error && error.message ? error.message : t('common.saveFailed')
				);
			}
		} finally {
			changing = null;
		}
	}

	const TYPE_NAMES: Record<string, string> = {
		d1: 'D1',
		postgres: 'PostgreSQL',
		mysql: 'MySQL',
		r2: 'R2',
		logpush: 'Logpush',
		firehose: 'Firehose',
		http: 'HTTP'
	};
	const typeName = (type: string | null) =>
		type === null ? t('rt.none') : (TYPE_NAMES[type] ?? type);

	const days = (value: number | null) =>
		value === null ? t('rt.unset') : t('rt.days', { n: formatNumber(value, i18n.locale) });

	/** The console's word for a code of the API, or the code itself when it has none. */
	const word = (key: string, code: string) => (hasMessage(key) ? t(key as MessageKey) : code);

	const auditColumns = $derived([
		{ key: 'profile', label: t('rt.col.profile'), width: '32%' },
		{ key: 'store', label: t('rt.col.store'), width: '12%' },
		{ key: 'archive', label: t('rt.col.archive'), width: '12%' },
		{ key: 'sinks', label: t('rt.col.sinks'), width: '12%' },
		{ key: 'retention', label: t('rt.col.retention'), width: '18%' },
		{ key: 'default', label: t('rt.col.default'), width: '14%' }
	]);
	const residencyColumns = $derived([
		{ key: 'profile', label: t('rt.col.profile'), width: '40%' },
		{ key: 'jurisdiction', label: t('rt.col.jurisdiction'), width: '18%' },
		{ key: 'location', label: t('rt.col.location'), width: '28%' },
		{ key: 'default', label: t('rt.col.default'), width: '14%' }
	]);
</script>

{#snippet name(profile: Profile)}
	<CellText title={profile.label} description={profile.id}>
		<Badge>{t(profile.builtin ? 'rt.builtin' : 'rt.custom')}</Badge>
	</CellText>
{/snippet}

{#snippet defaultCell(kind: ProfileKind, profile: Profile)}
	{#if data!.defaults[kind] === profile.id}
		<Badge tone="success" dot>{t('rt.default')}</Badge>
	{:else if 'blocked' in profile && profile.blocked.length > 0}
		<CellText title={t('rt.blocked')} description={profile.blocked.join(' ')} />
	{:else}
		<Button
			size="sm"
			loading={changing === profile.id}
			disabled={changing !== null && changing !== profile.id}
			aria-label={t('rt.default.setNamed', { name: profile.label })}
			onclick={() => (asking = { kind, profile })}
		>
			{t('rt.default.set')}
		</Button>
	{/if}
{/snippet}

{#snippet missing(kind: ProfileKind)}
	{@const id = data!.defaults[kind]}
	{#if id && !data![kind].some((profile) => profile.id === id)}
		<p class="profiles__note">{t('rt.default.missing', { id })}</p>
	{/if}
{/snippet}

{#if failure}
	<LoadFailed title={t('rt.profiles.title')} {failure} onretry={load} />
{:else if !data}
	<Card title={t('rt.profiles.title')}>
		<LoadingState label={t('common.loading')} />
	</Card>
{:else}
	<Card title={t('rt.audit.title')} description={t('rt.audit.desc')} flush>
		<DataTable
			caption={t('rt.audit.title')}
			columns={auditColumns}
			rows={data.audit}
			rowKey={(profile) => profile.id}
			minWidth="820px"
			scrollFocusable
		>
			{#snippet cell(profile: AuditProfileSummary, column)}
				{#if column.key === 'profile'}
					{@render name(profile)}
				{:else if column.key === 'store'}
					{typeName(profile.store)}
				{:else if column.key === 'archive'}
					{typeName(profile.archive)}
				{:else if column.key === 'sinks'}
					{profile.sinks.length === 0 ? t('rt.none') : profile.sinks.map(typeName).join(', ')}
				{:else if column.key === 'retention'}
					<span class="profiles__lines">
						<span>{t('rt.retention.events', { value: days(profile.eventDays) })}</span>
						<span>{t('rt.retention.pii', { value: days(profile.piiDays) })}</span>
					</span>
				{:else}
					{@render defaultCell('audit', profile)}
				{/if}
			{/snippet}
			{#snippet empty()}<EmptyState title={t('rt.profiles.empty')} />{/snippet}
		</DataTable>
		{@render missing('audit')}
	</Card>

	<Card title={t('rt.residency.title')} description={t('rt.residency.desc')} flush>
		<DataTable
			caption={t('rt.residency.title')}
			columns={residencyColumns}
			rows={data.residency}
			rowKey={(profile) => profile.id}
			minWidth="640px"
			scrollFocusable
		>
			{#snippet cell(profile: ResidencyProfileSummary, column)}
				{#if column.key === 'profile'}
					{@render name(profile)}
				{:else if column.key === 'jurisdiction'}
					{word(`rt.jurisdiction.${profile.jurisdiction}`, profile.jurisdiction)}
				{:else if column.key === 'location'}
					<span class="profiles__lines">
						<span>{word(`rt.location.${profile.locationHint}`, profile.locationHint)}</span>
						{#if profile.allowedRegions.length > 0}
							<span>{t('rt.regions', { list: profile.allowedRegions.join(', ') })}</span>
						{/if}
					</span>
				{:else}
					{@render defaultCell('residency', profile)}
				{/if}
			{/snippet}
			{#snippet empty()}<EmptyState title={t('rt.profiles.empty')} />{/snippet}
		</DataTable>
		{@render missing('residency')}
	</Card>
{/if}

<ConfirmDialog
	open={asking !== null}
	title={t('rt.default.confirm.title', { name: asking?.profile.label ?? '' })}
	body={t(`rt.default.confirm.${asking?.kind ?? 'audit'}`)}
	confirmLabel={t('rt.default.set')}
	onconfirm={change}
	oncancel={() => (asking = null)}
/>

<style>
	.profiles__lines {
		display: grid;
		gap: 3px;
	}

	.profiles__note {
		margin: 0;
		padding: var(--space-related) var(--space-section);
		color: var(--text-secondary);
		font-size: var(--fs-caption);
	}
</style>

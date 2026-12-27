<script lang="ts">
	import { untrack } from 'svelte';
	import { ApiError, ReleasePausedError } from '#lib/api/api-error.js';
	import {
		CAPACITY_PROFILES,
		type CapacityOperation,
		type CapacityPreview,
		type CapacityProfile,
		type CapacityRequest,
		type CapacityScope,
		type PlatformCapacityClient
	} from '#lib/api/platform-capacity.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import ChoiceCards from '#lib/ui/patterns/ChoiceCards.svelte';
	import ConfirmDialog from '#lib/ui/patterns/ConfirmDialog.svelte';
	import DataTable from '#lib/ui/patterns/DataTable.svelte';
	import DetailItem from '#lib/ui/patterns/DetailItem.svelte';
	import DetailList from '#lib/ui/patterns/DetailList.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import SegmentedControl from '#lib/ui/primitives/SegmentedControl.svelte';
	import Select from '#lib/ui/primitives/Select.svelte';

	/** Adding D1 databases: choose for whom and how much, preview, then add. */
	interface Props {
		client: PlatformCapacityClient;
		write: boolean;
		tenants: { id: string; name: string }[];
	}

	let { client, write, tenants }: Props = $props();

	type Problem = 'preview' | 'request' | 'forbidden' | 'paused' | 'policy';

	let scope = $state<string>('shared_pool');
	let profile = $state<string>('recommended');
	let tenantId = $state('');
	let preview = $state<CapacityPreview | null>(null);
	/** What the preview shown was asked for; adding sends exactly this. */
	let previewed = $state<CapacityRequest | null>(null);
	let operations = $state<CapacityOperation[]>([]);
	let problem = $state<Problem | null>(null);
	let previewing = $state(false);
	let requesting = $state(false);
	let asking = $state(false);

	let generation = 0;

	function reset(): void {
		generation++;
		preview = null;
		previewed = null;
		operations = [];
		problem = null;
		previewing = false;
	}

	$effect(() => () => void generation++);

	$effect(() => {
		if (tenants.some((tenant) => tenant.id === tenantId)) return;
		const first = tenants[0]?.id ?? '';
		if (first === tenantId) return;
		tenantId = first;
		// A shared pool preview does not depend on the tenant list.
		if (untrack(() => scope) === 'tenant_exclusive') reset();
	});

	const dedicated = $derived(scope === 'tenant_exclusive');
	const addable = $derived(!!preview?.available && preview.d1DatabasesAdded > 0);

	function problemOf(failure: unknown, otherwise: 'preview' | 'request'): Problem {
		if (failure instanceof ReleasePausedError) return 'paused';
		if (failure instanceof ApiError) {
			if (failure.forbidden) return 'forbidden';
			if (failure.body.error === 'CONTROL_PLANE_CAPACITY_POLICY_CONFLICT') return 'policy';
		}
		return otherwise;
	}

	async function runPreview(): Promise<void> {
		reset();
		const mine = generation;
		const asked: CapacityRequest = {
			scope: scope as CapacityScope,
			profile: profile as CapacityProfile,
			tenantId: dedicated ? tenantId : null
		};
		previewing = true;
		try {
			const read = await client.preview(asked);
			if (mine !== generation) return;
			preview = read;
			previewed = asked;
		} catch (failure) {
			if (mine !== generation) return;
			problem = problemOf(failure, 'preview');
		}
		previewing = false;
	}

	async function add(): Promise<void> {
		if (!previewed) return;
		const mine = ++generation;
		requesting = true;
		problem = null;
		operations = [];
		try {
			const result = await client.request(previewed);
			if (mine !== generation) return;
			preview = result.preview;
			operations = result.operations;
		} catch (failure) {
			if (mine !== generation) return;
			problem = problemOf(failure, 'request');
		} finally {
			requesting = false;
			asking = false;
		}
	}

	const targetColumns = $derived([
		{ key: 'role', label: t('pso.capacity.col.role') },
		{ key: 'database', label: t('pso.capacity.col.database') },
		{ key: 'binding', label: t('pso.capacity.col.binding') },
		{ key: 'workers', label: t('pso.capacity.col.workers') }
	]);
	const operationColumns = $derived([
		{ key: 'operation', label: t('pso.capacity.col.operation') },
		{ key: 'status', label: t('pso.capacity.col.status') }
	]);
</script>

<Card title={t('pso.capacity.title')} description={t('pso.capacity.about')}>
	<div class="stack">
		<SegmentedControl
			label={t('pso.capacity.scope')}
			hideLabel={false}
			options={[
				{ value: 'shared_pool', label: t('pso.capacity.scope.shared') },
				{ value: 'tenant_exclusive', label: t('pso.capacity.scope.tenant') }
			]}
			bind:value={scope}
			disabled={requesting}
			onchange={reset}
		/>
		{#if dedicated}
			<Select
				label={t('pso.capacity.tenant')}
				options={tenants.map((tenant) => ({ value: tenant.id, label: tenant.name }))}
				bind:value={tenantId}
				disabled={requesting}
				onchange={reset}
			/>
		{/if}
		<ChoiceCards
			label={t('pso.capacity.profile')}
			columns={3}
			options={CAPACITY_PROFILES.map((value) => ({
				value,
				label: t(`pso.capacity.profile.${value}`),
				description: t(`pso.capacity.profile.${value}.about`)
			}))}
			bind:value={profile}
			disabled={requesting}
			onchange={reset}
		/>
		<div class="actions">
			<Button
				loading={previewing}
				disabled={requesting || (dedicated && !tenantId)}
				onclick={() => void runPreview()}
			>
				{t('pso.capacity.preview')}
			</Button>
			{#if write}
				<Button
					variant="primary"
					disabled={!addable || previewing || requesting}
					onclick={() => (asking = true)}
				>
					{t('pso.capacity.add')}
				</Button>
			{/if}
		</div>

		{#if problem}
			<Callout tone="danger" live>{t(`pso.capacity.err.${problem}`)}</Callout>
		{/if}
		{#if operations.length > 0}
			<Callout tone="info">
				<span role="status">{t('pso.capacity.requested')}</span>
			</Callout>
		{/if}

		{#if preview}
			<DetailList columns={3}>
				<DetailItem label={t('pso.capacity.units')}>{preview.capacityUnitsAdded}</DetailItem>
				<DetailItem label={t('pso.capacity.databases')}>{preview.d1DatabasesAdded}</DetailItem>
				<DetailItem label={t('pso.capacity.total')}>
					{preview.projectedEnvironmentD1Count}
				</DetailItem>
			</DetailList>
			{#if !preview.available}
				<Callout tone="warning">{t('pso.capacity.unavailable')}</Callout>
			{:else if preview.targets.length === 0}
				<Callout tone="info">{t('pso.capacity.noChange')}</Callout>
			{:else}
				<DataTable
					caption={t('pso.capacity.targets')}
					columns={targetColumns}
					rows={preview.targets}
					rowKey={(row) => row.operationId}
					minWidth="640px"
					scrollFocusable
				>
					{#snippet cell(row, column)}
						{#if column.key === 'role'}{row.dataRole}
						{:else if column.key === 'database'}{row.residencyPartition} · {row.databaseName}
						{:else if column.key === 'binding'}<code>{row.bindingRef}</code>
						{:else}{row.workerScripts.join(', ')}{/if}
					{/snippet}
				</DataTable>
			{/if}
			{#if operations.length > 0}
				<DataTable
					caption={t('pso.capacity.operations')}
					columns={operationColumns}
					rows={operations}
					rowKey={(row) => row.operationId}
					scrollFocusable
				>
					{#snippet cell(row, column)}
						{#if column.key === 'operation'}<code>{row.operationId}</code>
						{:else}{row.lastErrorCode ?? row.status}{/if}
					{/snippet}
				</DataTable>
			{/if}
		{/if}
	</div>
</Card>

<ConfirmDialog
	open={asking}
	title={t('pso.capacity.confirm.title')}
	body={t('pso.capacity.confirm.body', { count: preview?.d1DatabasesAdded ?? 0 })}
	confirmLabel={t('pso.capacity.add')}
	busy={requesting}
	onconfirm={() => void add()}
	oncancel={() => (asking = false)}
/>

<style>
	.stack {
		display: grid;
		gap: var(--space-related);
		min-width: 0;
	}

	.actions {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
	}
</style>

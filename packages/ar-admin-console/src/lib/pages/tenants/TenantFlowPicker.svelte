<script lang="ts">
	import { untrack } from 'svelte';
	import type {
		Tenant,
		TenantFlowPreset,
		TenantServiceFlows,
		TenantsClient
	} from '#lib/api/tenants.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import RadioGroup from '#lib/ui/primitives/RadioGroup.svelte';
	import Select from '#lib/ui/primitives/Select.svelte';
	import TextField from '#lib/ui/primitives/TextField.svelte';
	import TextArea from '#lib/ui/primitives/TextArea.svelte';
	import Checkbox from '#lib/ui/primitives/Checkbox.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	interface Props {
		client: TenantsClient;
		tenants: Tenant[];
		value?: TenantServiceFlows;
		valid?: boolean;
	}
	let {
		client,
		tenants,
		value = $bindable({ mode: 'none' }),
		valid = $bindable(true)
	}: Props = $props();
	let mode = $state('none');
	let readOnly = $state(false);
	let source = $state(untrack(() => tenants.find((t) => t.isDefault)?.id ?? tenants[0]?.id ?? ''));
	let connections = $state<Record<string, { name: string; redirectUris: string }>>({});
	const groupOf = (flow: TenantFlowPreset) =>
		flow.clientId ? `${flow.clientId}/${flow.kind}` : flow.kind;
	let choices = $state<TenantFlowPreset[]>([]);
	let selected = $state<string[]>([]);
	let defaults = $state<Record<string, string>>({});
	let phase = $state<'loading' | 'ready' | 'failed'>('loading');
	let retry = $state(0);
	const chosen = $derived(choices.filter((flow) => selected.includes(flow.id)));
	const kinds = $derived([...new Set(chosen.map(groupOf))]);
	const rps = $derived([
		...new Map(
			chosen.filter((flow) => flow.clientId).map((flow) => [flow.clientId!, flow])
		).values()
	]);
	$effect(() => {
		if (mode !== 'copy') return;
		const id = source;
		void retry;
		let current = true;
		const controller = new AbortController();
		phase = 'loading';
		choices = [];
		selected = [];
		defaults = {};
		connections = {};
		void (client.flowPresets?.(id, controller.signal) ?? Promise.reject(new Error('unavailable')))
			.then((rows) => {
				if (!current) return;
				choices = rows;
				selected = rows.filter((flow) => flow.isDefault && !flow.clientId).map((flow) => flow.id);
				defaults = Object.fromEntries(
					rows.filter((flow) => flow.isDefault).map((flow) => [groupOf(flow), flow.id])
				);
				connections = Object.fromEntries(
					rows
						.filter((flow) => flow.clientId)
						.map((flow) => [
							flow.clientId!,
							{ name: flow.clientName ?? flow.displayName, redirectUris: '' }
						])
				);
				phase = 'ready';
			})
			.catch(() => {
				if (current) phase = 'failed';
			});
		return () => {
			current = false;
			controller.abort();
		};
	});
	$effect(() => {
		value =
			mode === 'none'
				? { mode: 'none' }
				: {
						mode: 'copy',
						source_tenant_id: source,
						read_only: readOnly,
						clients: rps.map((flow) => ({
							source_client_id: flow.clientId!,
							name: connections[flow.clientId!]?.name ?? '',
							redirect_uris: (connections[flow.clientId!]?.redirectUris ?? '')
								.split(/\r?\n/u)
								.map((uri) => uri.trim())
								.filter(Boolean)
						})),
						flows: chosen.map((flow) => ({
							flow_id: flow.id,
							version_id: flow.versionId,
							default: defaults[groupOf(flow)] === flow.id
						}))
					};
		valid =
			mode === 'none' ||
			(phase === 'ready' &&
				chosen.length > 0 &&
				chosen.length <= 20 &&
				rps.every((flow) => connections[flow.clientId!]?.name.trim()) &&
				kinds.every((kind) =>
					chosen.some((flow) => groupOf(flow) === kind && flow.id === defaults[kind])
				));
	});
	function toggle(flow: TenantFlowPreset, checked: boolean) {
		selected = checked ? [...selected, flow.id] : selected.filter((id) => id !== flow.id);
		if (checked && !selected.includes(defaults[groupOf(flow)]))
			defaults = { ...defaults, [groupOf(flow)]: flow.id };
		if (!checked && defaults[groupOf(flow)] === flow.id)
			defaults = {
				...defaults,
				[groupOf(flow)]:
					choices.find((item) => groupOf(item) === groupOf(flow) && selected.includes(item.id))
						?.id ?? ''
			};
	}
</script>

<div class="flow-picker">
	<RadioGroup
		label={t('tn.flows.title')}
		bind:value={mode}
		options={[
			{ value: 'none', label: t('tn.flows.none') },
			{ value: 'copy', label: t('tn.flows.copy') }
		]}
	/>
	{#if mode === 'copy'}
		<Select
			label={t('tn.flows.source')}
			bind:value={source}
			options={tenants
				.filter((t) => t.lifecycleState === 'active')
				.map((t) => ({ value: t.id, label: t.name }))}
		/>
		<p>{t('tn.flows.hint')}</p>
		<Checkbox bind:checked={readOnly}>{t('tn.flows.lockCopies')}</Checkbox>
		{#if phase === 'loading'}
			<p role="status">{t('common.loading')}</p>
		{:else if phase === 'failed'}
			<Callout tone="warning"
				>{t('tn.flows.failed')}
				<Button size="sm" onclick={() => retry++}>{t('common.retry')}</Button></Callout
			>
		{:else if choices.length === 0}
			<Callout tone="info">{t('tn.flows.empty')}</Callout>
		{:else}
			{#each choices as flow (flow.id)}
				<Checkbox
					checked={selected.includes(flow.id)}
					onchange={(event) => toggle(flow, event.currentTarget.checked)}
				>
					{flow.clientName ? `${flow.clientName}: ` : ''}{flow.displayName} ({flow.kind}) {flow.readOnly
						? t('tn.flows.readOnly')
						: ''}
				</Checkbox>
			{/each}
			{#each rps as flow (flow.clientId)}
				{@const id = flow.clientId!}
				<fieldset class="connection">
					<legend>{flow.clientName ?? flow.displayName}</legend>
					<TextField label={t('tn.flows.rpName')} bind:value={connections[id].name} />
					<TextArea
						label={t('tn.flows.redirectUris')}
						bind:value={connections[id].redirectUris}
						hint={t('tn.flows.rpHint')}
					/>
				</fieldset>
			{/each}

			{#each kinds as kind (kind)}
				<Select
					label={t('tn.flows.default', {
						kind: chosen.find((flow) => groupOf(flow) === kind)?.clientName
							? `${chosen.find((flow) => groupOf(flow) === kind)?.clientName} / ${chosen.find((flow) => groupOf(flow) === kind)?.kind}`
							: kind
					})}
					value={defaults[kind]}
					onchange={(id) => (defaults = { ...defaults, [kind]: id })}
					options={chosen
						.filter((flow) => groupOf(flow) === kind)
						.map((flow) => ({ value: flow.id, label: flow.displayName }))}
				/>
			{/each}
		{/if}
	{/if}
</div>

<style>
	.flow-picker {
		display: grid;
		gap: var(--space-field);
		margin-top: var(--space-field);
	}
	.connection {
		display: grid;
		gap: var(--space-field);
		border: 1px solid var(--border);
		border-radius: var(--radius-panel);
		padding: var(--space-field);
	}
	p {
		margin: 0;
		color: var(--text-muted);
	}
</style>

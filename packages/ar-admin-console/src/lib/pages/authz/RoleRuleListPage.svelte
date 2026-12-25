<script lang="ts">
	import { untrack } from 'svelte';
	import type { AuthzAccess } from '#lib/access/access.js';
	import { ApiError } from '#lib/api/api-error.js';
	import type { EndUserRole, EndUserRolesClient } from '#lib/api/end-user-roles.js';
	import type { RoleRule, RoleRulesClient } from '#lib/api/role-assignment-rules.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import CellText from '#lib/ui/patterns/CellText.svelte';
	import DataTable from '#lib/ui/patterns/DataTable.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import Toggle from '#lib/ui/primitives/Toggle.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import { roleLabel } from './role-model';
	import {
		conditionSummary,
		conditionWording,
		periodState,
		ruleRefusal,
		splitActions
	} from './role-rule-model';
	import RoleRuleTryPanel from './RoleRuleTryPanel.svelte';

	/**
	 * Access → Assignment rules: the rules that give an end-user role (and, set through the API,
	 * join groups or refuse the sign-up) when an account is first created through an external
	 * provider. Checked from the highest priority down. A row opens its rule; the switch turns it
	 * on or off at once. Below the list the rules that are on can be tried on a sample person.
	 */
	interface Props {
		client: RoleRulesClient;
		roles: Pick<EndUserRolesClient, 'list'>;
		/** The external providers, for their names (a rule keeps their IDs). */
		providers: () => Promise<{ id: string; name: string }[]>;
		access: AuthzAccess;
		newHref: string;
		onopen: (ruleId: string) => void;
	}

	let { client, roles, providers, access, newHref, onopen }: Props = $props();

	let rules = $state<RoleRule[]>([]);
	let roleList = $state<EndUserRole[]>([]);
	let providerList = $state<{ id: string; name: string }[] | null>(null);
	let phase = $state<'loading' | 'ready' | 'forbidden' | 'failed'>('loading');
	/** The rules whose switch is being saved. */
	let switching = $state<string[]>([]);

	let generation = 0;
	async function load() {
		const mine = ++generation;
		phase = 'loading';
		try {
			const [found, names, known] = await Promise.all([
				client.list(),
				roles.list().catch(() => [] as EndUserRole[]),
				providers().catch(() => null)
			]);
			if (mine !== generation) return;
			rules = found;
			roleList = names;
			providerList = known;
			phase = 'ready';
		} catch (failure) {
			if (mine !== generation) return;
			phase = failure instanceof ApiError && failure.status === 403 ? 'forbidden' : 'failed';
		}
	}

	$effect(() => {
		untrack(() => void load());
	});

	const roleName = (id: string) => {
		const role = roleList.find((entry) => entry.id === id);
		return role ? roleLabel(role) : id;
	};

	const fieldWords = $derived({
		emailDomain: t('rr.field.emailDomain'),
		emailVerified: t('rr.field.emailVerified'),
		provider: t('rr.field.provider'),
		userType: t('rr.field.userType'),
		claim: (path: string) => t('rr.field.claim', { path })
	});
	const wording = $derived(conditionWording(t));
	const summary = (rule: RoleRule) =>
		conditionSummary(rule.condition, providerList, fieldWords, wording) ?? t('rr.condition.hidden');

	/** Everything the rule does, one entry each. */
	function effects(rule: RoleRule): { text: string; tone: 'neutral' | 'danger' }[] {
		const { roleIds, others } = splitActions(rule);
		const out: { text: string; tone: 'neutral' | 'danger' }[] = roleIds.map((id) => ({
			text: roleName(id),
			tone: 'neutral'
		}));
		const scoped = others.filter((action) => action.type === 'assign_role');
		for (const action of scoped)
			out.push({
				text: t('rr.gives.scoped', { role: roleName(action.role_id ?? rule.role_id) }),
				tone: 'neutral'
			});
		if (others.some((action) => action.type === 'deny'))
			out.push({ text: t('rr.gives.deny'), tone: 'danger' });
		const joins = others.filter((action) => action.type === 'join_group').length;
		if (joins) out.push({ text: t('rr.gives.groups', { count: joins }), tone: 'neutral' });
		const rest = others.filter((action) => action.type === 'set_attribute').length;
		if (rest) out.push({ text: t('rr.gives.other', { count: rest }), tone: 'neutral' });
		return out;
	}

	async function setEnabled(rule: RoleRule, enabled: boolean) {
		switching = [...switching, rule.id];
		try {
			const { updated_at } = await client.update(rule.id, { enabled }, rule.updated_at);
			rules = rules.map((entry) =>
				entry.id === rule.id ? { ...entry, enabled, updated_at } : entry
			);
			toast.success(t(enabled ? 'rr.toast.enabled' : 'rr.toast.disabled', { name: rule.name }));
		} catch (failure) {
			// The switch goes back to what is saved.
			rules = rules.map((entry) => (entry.id === rule.id ? { ...entry } : entry));
			toast.error(ruleRefusal(failure, t));
		} finally {
			switching = switching.filter((id) => id !== rule.id);
		}
	}

	const columns = $derived([
		{ key: 'priority', label: t('rr.list.col.priority'), width: '8%', align: 'end' as const },
		{ key: 'rule', label: t('rr.list.col.rule'), width: '22%' },
		{ key: 'condition', label: t('rr.list.col.condition'), width: '36%' },
		{ key: 'gives', label: t('rr.list.col.gives'), width: '24%' },
		{ key: 'enabled', label: t('rr.list.col.enabled'), width: '10%' }
	]);
</script>

<Page>
	<PageHeader title={t('nav.access.roleRules')}>
		{#snippet actions()}
			{#if access.rolesWrite}
				<Button variant="primary" icon="plus" href={newHref}>{t('rr.create')}</Button>
			{/if}
		{/snippet}
	</PageHeader>

	{#if phase === 'forbidden' || !access.rolesRead}
		<EmptyState icon="lock" title={t('rr.list.noAccess')} />
	{:else}
		<Callout icon="info">{t('rr.applies')}</Callout>

		<Card title={t('rr.list.title')} description={t('rr.list.order')} flush>
			{#if phase === 'loading'}
				<LoadingState label={t('common.loading')} />
			{:else if phase === 'failed'}
				<EmptyState icon="warningCircle" title={t('rr.list.loadFailed')}>
					{#snippet action()}
						<Button size="sm" onclick={load}>{t('common.retry')}</Button>
					{/snippet}
				</EmptyState>
			{:else}
				<DataTable
					caption={t('rr.list.title')}
					{columns}
					rows={rules}
					rowKey={(row) => row.id}
					onrowopen={(row) => onopen(row.id)}
					rowOpenLabel={(row) => t('rr.list.open', { name: row.name })}
					minWidth="720px"
				>
					{#snippet cell(row, column)}
						{#if column.key === 'priority'}
							{row.priority}
						{:else if column.key === 'rule'}
							<CellText title={row.name} description={row.description || undefined} />
							{#if periodState(row) !== 'current'}
								<Badge tone="warning">
									{t(periodState(row) === 'ended' ? 'rr.state.ended' : 'rr.state.upcoming')}
								</Badge>
							{/if}
						{:else if column.key === 'condition'}
							{summary(row)}
						{:else if column.key === 'gives'}
							<span class="effects">
								<!-- By position: two actions can read the same (one role to two groups). -->
								{#each effects(row) as effect, position (position)}
									<Badge tone={effect.tone}>{effect.text}</Badge>
								{:else}
									{t('rr.gives.none')}
								{/each}
							</span>
						{:else}
							<Toggle
								size="sm"
								label={t('rr.list.toggle', { name: row.name })}
								checked={row.enabled}
								disabled={!access.rolesWrite || switching.includes(row.id)}
								onchange={(checked) => void setEnabled(row, checked)}
							/>
						{/if}
					{/snippet}
					{#snippet empty()}
						<EmptyState
							icon="shield"
							title={t('rr.list.empty')}
							description={access.rolesWrite ? t('rr.list.emptyBody') : undefined}
						/>
					{/snippet}
				</DataTable>
			{/if}
		</Card>

		{#if access.rolesWrite && phase === 'ready'}
			<RoleRuleTryPanel {client} {rules} providers={providerList} {roleName} />
		{/if}
	{/if}
</Page>

<style>
	.effects {
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-grid);
	}
</style>

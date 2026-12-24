<script lang="ts">
	import { untrack } from 'svelte';
	import type { AuthzAccess } from '#lib/access/access.js';
	import { ApiError, ConflictError } from '#lib/api/api-error.js';
	import { ROLE_SCOPE_TYPES, type EndUserGroupsClient } from '#lib/api/end-user-groups.js';
	import type { EndUserRole, EndUserRolesClient } from '#lib/api/end-user-roles.js';
	import type {
		RoleRule,
		RoleRuleAction,
		RoleRulesClient
	} from '#lib/api/role-assignment-rules.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import BusyScope from '#lib/ui/busy/BusyScope.svelte';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import ConditionBuilder from '#lib/ui/patterns/ConditionBuilder.svelte';
	import DangerZone from '#lib/ui/patterns/DangerZone.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import EntityPicker, { type PickerItem } from '#lib/ui/patterns/EntityPicker.svelte';
	import FieldRow from '#lib/ui/patterns/FieldRow.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import RowStack from '#lib/ui/patterns/RowStack.svelte';
	import SelectRow from '#lib/ui/patterns/SelectRow.svelte';
	import TextAreaRow from '#lib/ui/patterns/TextAreaRow.svelte';
	import TextRow from '#lib/ui/patterns/TextRow.svelte';
	import ToggleRow from '#lib/ui/patterns/ToggleRow.svelte';
	import BackLink from '#lib/ui/primitives/BackLink.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import NumberField from '#lib/ui/primitives/NumberField.svelte';
	import { Draft } from '#lib/ui/save/draft.svelte.js';
	import { SaveStopped } from '#lib/ui/save/save-scope.js';
	import { saveSubject } from '#lib/ui/save/save-subject.js';
	import SaveScope from '#lib/ui/save/SaveScope.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import { timePreference } from '#lib/ui/time/time-preference.svelte.js';
	import type { TimeZoneMode } from '#lib/ui/time/format-time.js';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import { SCOPE_LABEL } from './group-model';
	import { roleLabel, withinCeiling } from './role-model';
	import {
		changesOf,
		claimKey,
		claimPathProblem,
		draftOf,
		draftProblems,
		emptyDraft,
		inputOf,
		ruleChanged,
		ruleFields,
		ruleRefusal,
		splitActions,
		usesListContains,
		type ClaimField,
		type RoleRuleDraft,
		type RoleRuleProblems
	} from './role-rule-model';
	import { groupSearch } from './user-picker';

	/**
	 * Access → Assignment rules → one rule (`new` for a new one): who it applies to, the roles
	 * it gives, where those hold, and its priority and period. Saved with the save bar. What the
	 * page cannot edit (a condition it cannot draw, joining groups, refusing the sign-up) is shown
	 * and kept. Without `admin:roles:write` the rule is shown as it is.
	 */
	interface Props {
		client: RoleRulesClient;
		roles: Pick<EndUserRolesClient, 'list'>;
		groups: Pick<EndUserGroupsClient, 'list' | 'get'>;
		providers: () => Promise<{ id: string; name: string }[]>;
		/** A rule's id, or `new`. */
		ruleId: string;
		access: AuthzAccess;
		listHref: string;
		oncreated: (ruleId: string) => void;
		ondeleted: () => void;
		/** The zone the period is typed in (tests; normally the admin's choice). */
		zone?: TimeZoneMode;
	}

	let {
		client,
		roles,
		groups,
		providers,
		ruleId,
		access,
		listHref,
		oncreated,
		ondeleted,
		zone
	}: Props = $props();

	const inZone = untrack(() => zone ?? timePreference.zone);
	const zoneNote = t('range.zone', { zone: inZone === 'utc' ? 'UTC' : t('range.local') });
	const creating = $derived(ruleId === 'new');

	let rule = $state<RoleRule | null>(null);
	let roleList = $state<EndUserRole[]>([]);
	let groupNames = $state<Record<string, string>>({});
	let providerList = $state<{ id: string; name: string }[] | null>(null);
	let phase = $state<'loading' | 'ready' | 'notFound' | 'forbidden' | 'failed'>('loading');
	const form = new Draft<RoleRuleDraft>(emptyDraft());
	let tried = $state(false);
	let refusal = $state('');
	let changedElsewhere = $state(false);
	let claimName = $state('');
	let claimKind = $state<ClaimField['kind']>('text');
	let claimProblem = $state('');

	const editable = $derived(access.rolesWrite);
	const roleName = (id: string) => {
		const role = roleList.find((entry) => entry.id === id);
		return role ? roleLabel(role) : id;
	};

	/** Names of the groups this rule touches (an id stays an id when unreadable). */
	async function readGroupNames(found: RoleRule) {
		const touched = found.actions.flatMap((action) => (action.group_id ? [action.group_id] : []));
		if (found.scope_type === 'group') touched.push(found.scope_target.replace(/^group:/, ''));
		const ids = touched.filter((id, index) => touched.indexOf(id) === index);
		const names: Record<string, string> = {};
		await Promise.all(
			ids.map(async (id) => {
				try {
					names[id] = (await groups.get(id)).display_name;
				} catch {
					// The id is shown instead.
				}
			})
		);
		return names;
	}

	async function load() {
		phase = 'loading';
		try {
			const [found, knownRoles, knownProviders] = await Promise.all([
				creating ? Promise.resolve(null) : client.get(ruleId),
				roles.list(),
				providers().catch(() => null)
			]);
			roleList = knownRoles;
			providerList = knownProviders;
			groupNames = found ? await readGroupNames(found) : {};
			rule = found;
			tried = false;
			refusal = '';
			changedElsewhere = false;
			form.reset(
				found
					? draftOf(found, inZone, {
							role: roleName,
							group: (id) => groupNames[id] ?? id
						})
					: emptyDraft()
			);
			phase = 'ready';
		} catch (failure) {
			rule = null;
			phase =
				failure instanceof ApiError && failure.status === 404
					? 'notFound'
					: failure instanceof ApiError && failure.status === 403
						? 'forbidden'
						: 'failed';
		}
	}

	$effect(() => {
		void ruleId;
		untrack(() => void load());
	});

	const draft = $derived(form.value);
	const others = $derived<RoleRuleAction[]>(rule ? splitActions(rule).others : []);
	const problems = $derived<RoleRuleProblems>(tried ? draftProblems(draft, others, inZone) : {});
	const fields = $derived(
		ruleFields(draft.claims, providerList, draft.condition, {
			emailDomain: t('rr.field.emailDomain'),
			emailVerified: t('rr.field.emailVerified'),
			provider: t('rr.field.provider'),
			userType: t('rr.field.userType'),
			claim: (path: string) => t('rr.field.claim', { path })
		})
	);

	function addClaim() {
		const path = claimName.trim();
		const problem = claimPathProblem(path);
		claimProblem = problem ? t(problem) : '';
		if (problem) return;
		// Adding one already there only takes the new shape.
		draft.claims = [
			...draft.claims.filter((entry) => entry.path !== path),
			{ path, kind: claimKind }
		];
		// A rule that compared it keeps only what the new shape can compare.
		if (draft.condition) {
			const key = claimKey(path);
			const allowed =
				claimKind === 'list'
					? ['contains', 'exists', 'not_exists']
					: ['eq', 'ne', 'in', 'not_in', 'contains', 'regex', 'exists', 'not_exists'];
			const walk = (node: NonNullable<RoleRuleDraft['condition']>['children'][number]) => {
				if (node.kind === 'group') node.children.forEach(walk);
				else if (node.field === key && !allowed.includes(node.operator)) {
					node.operator = 'contains';
					node.value = '';
				}
			};
			draft.condition.children.forEach(walk);
		}
		claimName = '';
	}

	const searchRoles = async (query: string): Promise<PickerItem[]> => {
		const typed = query.trim().toLowerCase();
		return roleList
			.filter((role) => withinCeiling(role, access.grantCeiling))
			.filter((role) => `${roleLabel(role)} ${role.name}`.toLowerCase().includes(typed))
			.map((role) => ({
				value: role.id,
				label: roleLabel(role),
				description: t('eur.tier.short', { tier: role.grant_tier })
			}));
	};

	const searchGroups = $derived(
		groupSearch(groups, {
			typedAsId: t('az.picker.groupTypedId'),
			searchRefused: t('az.picker.groupSearchRefused')
		})
	);

	function describeOther(action: RoleRuleAction): string {
		if (action.type === 'deny')
			return action.deny_description
				? `${t('rr.others.deny')}: ${action.deny_description}`
				: t('rr.others.deny');
		if (action.type === 'join_group')
			return t('rr.others.join', {
				name: groupNames[action.group_id ?? ''] ?? action.group_id ?? ''
			});
		if (action.type === 'set_attribute')
			return t('rr.others.attribute', { name: action.attribute_name ?? '' });
		return t('rr.others.role', { name: roleName(action.role_id ?? rule?.role_id ?? '') });
	}

	async function save(value: RoleRuleDraft) {
		tried = true;
		refusal = '';
		changedElsewhere = false;
		if (Object.keys(draftProblems(value, others, inZone)).length > 0) throw new SaveStopped();
		try {
			if (creating) {
				const created = await client.create(inputOf(value, null, inZone));
				toast.success(t('rr.toast.created', { name: value.name.trim() }));
				// Saved before leaving, so the page does not ask about unsaved changes.
				form.commit();
				oncreated(created.id);
				return;
			}
			if (!rule) return;
			const changes = changesOf(form.saved, value, rule, inZone);
			if (Object.keys(changes).length > 0) {
				// The condition and the actions are replaced whole, and the API takes no expected
				// revision: read the rule again so a change made elsewhere stops the save instead of
				// being overwritten. A change between this read and the write is still lost; only an
				// expected revision in the API can close that.
				if (ruleChanged(rule, await client.get(rule.id))) {
					changedElsewhere = true;
					throw new SaveStopped();
				}
				await client.update(rule.id, changes);
			}
			toast.success(t('rr.toast.saved'));
			tried = false;
			// What is on screen is saved now; read the rule again for what the server holds.
			form.commit();
			await load();
		} catch (failure) {
			if (failure instanceof SaveStopped) throw failure;
			refusal = ruleRefusal(failure, t);
			// Deleted or changed by someone else: what is on screen is no longer the rule. (A name
			// already used is a conflict too, which reloading does not solve.)
			if (
				!creating &&
				((failure instanceof ApiError && failure.status === 404) ||
					(failure instanceof ConflictError && refusal === t('rr.error.changed')))
			)
				changedElsewhere = true;
			throw new SaveStopped();
		}
	}

	async function remove() {
		if (!rule) return;
		const name = rule.name;
		try {
			await client.remove(rule.id);
		} catch (failure) {
			toast.error(ruleRefusal(failure, t));
			return;
		}
		toast.success(t('rr.toast.deleted', { name }));
		form.discard();
		ondeleted();
	}

	const title = $derived(
		creating ? t('rr.new.title') : rule ? rule.name : t('nav.access.roleRules')
	);
</script>

<Page>
	<PageHeader {title}>
		{#snippet back()}
			<BackLink href={listHref}>{t('rr.edit.back')}</BackLink>
		{/snippet}
		{#snippet badges()}
			{#if rule && !rule.enabled}<Badge>{t('pol.state.off')}</Badge>{/if}
		{/snippet}
	</PageHeader>

	{#if phase === 'loading'}
		<LoadingState label={t('common.loading')} />
	{:else if phase === 'notFound'}
		<EmptyState icon="shield" title={t('rr.edit.notFound')} />
	{:else if phase === 'forbidden' || !access.rolesRead || (creating && !editable)}
		<EmptyState icon="lock" title={t('rr.list.noAccess')} />
	{:else if phase === 'failed'}
		<EmptyState icon="warningCircle" title={t('rr.edit.loadFailed')}>
			{#snippet action()}
				<Button size="sm" onclick={load}>{t('common.retry')}</Button>
			{/snippet}
		</EmptyState>
	{:else}
		{#if !editable}
			<Callout icon="lock">{t('rr.edit.readOnly')}</Callout>
		{/if}
		<Callout icon="info">{t('rr.applies')}</Callout>

		<SaveScope
			draft={form}
			onsave={save}
			bar={editable}
			subject={saveSubject(t('nav.access.roleRules'), draft.name)}
		>
			<BusyScope busy={!editable}>
				<Card title={t('rr.edit.profile')}>
					<RowStack>
						<TextRow
							label={t('rr.edit.name')}
							required
							maxlength={200}
							field="name"
							error={problems.name ? t(problems.name) : undefined}
							bind:value={draft.name}
						/>
						<TextAreaRow
							label={t('rr.edit.description')}
							maxlength={1000}
							bind:value={draft.description}
						/>
						<ToggleRow
							label={t('rr.edit.enabled')}
							description={t('rr.edit.enabledDesc')}
							bind:checked={draft.enabled}
						/>
					</RowStack>
				</Card>

				<Card title={t('rr.condition.title')} description={t('rr.condition.hint')}>
					<RowStack>
						{#if draft.condition}
							<ConditionBuilder
								label={t('rr.condition.label')}
								bind:value={() => draft.condition!, (next) => (draft.condition = next)}
								{fields}
								matches={['all', 'any']}
								emptyText={t('rr.condition.none')}
								field="condition"
							/>
							{#if usesListContains(draft.condition, draft.claims)}
								<Callout tone="warning" live>{t('rr.condition.listContains')}</Callout>
							{/if}
							{#if problems.condition}
								<Callout tone="danger" live>{t(problems.condition)}</Callout>
							{/if}
							{#if editable}
								<div class="claim">
									<TextRow
										label={t('rr.claim.name')}
										info={t('rr.claim.hint')}
										error={claimProblem || undefined}
										bind:value={claimName}
									/>
									<SelectRow
										label={t('rr.claim.kind')}
										options={[
											{ value: 'text', label: t('rr.claim.text') },
											{ value: 'list', label: t('rr.claim.list') }
										]}
										bind:value={
											() => claimKind, (value) => (claimKind = value as ClaimField['kind'])
										}
									/>
									<div>
										<Button size="sm" icon="plus" onclick={addClaim}>{t('rr.claim.add')}</Button>
									</div>
								</div>
							{/if}
						{:else}
							<Callout icon="info">{t('rr.condition.notDrawable')}</Callout>
							<pre class="expression">{JSON.stringify(rule?.condition, null, 2)}</pre>
						{/if}
					</RowStack>
				</Card>

				<Card title={t('rr.roles.title')} description={t('rr.roles.hint')}>
					<RowStack>
						<EntityPicker
							label={t('rr.roles.label')}
							placeholder={t('rr.roles.placeholder')}
							search={searchRoles}
							field="roles"
							error={problems.roles ? t(problems.roles) : undefined}
							bind:items={draft.roles}
						/>
						<SelectRow
							label={t('az.grant.scope')}
							info={t('az.grant.scopeHint')}
							options={ROLE_SCOPE_TYPES.map((value) => ({ value, label: t(SCOPE_LABEL[value]) }))}
							field="scope_type"
							bind:value={
								() => draft.scope_type,
								(value) => (draft.scope_type = value as RoleRuleDraft['scope_type'])
							}
						/>
						{#if draft.scope_type === 'group'}
							<EntityPicker
								label={t('az.grant.scopeGroup')}
								placeholder={t('az.picker.groupPlaceholder')}
								multiple={false}
								search={searchGroups}
								field="group"
								error={problems.target ? t(problems.target) : undefined}
								bind:items={draft.group}
							/>
						{:else if draft.scope_type === 'resource'}
							<TextRow
								label={t('az.grant.scopeResource')}
								info={t('az.grant.scopeResourceHint')}
								field="resource"
								error={problems.target ? t(problems.target) : undefined}
								bind:value={draft.resource}
							/>
						{/if}
					</RowStack>
				</Card>

				{#if others.length > 0}
					<Card title={t('rr.others.title')} description={t('rr.others.note')}>
						<ul class="others">
							{#each others as action, index (index)}
								<li>{describeOther(action)}</li>
							{/each}
						</ul>
					</Card>
				{/if}

				<Card title={t('rr.edit.priority')}>
					<RowStack>
						<FieldRow label={t('rr.edit.priority')} info={t('rr.edit.priorityInfo')} required plain>
							<NumberField
								label={t('rr.edit.priority')}
								hideLabel
								required
								field="priority"
								error={problems.priority ? t(problems.priority) : undefined}
								bind:value={draft.priority}
							/>
						</FieldRow>
						<ToggleRow
							label={t('rr.edit.stop')}
							description={t('rr.edit.stopDesc')}
							bind:checked={draft.stop_processing}
						/>
						<TextRow
							label={t('rr.edit.validFrom')}
							type="datetime-local"
							info={`${zoneNote} ${t('rr.edit.validHint')}`}
							field="validFrom"
							bind:value={draft.validFrom}
						/>
						<TextRow
							label={t('rr.edit.validUntil')}
							type="datetime-local"
							info={`${zoneNote} ${t('rr.edit.validHint')}`}
							field="validUntil"
							error={problems.validUntil ? t(problems.validUntil) : undefined}
							bind:value={draft.validUntil}
						/>
					</RowStack>
				</Card>
			</BusyScope>
		</SaveScope>

		{#if changedElsewhere}
			<Callout tone="danger" live>
				{t('rr.error.changed')}
				<Button size="sm" onclick={load}>{t('rr.edit.reload')}</Button>
			</Callout>
		{:else if refusal}
			<Callout tone="danger" live>{refusal}</Callout>
		{/if}

		{#if rule && editable}
			<DangerZone
				title={t('rr.delete.title')}
				description={t('rr.delete.desc')}
				actionLabel={t('rr.delete.action')}
				confirmTitle={t('rr.delete.confirmTitle', { name: rule.name })}
				confirmBody={t('rr.delete.confirmBody')}
				onconfirm={remove}
			/>
		{/if}
	{/if}
</Page>

<style>
	.claim {
		display: grid;
		gap: var(--space-related);
	}

	.expression {
		margin: 0;
		padding: var(--space-related);
		overflow-x: auto;
		border: 1px solid var(--border-subtle);
		border-radius: var(--radius-sm);
		font-family: var(--font-mono);
		font-size: var(--fs-caption);
		white-space: pre-wrap;
	}

	.others {
		margin: 0;
		padding-inline-start: var(--space-grid);
	}
</style>

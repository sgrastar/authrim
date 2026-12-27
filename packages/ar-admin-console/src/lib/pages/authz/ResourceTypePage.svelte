<script lang="ts">
	import { untrack } from 'svelte';
	import type { AuthzAccess } from '#lib/access/access.js';
	import type { AdminUsersClient } from '#lib/api/admin-users.js';
	import { ApiError, ConflictError } from '#lib/api/api-error.js';
	import type { CheckResourcesClient, ResourceType } from '#lib/api/check-resources.js';
	import type { EndUserGroupsClient } from '#lib/api/end-user-groups.js';
	import type { EndUserRebacClient } from '#lib/api/end-user-rebac.js';
	import type { EndUserRolesClient } from '#lib/api/end-user-roles.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import BusyScope from '#lib/ui/busy/BusyScope.svelte';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import DangerZone from '#lib/ui/patterns/DangerZone.svelte';
	import EditableTable, { type EditColumn } from '#lib/ui/patterns/EditableTable.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import BackLink from '#lib/ui/primitives/BackLink.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import { Draft } from '#lib/ui/save/draft.svelte.js';
	import { SaveStopped } from '#lib/ui/save/save-scope.js';
	import { saveSubject } from '#lib/ui/save/save-subject.js';
	import SaveScope from '#lib/ui/save/SaveScope.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import { relationNamesOf } from './rebac-model';
	import {
		MAX_ACTIONS,
		relationsOf,
		resourceNameProblem,
		resourceRefusalText,
		sameRelations,
		typeDraftOf,
		type ActionRow,
		type TypeDraft
	} from './resource-model';
	import ResourcePermissionsCard from './ResourcePermissionsCard.svelte';
	import ResourceRegisteredCard from './ResourceRegisteredCard.svelte';

	/**
	 * Access → Protected resources → one resource type: the relation that allows each action
	 * (saved with the save bar), the resources of the type the applications registered, and the
	 * permissions given on single ones. Saving replaces the whole action table and the API keeps
	 * no version to compare, so the type is read again right before the write: a change made
	 * elsewhere stops the save instead of being overwritten.
	 */
	interface Props {
		client: CheckResourcesClient;
		users: Pick<AdminUsersClient, 'list'>;
		groups: Pick<EndUserGroupsClient, 'list' | 'get'>;
		roles: Pick<EndUserRolesClient, 'list'>;
		/** The relations defined on the type, to compare the typed ones with. */
		rebac: Pick<EndUserRebacClient, 'listDefinitions'>;
		resourceType: string;
		access: AuthzAccess;
		listHref: string;
		ondeleted: () => void;
	}

	let { client, users, groups, roles, rebac, resourceType, access, listHref, ondeleted }: Props =
		$props();

	let found = $state<ResourceType | null>(null);
	let phase = $state<'loading' | 'ready' | 'notFound' | 'forbidden' | 'failed'>('loading');
	let defined = $state<string[]>([]);
	let refusal = $state('');
	let changedElsewhere = $state(false);
	const form = new Draft<TypeDraft>({ actions: [] });

	function show(next: ResourceType) {
		found = next;
		form.reset(typeDraftOf(next.relations));
		refusal = '';
		changedElsewhere = false;
	}

	async function load() {
		phase = 'loading';
		try {
			const [next, definitions] = await Promise.all([
				client.getType(resourceType),
				rebac
					.listDefinitions({ object_type: resourceType, active: true, limit: 200 })
					.then((result) => result.items)
					.catch(() => [])
			]);
			defined = relationNamesOf(definitions, resourceType);
			show(next);
			phase = 'ready';
		} catch (failure) {
			found = null;
			phase =
				failure instanceof ApiError && failure.status === 404
					? 'notFound'
					: failure instanceof ApiError && failure.status === 403
						? 'forbidden'
						: 'failed';
		}
	}

	$effect(() => {
		void resourceType;
		untrack(() => void load());
	});

	const editable = $derived(access.rebacWrite);
	const nameProblem = (value: string) => {
		const problem = resourceNameProblem(value);
		return problem ? t(problem) : undefined;
	};
	const columns = $derived<EditColumn[]>([
		{
			key: 'action',
			label: t('res.type.col.action'),
			kind: 'text',
			width: '50%',
			mono: true,
			placeholder: 'read',
			required: true,
			unique: true,
			validate: nameProblem
		},
		{
			key: 'relation',
			label: t('res.type.col.relation'),
			kind: 'text',
			width: '50%',
			mono: true,
			placeholder: 'viewer',
			required: true,
			validate: nameProblem,
			// A relation without a definition still works (its own tuples count), so only a note.
			warning: (value) =>
				value.trim() !== '' && defined.length > 0 && !defined.includes(value.trim())
					? t('res.type.relationUndefined')
					: undefined
		}
	]);
	const makeRow = (): ActionRow => ({ action: '', relation: '' });

	async function save(value: TypeDraft) {
		refusal = '';
		if (!found) throw new SaveStopped();
		if (value.actions.length > MAX_ACTIONS) {
			refusal = t('res.type.tooMany', { max: MAX_ACTIONS });
			throw new SaveStopped();
		}
		const loaded = found;
		// Stops a stale save before the step-up prompt; the revision sent with the PUT makes the
		// server refuse a change that lands after this check.
		const lastCheck = async () => {
			const now = await client.getType(resourceType);
			if (now.updated_at !== loaded.updated_at || !sameRelations(now.relations, loaded.relations)) {
				changedElsewhere = true;
				throw new SaveStopped();
			}
		};
		try {
			show(
				await client.putType(
					resourceType,
					relationsOf(value),
					lastCheck,
					loaded.revision_token ?? undefined
				)
			);
			toast.success(t('res.type.toast.saved'));
		} catch (failure) {
			if (failure instanceof SaveStopped) throw failure;
			// Deleted or changed by someone else: what is on screen is no longer the type.
			if (
				failure instanceof ConflictError ||
				(failure instanceof ApiError && failure.status === 404)
			)
				changedElsewhere = true;
			else refusal = resourceRefusalText(failure, 'type', t);
			throw new SaveStopped();
		}
	}

	async function remove() {
		try {
			await client.removeType(resourceType, found?.revision_token);
		} catch (failure) {
			toast.error(resourceRefusalText(failure, 'type', t));
			return;
		}
		toast.success(t('res.type.toast.deleted', { name: resourceType }));
		form.discard();
		ondeleted();
	}
</script>

<Page>
	<PageHeader title={resourceType}>
		{#snippet back()}
			<BackLink href={listHref}>{t('res.type.back')}</BackLink>
		{/snippet}
	</PageHeader>

	{#if phase === 'loading'}
		<LoadingState label={t('common.loading')} />
	{:else if phase === 'notFound'}
		<EmptyState icon="stack" title={t('res.type.notFound')} />
	{:else if phase === 'forbidden' || !access.rolesRead}
		<EmptyState icon="lock" title={t('res.noAccess')} />
	{:else if phase === 'failed'}
		<EmptyState icon="warningCircle" title={t('res.type.loadFailedOne')}>
			{#snippet action()}
				<Button size="sm" onclick={load}>{t('common.retry')}</Button>
			{/snippet}
		</EmptyState>
	{:else}
		{#if !editable}
			<Callout icon="lock">{t('res.type.readOnly')}</Callout>
		{/if}

		<SaveScope
			draft={form}
			onsave={save}
			bar={editable}
			subject={saveSubject(t('nav.access.protectedResources'), resourceType)}
		>
			<BusyScope busy={!editable}>
				<Card title={t('res.type.actions')} description={t('res.type.actionsDesc')}>
					<EditableTable
						label={t('res.type.actions')}
						{columns}
						{makeRow}
						addLabel={t('res.type.addAction')}
						hint={defined.length > 0
							? t('res.type.defined', { names: defined.join(', ') })
							: undefined}
						field="actions"
						bind:rows={form.value.actions}
					/>
				</Card>
			</BusyScope>
		</SaveScope>

		{#if changedElsewhere}
			<Callout tone="danger" live>
				{t('res.error.typeChanged')}
				<Button size="sm" onclick={load}>{t('res.type.reload')}</Button>
			</Callout>
		{:else if refusal}
			<Callout tone="danger" live>{refusal}</Callout>
		{/if}

		<ResourceRegisteredCard {client} {groups} {roles} {access} type={resourceType} />
		<ResourcePermissionsCard
			{client}
			{users}
			{groups}
			{roles}
			{access}
			type={resourceType}
			types={[resourceType]}
		/>

		{#if access.rebacDelete}
			<DangerZone
				title={t('res.type.delete.title')}
				description={t('res.type.delete.desc')}
				actionLabel={t('res.type.delete.action')}
				confirmTitle={t('res.type.delete.confirmTitle', { name: resourceType })}
				confirmBody={t('res.type.delete.confirmBody')}
				onconfirm={remove}
			/>
		{/if}
	{/if}
</Page>

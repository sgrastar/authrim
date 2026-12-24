<script lang="ts">
	import { untrack } from 'svelte';
	import type { AuthzAccess } from '#lib/access/access.js';
	import type {
		CheckResourcesClient,
		RegisteredResource,
		ResourcePermission
	} from '#lib/api/check-resources.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import DetailItem from '#lib/ui/patterns/DetailItem.svelte';
	import DetailList from '#lib/ui/patterns/DetailList.svelte';
	import FormDialog from '#lib/ui/patterns/FormDialog.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import type { HolderNames } from './resource-holder-names.svelte';
	import { permissionState, STATE_LABEL } from './resource-model';
	import ResourceHolder from './ResourceHolder.svelte';

	/**
	 * One registered resource: its owner, group and attributes as the application's server sent
	 * them, and who has a permission on this one resource. Nothing is changed here.
	 */
	interface Props {
		client: Pick<CheckResourcesClient, 'permissionsOn'>;
		names: HolderNames;
		access: AuthzAccess;
		resource: RegisteredResource;
		onclose: () => void;
	}

	let { client, names, access, resource, onclose }: Props = $props();

	let permissions = $state<ResourcePermission[] | null>(null);
	let failed = $state(false);

	$effect(() => {
		const { resource_type, resource_id } = resource;
		if (!access.rolesRead) return;
		untrack(() => {
			permissions = null;
			failed = false;
			client
				.permissionsOn(resource_type, resource_id)
				.then((found) => (permissions = found.filter((row) => !row.entitlement)))
				.catch(() => (failed = true));
		});
	});

	const groupName = $derived(resource.group_id ? names.group(resource.group_id) : undefined);
</script>

<FormDialog
	open
	size="wide"
	title={`${resource.resource_type}:${resource.resource_id}`}
	submitLabel={t('common.close')}
	hideCancel
	onsubmit={onclose}
	oncancel={onclose}
>
	<DetailList ruled>
		<DetailItem label={t('res.col.owner')}>
			{#if resource.owner_id}<code>{resource.owner_id}</code>{:else}—{/if}
		</DetailItem>
		<DetailItem label={t('res.col.group')}>
			{#if groupName}{groupName}{:else if resource.group_id}<code>{resource.group_id}</code
				>{:else}—{/if}
		</DetailItem>
		<DetailItem label={t('res.col.attributes')}>
			{#if resource.attributes_invalid}
				<Badge tone="danger">{t('res.reg.attributesInvalid')}</Badge>
			{:else if resource.attributes && Object.keys(resource.attributes).length > 0}
				<pre class="attributes">{JSON.stringify(resource.attributes, null, 2)}</pre>
			{:else}—{/if}
		</DetailItem>
	</DetailList>

	<section>
		<h3>{t('res.tab.permissions')}</h3>
		{#if failed}
			<Callout tone="danger" live>{t('res.perm.loadFailed')}</Callout>
		{:else if permissions === null}
			<LoadingState label={t('common.loading')} />
		{:else}
			<ul>
				{#each permissions as row (row.id)}
					{@const state = permissionState(row)}
					<li>
						<ResourceHolder {row} name={names.of(row)} />
						<code>{row.actions.join(', ') || '—'}</code>
						{#if state !== 'effective'}
							<Badge tone="warning">{t(STATE_LABEL[state])}</Badge>
						{/if}
					</li>
				{:else}
					<li class="muted">{t('res.perm.none')}</li>
				{/each}
			</ul>
		{/if}
	</section>
</FormDialog>

<style>
	h3 {
		margin: 0 0 4px;
		font-size: var(--fs-label);
		font-weight: var(--fw-semibold);
	}

	ul {
		display: grid;
		gap: 8px;
		margin: 0;
		padding: 0;
		list-style: none;
	}

	li {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px;
		font-size: var(--fs-body);
	}

	.attributes {
		margin: 0;
		font-family: var(--font-mono);
		font-size: var(--fs-caption);
		text-align: start;
		direction: ltr;
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}

	.muted {
		color: var(--text-muted);
	}
</style>

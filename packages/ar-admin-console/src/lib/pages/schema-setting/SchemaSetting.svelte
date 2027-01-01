<script lang="ts">
	import { untrack } from 'svelte';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import type { AdminAccess } from '#lib/access/access.js';
	import type { SchemaSettingClient } from '#lib/api/schema-setting.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import { schemaLevel } from './access';
	import SchemaDetail from './SchemaDetail.svelte';
	import SchemaList from './SchemaList.svelte';

	/**
	 * The attribute schema page: the list of every attribute, and one attribute opened from it.
	 * Moving between them happens in place; the detail asks before it drops unsaved changes.
	 */
	interface Props {
		client: SchemaSettingClient;
		tenantId: string;
		/** The admin; the signed-in one when not given (stories and tests pass one). */
		access?: AdminAccess;
		/** The attribute shown first (stories and links). */
		initialId?: string | null;
	}

	let { client, tenantId, access, initialId = null }: Props = $props();

	let selected = $state<string | null>(untrack(() => initialId));

	const level = $derived(schemaLevel(access ?? adminAccess.current));
</script>

{#if level === 'none'}
	<Callout tone="warning">{t('ss.noAccess')}</Callout>
{:else if selected}
	{#key `${tenantId}/${selected}`}
		<SchemaDetail
			{client}
			{tenantId}
			id={selected}
			canWrite={level === 'edit'}
			onback={() => (selected = null)}
		/>
	{/key}
{:else}
	{#key tenantId}
		<SchemaList {client} {tenantId} canWrite={level === 'edit'} onopen={(id) => (selected = id)} />
	{/key}
{/if}

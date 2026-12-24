<script lang="ts">
	import { APPROVALS_READ } from '#lib/api/approvals.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import type { ApprovalsList } from './approvals-list.svelte';

	/** What a list of approval requests leaves out: tenants not read, and older requests. */
	let { list }: { list: ApprovalsList } = $props();
	const namesOf = (ids: readonly string[]) => ids.map(list.tenantName).join(', ');
</script>

{#if list.phase === 'ready' && list.unread.length > 0}
	<Callout tone="warning">{t('apv.unread', { tenants: namesOf(list.unread) })}</Callout>
{/if}
{#if list.phase === 'ready' && list.cut.length > 0}
	<Callout>{t('apv.cut', { count: APPROVALS_READ, tenants: namesOf(list.cut) })}</Callout>
{/if}

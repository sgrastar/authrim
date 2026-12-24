<script lang="ts">
	import type { ApprovalGrant } from '#lib/api/approvals.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import { grantStatus } from './approvals-model';

	/** Whether temporary access can still be used. */
	let { grant, now }: { grant: ApprovalGrant; now: number } = $props();
	const status = $derived(grantStatus(grant, now));
</script>

<Badge tone={status === 'active' ? 'success' : 'neutral'}>{t(`apv.g.status.${status}`)}</Badge>

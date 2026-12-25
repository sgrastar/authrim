<script lang="ts">
	import type { AgentGrant } from '#lib/api/console-agents.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import { shownStatus, STATUS_TONES } from './console-agents-model';

	/** How a grant stands; an active one past its expiry reads "Expired". */
	let { grant }: { grant: AgentGrant } = $props();
	const status = $derived(shownStatus(grant));
</script>

<Badge tone={STATUS_TONES[status]} dot>{t(`cag.status.${status}`)}</Badge>

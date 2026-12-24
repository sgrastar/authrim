<script lang="ts">
	import type { ResourcePermission } from '#lib/api/check-resources.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Badge from '#lib/ui/primitives/Badge.svelte';

	/** Who a per-resource permission is given to: the kind, then the name (or the ID). */
	interface Props {
		row: Pick<ResourcePermission, 'subject_type' | 'subject_id'>;
		/** The group's or role's name, when it could be read. */
		name?: string;
	}

	let { row, name }: Props = $props();

	const KIND = {
		user: 'res.holder.user',
		group: 'res.holder.group',
		role: 'res.holder.role',
		account: 'res.holder.account'
	} as const;
</script>

<span class="holder">
	<Badge tone={row.subject_type === 'user' ? 'neutral' : 'info'}>{t(KIND[row.subject_type])}</Badge>
	{#if name}{name}{:else}<code>{row.subject_id || '—'}</code>{/if}
</span>

<style>
	.holder {
		display: inline-flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 6px;
	}
</style>

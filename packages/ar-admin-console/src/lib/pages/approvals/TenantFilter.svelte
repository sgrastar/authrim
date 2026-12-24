<script lang="ts">
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Select from '#lib/ui/primitives/Select.svelte';
	import type { ApprovalsList } from './approvals-list.svelte';

	/** Whose requests are shown; nothing to choose with one tenant. */
	interface Props {
		list: ApprovalsList;
		tenants: ReadonlyArray<{ id: string; name: string }>;
	}
	let { list, tenants }: Props = $props();
</script>

{#if tenants.length > 1}
	<Select
		label={t('apv.tenant')}
		hideLabel
		size="sm"
		options={[
			...(list.canReadAll ? [{ value: '', label: t('apv.tenant.all') }] : []),
			...tenants.map(({ id, name }) => ({
				value: id,
				label: name === id ? id : `${name} (${id})`
			}))
		]}
		value={list.chosen}
		onchange={(value) => list.choose(value)}
	/>
{/if}

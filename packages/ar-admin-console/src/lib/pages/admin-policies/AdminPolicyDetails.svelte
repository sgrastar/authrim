<script lang="ts">
	import type { AdminPolicy } from '#lib/api/admin-policies.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Card from '#lib/ui/patterns/Card.svelte';
	import DetailItem from '#lib/ui/patterns/DetailItem.svelte';
	import DetailList from '#lib/ui/patterns/DetailList.svelte';
	import { conditionsText } from './admin-policies-model';

	/** A policy as it is, for a built-in one and for an admin who may not change it. */
	interface Props {
		policy: AdminPolicy;
	}

	let { policy }: Props = $props();
</script>

<Card title={t('apo.profile.title')}>
	<DetailList ruled>
		<DetailItem label={t('apo.f.name')}><code>{policy.name}</code></DetailItem>
		<DetailItem label={t('apo.f.displayName')}>{policy.displayName ?? '—'}</DetailItem>
		<DetailItem label={t('apo.f.description')}>{policy.description ?? '—'}</DetailItem>
		<DetailItem label={t('apo.col.effect')}>
			{t(policy.effect === 'deny' ? 'apo.effect.deny' : 'apo.effect.allow')}
		</DetailItem>
		<DetailItem label={t('apo.col.priority')}>{policy.priority}</DetailItem>
	</DetailList>
</Card>

<Card title={t('apo.scope.title')}>
	<DetailList ruled>
		<DetailItem label={t('apo.col.resource')}><code>{policy.resourcePattern}</code></DetailItem>
		<DetailItem label={t('apo.col.actions')}><code>{policy.actions.join(', ')}</code></DetailItem>
	</DetailList>
</Card>

<Card title={t('apo.conditions.title')}>
	{#if conditionsText(policy.conditions)}
		<pre dir="ltr"><code>{conditionsText(policy.conditions)}</code></pre>
	{:else}
		{t('apo.conditions.none')}
	{/if}
</Card>

<style>
	pre {
		margin: 0;
		overflow-wrap: anywhere;
		white-space: pre-wrap;
		font-family: var(--font-mono);
		font-size: var(--fs-body);
	}
</style>

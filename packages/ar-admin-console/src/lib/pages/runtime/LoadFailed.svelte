<script lang="ts">
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Card from '#lib/ui/patterns/Card.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import type { LoadFailure } from './load-state';

	/** A part of the page that could not be read: no access, not served here, or try again. */
	interface Props {
		title: string;
		failure: LoadFailure;
		onretry: () => void;
	}

	let { title, failure, onretry }: Props = $props();
</script>

<Card {title}>
	{#if failure === 'forbidden'}
		<EmptyState icon="lock" title={t('access.none.title')} description={t('access.none.body')} />
	{:else if failure === 'unavailable'}
		<EmptyState title={t('rt.unavailable.title')} description={t('rt.unavailable.body')} />
	{:else}
		<EmptyState icon="warning" title={t('load.error.title')} description={t('load.error.body')}>
			{#snippet action()}<Button onclick={onretry}>{t('load.retry')}</Button>{/snippet}
		</EmptyState>
	{/if}
</Card>

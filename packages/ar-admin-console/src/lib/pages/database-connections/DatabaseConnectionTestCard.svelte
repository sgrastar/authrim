<script lang="ts">
	import type {
		ConnectionTestResult,
		DatabaseConnectionsClient
	} from '#lib/api/database-connections.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import { databaseErrorKey, withoutAddresses } from './database-connections-model';

	/** Tries the saved connection and says what happened. */
	interface Props {
		client: DatabaseConnectionsClient;
		connectionId: string;
		/** Another change is not saved yet: the test would not use it. */
		disabled: boolean;
	}

	let { client, connectionId, disabled }: Props = $props();

	let busy = $state(false);
	let result = $state<ConnectionTestResult | null>(null);
	let error = $state('');

	async function run() {
		busy = true;
		result = null;
		error = '';
		try {
			result = await client.test(connectionId);
		} catch (failure) {
			error = t(databaseErrorKey(failure));
		} finally {
			busy = false;
		}
	}
</script>

<Card title={t('dbc.test.title')}>
	{#snippet actions()}
		<Button size="sm" loading={busy} {disabled} onclick={run}>{t('dbc.test.run')}</Button>
	{/snippet}
	{#if result}
		<Callout
			tone={result.status === 'ok' ? 'info' : result.status === 'error' ? 'danger' : 'warning'}
			title={t(`dbc.test.${result.status}`)}
			live
		>
			<span>{withoutAddresses(result.message)}</span>
			<span>{t('dbc.test.latency', { ms: result.latencyMs })}</span>
		</Callout>
	{:else if error}
		<Callout tone="danger" live>{error}</Callout>
	{:else}
		<p class="idle">{t('dbc.test.idle')}</p>
	{/if}
</Card>

<style>
	.idle {
		margin: 0;
		color: var(--text-secondary);
		font-size: var(--fs-body);
	}
</style>

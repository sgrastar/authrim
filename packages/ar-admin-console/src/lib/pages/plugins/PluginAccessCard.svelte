<script lang="ts">
	import type { PluginDetail } from '#lib/api/plugins.js';
	import { hasMessage, t, type MessageKey } from '#lib/i18n/i18n.svelte.js';
	import Card from '#lib/ui/patterns/Card.svelte';
	import DetailItem from '#lib/ui/patterns/DetailItem.svelte';
	import DetailList from '#lib/ui/patterns/DetailList.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import { capabilityLabel } from './plugin-model';

	/** What the platform's operator approved an external plugin to provide, store and use. */
	interface Props {
		plugin: PluginDetail;
	}

	let { plugin }: Props = $props();

	/** The console's word for a code of the API, or the code. */
	const word = (prefix: string, code: string) => {
		const key = `${prefix}.${code}`;
		return hasMessage(key) ? t(key as MessageKey) : code;
	};
</script>

<Card title={t('pl.access.title')} description={t('pl.access.desc')}>
	<DetailList ruled>
		<DetailItem label={t('pl.access.provides')}>
			{plugin.capabilities.map((name) => capabilityLabel(name, t)).join(' / ') ||
				t('pl.access.none')}
		</DetailItem>
		<DetailItem label={t('pl.access.storage')}>
			<div class="items">
				{#each plugin.resources as resource (resource.id)}
					<div class="item">
						<code>{resource.binding}</code>
						<span>{word('pl.resource', resource.kind)}</span>
						<Badge>{word('pl.resource.access', resource.access)}</Badge>
					</div>
				{:else}
					{t('pl.access.none')}
				{/each}
			</div>
		</DetailItem>
		<DetailItem label={t('pl.access.credentials')}>
			<div class="items">
				{#each plugin.credentials as credential (credential.key)}
					<div class="item">
						<code>{credential.key}</code>
						<Badge>{t(credential.required ? 'common.required' : 'pl.access.optional')}</Badge>
					</div>
				{:else}
					{t('pl.access.none')}
				{/each}
			</div>
		</DetailItem>
	</DetailList>
</Card>

<style>
	.items {
		display: grid;
		gap: 8px;
	}
	.item {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px;
	}
</style>

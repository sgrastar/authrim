<script lang="ts">
	import type { AgentGrant } from '#lib/api/console-agents.js';
	import { hasMessage, t, type MessageKey } from '#lib/i18n/i18n.svelte.js';
	import Card from '#lib/ui/patterns/Card.svelte';
	import DetailItem from '#lib/ui/patterns/DetailItem.svelte';
	import DetailList from '#lib/ui/patterns/DetailList.svelte';
	import Disclosure from '#lib/ui/patterns/Disclosure.svelte';
	import DateTime from '#lib/ui/time/DateTime.svelte';
	import { actorName, nameOr } from './console-agents-model';

	/** What a grant is: who, for what and until when; then what it allows; the rest folded. */
	let { grant, names }: { grant: AgentGrant; names: ReadonlyMap<string, string> } = $props();

	/** A value the API lists by name, in words where this console knows it. */
	function known(group: 'delegation' | 'management', value: string): string {
		const key = `cag.${group}.${value}`;
		return hasMessage(key) ? t(key as MessageKey) : value || t('cag.none');
	}
	const versioned = (id: string | null, version: number | null) =>
		id === null
			? t('cag.none')
			: version === null
				? id
				: t('cag.d.versioned', { id, version: String(version) });
</script>

{#snippet time(value: number | null, none: string)}
	{#if value === null}{none}{:else}<DateTime {value} />{/if}
{/snippet}

{#snippet codes(values: string[])}
	{#if values.length === 0}
		{t('cag.none')}
	{:else}
		<ul class="codes">
			{#each values as value (value)}<li><code>{value}</code></li>{/each}
		</ul>
	{/if}
{/snippet}

<Card title={t('cag.d.overview')}>
	<DetailList columns={2} ruled>
		<DetailItem label={t('cag.d.client')}><code>{grant.clientId}</code></DetailItem>
		<DetailItem label={t('cag.d.machine')}>
			{#if grant.machinePrincipalId}<code>{grant.machinePrincipalId}</code>{:else}{t(
					'cag.none'
				)}{/if}
		</DetailItem>
		<DetailItem label={t('cag.col.delegator')}>{nameOr(names, grant.delegatorId)}</DetailItem>
		<DetailItem label={t('cag.d.grantor')}>{nameOr(names, grant.grantorId)}</DetailItem>
		<DetailItem label={t('cag.col.purpose')}>{grant.purpose ?? t('cag.none')}</DetailItem>
		<DetailItem label={t('cag.d.delegation')}
			>{known('delegation', grant.delegationMode)}</DetailItem
		>
		<DetailItem label={t('cag.col.expires')}
			>{@render time(grant.expiresAt, t('cag.none'))}</DetailItem
		>
		<DetailItem label={t('cag.col.used')}
			>{@render time(grant.lastUsedAt, t('cag.never'))}</DetailItem
		>
		{#if grant.revokedAt !== null}
			<DetailItem label={t('cag.d.revokedAt')}><DateTime value={grant.revokedAt} /></DetailItem>
			<DetailItem label={t('cag.d.revokedBy')}>
				{grant.revokedBy ? actorName(names, grant.revokedBy) : t('cag.none')}
			</DetailItem>
		{/if}
	</DetailList>
	<Disclosure title={t('cag.d.more')}>
		<DetailList columns={2} ruled>
			<DetailItem label={t('cag.d.id')}><code>{grant.id}</code></DetailItem>
			<DetailItem label={t('cag.d.management')}
				>{known('management', grant.managementMode)}</DetailItem
			>
			<DetailItem label={t('cag.d.taskSet')}
				>{versioned(grant.taskSetId, grant.taskSetVersion)}</DetailItem
			>
			<DetailItem label={t('cag.d.scopePolicy')}
				>{versioned(grant.scopePolicyId, grant.scopePolicyVersion)}</DetailItem
			>
			<DetailItem label={t('cag.d.consentVersion')}>{grant.consentVersion}</DetailItem>
			<DetailItem label={t('cag.d.generation')}>{grant.generation}</DetailItem>
			<DetailItem label={t('cag.d.created')}><DateTime value={grant.createdAt} /></DetailItem>
			<DetailItem label={t('cag.d.updated')}><DateTime value={grant.updatedAt} /></DetailItem>
		</DetailList>
	</Disclosure>
</Card>

<Card title={t('cag.d.allowed')} info={t('cag.d.allowed.info')}>
	<DetailList columns={1} ruled>
		<DetailItem label={t('cag.d.permissions')}>{@render codes(grant.permissions)}</DetailItem>
		<DetailItem label={t('cag.d.scopes')}>{@render codes(grant.scopes)}</DetailItem>
	</DetailList>
</Card>

<style>
	.codes {
		display: grid;
		gap: 2px;
		margin: 0;
		padding: 0;
		list-style: none;
	}

	code {
		font-family: var(--font-mono);
		font-size: var(--fs-small);
		overflow-wrap: anywhere;
	}
</style>

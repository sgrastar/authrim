<script lang="ts">
	import { untrack } from 'svelte';
	import type { CredentialIssuanceAccess } from '#lib/access/access.js';
	import type {
		CredentialIssuanceClient,
		PreAuthorizedIssuance
	} from '#lib/api/credential-issuance.js';
	import { t, type MessageKey } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import ToggleRow from '#lib/ui/patterns/ToggleRow.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import { failureKey, isConflict, isForbidden } from './credential-issuance-model';

	/**
	 * The pre-authorized switch of Settings → Credential issuance. Off by default, and not HAIP.
	 * Saved on its own, with the revision it was loaded at.
	 */
	interface Props {
		client: CredentialIssuanceClient;
		access: CredentialIssuanceAccess;
	}

	let { client, access }: Props = $props();

	let phase = $state<'loading' | 'ready' | 'forbidden' | 'failed'>('loading');
	let setting = $state<PreAuthorizedIssuance | null>(null);
	let enabled = $state(false);
	let saving = $state(false);
	let message = $state<MessageKey | null>(null);

	async function load() {
		phase = 'loading';
		try {
			setting = await client.getPreAuthorized();
			enabled = setting.enabled;
			phase = 'ready';
		} catch (failure) {
			phase = isForbidden(failure) ? 'forbidden' : 'failed';
		}
	}

	$effect(() => {
		untrack(() => void load());
	});

	const dirty = $derived(setting !== null && enabled !== setting.enabled);

	async function save() {
		if (!setting || saving || !dirty) return;
		saving = true;
		message = null;
		try {
			setting = await client.putPreAuthorized(setting.revision, enabled);
			enabled = setting.enabled;
			toast.success(t('ci.saved'));
		} catch (failure) {
			if (isConflict(failure)) await load();
			message = failureKey(failure);
		} finally {
			saving = false;
		}
	}
</script>

<Card title={t('ci.pre.title')} description={t('ci.pre.desc')}>
	{#if phase === 'loading'}
		<LoadingState label={t('common.loading')} />
	{:else if phase === 'forbidden'}
		<EmptyState icon="lock" title={t('ci.noAccess')} />
	{:else if phase === 'failed' || !setting}
		<EmptyState icon="warningCircle" title={t('ci.loadFailed')}>
			{#snippet action()}
				<Button size="sm" onclick={() => load()}>{t('common.retry')}</Button>
			{/snippet}
		</EmptyState>
	{:else}
		<ToggleRow
			label={t('ci.pre.enable.label')}
			description={t('ci.pre.enable.desc')}
			bind:checked={enabled}
			disabled={!access.write || saving}
		/>
		{#if message}<Callout tone="warning" live>{t(message)}</Callout>{/if}
	{/if}
	{#snippet footer()}
		{#if phase === 'ready' && access.write}
			<Button variant="primary" loading={saving} disabled={!dirty} onclick={save}>
				{t('common.save')}
			</Button>
		{/if}
	{/snippet}
</Card>

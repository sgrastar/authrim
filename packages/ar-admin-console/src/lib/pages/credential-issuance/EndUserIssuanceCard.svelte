<script lang="ts">
	import { untrack } from 'svelte';
	import type { CredentialIssuanceAccess } from '#lib/access/access.js';
	import {
		END_USER_ISSUANCE_MAX_ROLES,
		isSavedUnreadable,
		type CredentialIssuanceClient,
		type EndUserIssuance,
		type KeyStorageLevel
	} from '#lib/api/credential-issuance.js';
	import { t, type MessageKey } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import ConfirmDialog from '#lib/ui/patterns/ConfirmDialog.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import EntityPicker, { type PickerItem } from '#lib/ui/patterns/EntityPicker.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import SelectRow from '#lib/ui/patterns/SelectRow.svelte';
	import ToggleRow from '#lib/ui/patterns/ToggleRow.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import DateTime from '#lib/ui/time/DateTime.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import {
		disablesIssuance,
		narrowsIssuance,
		failureKey,
		isConflict,
		isDirty,
		isForbidden,
		isUnreadable,
		KEY_STORAGE_CHOICES,
		KEY_STORAGE_LABEL
	} from './credential-issuance-model';

	/**
	 * The end-user part of Settings → Credential issuance: the switch, which roles may be issued
	 * (none chosen: everyone eligible), the weakest key storage a wallet may use, and the FAPI
	 * warning. Saving sends the revision the form was loaded at; turning issuance off revokes every
	 * end-user credential of the tenant, so that save is confirmed first.
	 */
	interface Props {
		client: CredentialIssuanceClient;
		access: CredentialIssuanceAccess;
		/** The tenant's roles, for the picker. */
		listRoles: (signal?: AbortSignal) => Promise<Array<{ id: string; name: string }>>;
		/** Whether the tenant's FAPI setting is on; null when it cannot be read. */
		readFapi: () => Promise<boolean | null>;
	}

	let { client, access, listRoles, readFapi }: Props = $props();

	let phase = $state<'loading' | 'ready' | 'unreadable' | 'forbidden' | 'failed'>('loading');
	let setting = $state<EndUserIssuance | null>(null);
	let fapi = $state<boolean | null>(null);

	let enabled = $state(false);
	let storage = $state<KeyStorageLevel>('iso_18045_high');
	let roleItems = $state<PickerItem[]>([]);

	let saving = $state(false);
	let message = $state<{ tone: 'warning' | 'info'; key: MessageKey } | null>(null);
	let confirming = $state<'disable' | 'narrow' | null>(null);

	const roleLabel = (id: string, name: string | null) => name ?? t('ci.eu.roles.deleted', { id });

	function adopt(next: EndUserIssuance) {
		setting = next;
		enabled = next.enabled;
		storage = next.minimumKeyStorage;
		roleItems = next.allowedRoles.map((role) => ({
			value: role.id,
			label: roleLabel(role.id, role.name)
		}));
	}

	async function load() {
		phase = 'loading';
		try {
			const [next, fapiOn] = await Promise.all([client.getEndUser(), readFapi()]);
			fapi = fapiOn;
			adopt(next);
			phase = 'ready';
		} catch (failure) {
			phase = isUnreadable(failure) ? 'unreadable' : isForbidden(failure) ? 'forbidden' : 'failed';
		}
	}

	$effect(() => {
		untrack(() => void load());
	});

	const draft = $derived({
		enabled,
		allowedRoleIds: roleItems.map((item) => item.value),
		minimumKeyStorage: storage
	});
	const dirty = $derived(setting !== null && isDirty(setting, draft));
	const editable = $derived(access.write && !saving);

	async function searchRoles(query: string, signal: AbortSignal): Promise<PickerItem[]> {
		const needle = query.trim().toLowerCase();
		return (await listRoles(signal))
			.filter((role) => !needle || `${role.name} ${role.id}`.toLowerCase().includes(needle))
			.slice(0, 50)
			.map((role) => ({ value: role.id, label: role.name, description: role.id }));
	}

	const noRoles = async (): Promise<PickerItem[]> => [];

	function requestSave() {
		if (!setting || !dirty || saving) return;
		if (disablesIssuance(setting, draft)) confirming = 'disable';
		else if (narrowsIssuance(setting, draft)) confirming = 'narrow';
		else void save();
	}

	async function save() {
		if (!setting || saving) return;
		confirming = null;
		saving = true;
		message = null;
		try {
			adopt(await client.putEndUser(setting.revision, draft));
			toast.success(t('ci.saved'));
		} catch (failure) {
			if (isSavedUnreadable(failure)) {
				// Saved, but not read back: show what is stored, or say it cannot be read. The old
				// revision is never saved again from a stale form.
				await load();
				if (phase === 'ready') message = { tone: 'info', key: 'ci.saved.reloaded' };
			} else if (isConflict(failure)) {
				// Someone saved first: show what is stored now, and let the admin decide again.
				await load();
				message = { tone: 'warning', key: 'ci.err.conflict' };
			} else {
				message = { tone: 'warning', key: failureKey(failure) };
			}
		} finally {
			saving = false;
		}
	}

	function discard() {
		if (setting) adopt(setting);
		message = null;
	}
</script>

<Card title={t('ci.eu.title')} description={t('ci.eu.desc')}>
	{#if phase === 'loading'}
		<LoadingState label={t('common.loading')} />
	{:else if phase === 'forbidden'}
		<EmptyState icon="lock" title={t('ci.noAccess')} />
	{:else if phase === 'unreadable'}
		<Callout tone="danger" title={t('ci.unreadable.title')} live>{t('ci.unreadable.body')}</Callout>
		<div class="actions"><Button size="sm" onclick={() => load()}>{t('common.retry')}</Button></div>
	{:else if phase === 'failed' || !setting}
		<EmptyState icon="warningCircle" title={t('ci.loadFailed')}>
			{#snippet action()}
				<Button size="sm" onclick={() => load()}>{t('common.retry')}</Button>
			{/snippet}
		</EmptyState>
	{:else}
		<div class="fields">
			{#if !access.write}<Callout tone="info">{t('ci.readOnly')}</Callout>{/if}
			{#if setting.revision === 0}<Callout tone="info">{t('ci.unset')}</Callout>{/if}
			{#if fapi === true}
				<Callout tone="warning" title={t('ci.fapi.on.title')}>{t('ci.fapi.on.body')}</Callout>
			{:else if fapi === null}
				<Callout tone="info">{t('ci.fapi.unknown')}</Callout>
			{/if}
			<ToggleRow
				label={t('ci.eu.enable.label')}
				description={t('ci.eu.enable.desc')}
				bind:checked={enabled}
				disabled={!editable}
			/>
			{#if access.write && !access.rolesRead}
				<Callout tone="info">{t('ci.eu.roles.needRead')}</Callout>
			{/if}
			<EntityPicker
				label={t('ci.eu.roles.label')}
				placeholder={t('ci.eu.roles.placeholder')}
				hint={t('ci.eu.roles.hint')}
				max={END_USER_ISSUANCE_MAX_ROLES}
				disabled={!editable}
				search={access.rolesRead ? searchRoles : noRoles}
				bind:items={roleItems}
			/>
			<SelectRow
				label={t('ci.eu.storage.label')}
				hint={t('ci.eu.storage.hint')}
				disabled={!editable}
				options={KEY_STORAGE_CHOICES.map((value) => ({
					value,
					label: t(KEY_STORAGE_LABEL[value])
				}))}
				bind:value={() => storage, (value) => (storage = value as KeyStorageLevel)}
			/>
			{#if message}<Callout tone={message.tone} live>{t(message.key)}</Callout>{/if}
			{#if setting.updatedAt !== null}
				<p class="updated">
					{t('ci.updated')}: <DateTime value={setting.updatedAt * 1000} />
				</p>
			{/if}
		</div>
	{/if}
	{#snippet footer()}
		{#if phase === 'ready' && access.write}
			<Button variant="secondary" disabled={!dirty || saving} onclick={discard}>
				{t('common.discard')}
			</Button>
			<Button
				variant="primary"
				loading={saving}
				disabled={!dirty}
				attention={dirty}
				onclick={requestSave}
			>
				{t('common.save')}
			</Button>
		{/if}
	{/snippet}
</Card>

<ConfirmDialog
	open={confirming !== null}
	tone="danger"
	title={confirming === 'narrow' ? t('ci.narrow.title') : t('ci.disable.title')}
	body={confirming === 'narrow' ? t('ci.narrow.body') : t('ci.disable.body')}
	confirmLabel={confirming === 'narrow' ? t('ci.narrow.confirm') : t('ci.disable.confirm')}
	busy={saving}
	onconfirm={() => void save()}
	oncancel={() => (confirming = null)}
/>

<style>
	.fields {
		display: grid;
		gap: var(--space-field);
	}

	.actions {
		margin-block-start: var(--space-related);
	}

	.updated {
		margin: 0;
		color: var(--text-secondary);
		font-size: var(--fs-small);
	}
</style>

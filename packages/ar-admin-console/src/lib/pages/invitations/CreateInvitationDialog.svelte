<script lang="ts">
	import type { EndUserGroupsClient } from '#lib/api/end-user-groups.js';
	import type { EndUserRole } from '#lib/api/end-user-roles.js';
	import type {
		CreatedTenantInvitation,
		TenantInvitationsClient
	} from '#lib/api/tenant-invitations.js';
	import { TENANT_INVITATION_MAX_USES } from '#lib/api/tenant-invitations.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { roleLabel, withinCeiling } from '#lib/pages/authz/role-model.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import EntityPicker, { type PickerItem } from '#lib/ui/patterns/EntityPicker.svelte';
	import FormDialog from '#lib/ui/patterns/FormDialog.svelte';
	import ToggleRow from '#lib/ui/patterns/ToggleRow.svelte';
	import CopyButton from '#lib/ui/primitives/CopyButton.svelte';
	import NumberField from '#lib/ui/primitives/NumberField.svelte';
	import Select from '#lib/ui/primitives/Select.svelte';
	import TextField from '#lib/ui/primitives/TextField.svelte';
	import {
		createRefusalKey,
		draftProblems,
		draftToInput,
		emptyDraft,
		EXPIRY_HOURS
	} from './invitation-model';

	/**
	 * A new sign-up invitation: who it is for (an address, which is mailed, or anyone with the
	 * link), what registering gives (a role, a group), how often and how long it works. The link
	 * is shown once, on the second step; Escape does not close that step, so it is not lost by
	 * accident. Mount it anew for each invitation.
	 */
	interface Props {
		client: Pick<TenantInvitationsClient, 'create'>;
		tenantId: string;
		/** The tenant's roles, null while they load; undefined when the admin cannot read them. */
		roles?: readonly EndUserRole[] | null;
		/** The highest grant tier the admin may give. */
		ceiling: number;
		/** Left out when the admin cannot read groups. */
		groups?: Pick<EndUserGroupsClient, 'list'>;
		/** Admin-sent e-mail is off for this deployment: only links can be made. */
		mailOff?: boolean;
		/** Made: the list changed. */
		oncreated: () => void;
		onclose: () => void;
	}

	let {
		client,
		tenantId,
		roles,
		ceiling,
		groups,
		mailOff = false,
		oncreated,
		onclose
	}: Props = $props();

	let draft = $state(emptyDraft());
	let group = $state<PickerItem[]>([]);
	let tried = $state(false);
	let busy = $state(false);
	let error = $state('');
	let created = $state<(CreatedTenantInvitation & { email: string | null }) | null>(null);

	const problems = $derived(draftProblems(draft));

	async function searchGroups(query: string, signal: AbortSignal): Promise<PickerItem[]> {
		const page = await groups!.list(
			{ q: query.trim() || undefined, lifecycle_state: 'active', page: 1, limit: 20 },
			signal
		);
		return page.items.map((item) => ({
			value: item.id,
			label: item.display_name,
			description: item.group_key,
			icon: 'users' as const
		}));
	}

	async function submit() {
		if (created) return onclose();
		tried = true;
		error = '';
		if (Object.keys(problems).length > 0) return;
		busy = true;
		try {
			const input = draftToInput({
				...draft,
				email: mailOff ? '' : draft.email,
				groupId: group[0]?.value ?? ''
			});
			created = { ...(await client.create(tenantId, input)), email: input.email };
			oncreated();
		} catch (failure) {
			error = t(createRefusalKey(failure));
		} finally {
			busy = false;
		}
	}

	const offered = $derived((roles ?? []).filter((role) => withinCeiling(role, ceiling)));
</script>

<FormDialog
	open
	title={created ? t('inv.done.title') : t('inv.new.title')}
	submitLabel={created ? t('common.close') : t('inv.new.submit')}
	hideCancel={created !== null}
	{busy}
	{error}
	onsubmit={submit}
	oncancel={() => {
		if (!created) onclose();
	}}
>
	{#if created}
		<Callout tone="warning">{t('inv.done.once')}</Callout>
		<div class="link">
			<code>{created.inviteUrl}</code>
			<CopyButton text={created.inviteUrl} label={t('inv.done.copy')} />
		</div>
		{#if created.email}
			<Callout tone={created.emailSent ? 'info' : 'danger'}>
				{t(created.emailSent ? 'inv.done.mailed' : 'inv.done.notMailed', { email: created.email })}
			</Callout>
		{/if}
	{:else}
		<TextField
			label={t('inv.new.email')}
			autocomplete="off"
			maxlength={254}
			disabled={mailOff}
			hint={t(mailOff ? 'inv.new.emailOff' : 'inv.new.emailHint')}
			error={tried && !mailOff && problems.email ? t(problems.email) : undefined}
			bind:value={draft.email}
		/>
		{#if roles !== undefined}
			<Select
				label={t('inv.new.role')}
				options={[
					{ value: '', label: t('inv.new.noRole') },
					...offered.map((role) => ({ value: role.id, label: roleLabel(role) }))
				]}
				hint={roles === null ? t('common.loading') : t('inv.new.roleHint')}
				bind:value={draft.roleId}
			/>
		{/if}
		{#if groups}
			<EntityPicker
				label={t('inv.new.group')}
				placeholder={t('az.picker.groupPlaceholder')}
				multiple={false}
				search={searchGroups}
				bind:items={group}
			/>
		{/if}
		<Select
			label={t('inv.new.expires')}
			options={EXPIRY_HOURS.map((hours) => ({
				value: String(hours),
				label: t('inv.new.days', { days: hours / 24 })
			}))}
			bind:value={
				() => String(draft.expiresInHours), (value) => (draft.expiresInHours = Number(value))
			}
		/>
		<ToggleRow
			label={t('inv.new.unlimited')}
			description={t('inv.new.unlimitedBody')}
			bind:checked={draft.unlimited}
		/>
		{#if !draft.unlimited}
			<NumberField
				label={t('inv.new.uses')}
				min={1}
				max={TENANT_INVITATION_MAX_USES}
				error={tried && problems.maxUses ? t(problems.maxUses) : undefined}
				bind:value={draft.maxUses}
			/>
		{/if}
	{/if}
</FormDialog>

<style>
	.link {
		display: grid;
		gap: var(--space-related);
		justify-items: start;
	}

	code {
		overflow-wrap: anywhere;
		font-family: var(--font-mono);
		font-size: var(--fs-small);
	}
</style>

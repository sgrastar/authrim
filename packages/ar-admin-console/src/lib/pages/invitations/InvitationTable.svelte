<script lang="ts">
	import type { TenantInvitation } from '#lib/api/tenant-invitations.js';
	import { t, type MessageKey } from '#lib/i18n/i18n.svelte.js';
	import CellText from '#lib/ui/patterns/CellText.svelte';
	import DataTable from '#lib/ui/patterns/DataTable.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import ActionMenu from '#lib/ui/primitives/ActionMenu.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Link from '#lib/ui/primitives/Link.svelte';
	import DateTime from '#lib/ui/time/DateTime.svelte';
	import { tenantInvitationState, type TenantInvitationState } from './invitation-model';

	/**
	 * Sign-up invitations, one row each: who is invited, what registering gives, the state, the
	 * uses and the end. An open one can be cancelled. With `tenant`, a column names each row's
	 * tenant (the platform-wide list).
	 */
	interface Props {
		rows: readonly TenantInvitation[];
		caption: string;
		canCancel: boolean;
		/** The role's and the group's name; its id where the name is not known. */
		roleName: (invitation: TenantInvitation) => string | null;
		groupName: (invitation: TenantInvitation) => string | null;
		tenant?: { name: (tenantId: string) => string; href: (tenantId: string) => string };
		emptyTitle: string;
		oncancel: (invitation: TenantInvitation) => void;
	}

	let { rows, caption, canCancel, roleName, groupName, tenant, emptyTitle, oncancel }: Props =
		$props();

	const STATE: Record<
		TenantInvitationState,
		{ key: MessageKey; tone: 'info' | 'success' | 'warning' }
	> = {
		open: { key: 'pi.state.open', tone: 'info' },
		used: { key: 'pi.state.used', tone: 'success' },
		expired: { key: 'pi.state.expired', tone: 'warning' }
	};
	const invitee = (invitation: TenantInvitation) => invitation.email ?? t('pi.anyone');
	/** A link or a row's menu; without either the table itself takes the keys to scroll. */
	const focusable = $derived(
		!!tenant || (canCancel && rows.some((row) => tenantInvitationState(row) === 'open'))
	);
	const columns = $derived([
		{ key: 'invitee', label: t('pi.col.invitee') },
		...(tenant ? [{ key: 'tenant', label: t('pi.col.tenant'), width: '18%' }] : []),
		{ key: 'gives', label: t('pi.col.gives'), width: '16%' },
		{ key: 'state', label: t('pi.col.state'), width: '12%' },
		{ key: 'uses', label: t('pi.col.uses'), width: '10%' },
		{ key: 'expires', label: t('pi.col.expires'), width: '16%' },
		...(canCancel
			? [
					{
						key: 'actions',
						label: t('pi.col.actions', { name: '' }),
						width: '56px',
						hideLabel: true
					}
				]
			: [])
	]);
</script>

<DataTable {caption} {columns} {rows} rowKey={(row) => row.id} scrollFocusable={!focusable}>
	{#snippet cell(row, column)}
		{@const state = tenantInvitationState(row)}
		{#if column.key === 'invitee'}
			{invitee(row)}
		{:else if column.key === 'tenant' && tenant}
			<Link href={tenant.href(row.tenantId)}>{tenant.name(row.tenantId)}</Link>
		{:else if column.key === 'gives'}
			{@const role = roleName(row)}
			{@const group = groupName(row)}
			{#if role}
				<CellText title={role} description={group ? t('pi.group', { id: group }) : undefined} />
			{:else}
				{group ? t('pi.group', { id: group }) : t('pi.nothing')}
			{/if}
		{:else if column.key === 'state'}
			<Badge tone={STATE[state].tone} dot>{t(STATE[state].key)}</Badge>
		{:else if column.key === 'uses'}
			{row.maxUses === null
				? t('pi.uses.unlimited', { count: row.useCount })
				: `${row.useCount} / ${row.maxUses}`}
		{:else if column.key === 'expires'}
			<DateTime value={row.expiresAt} stacked />
		{:else if state === 'open'}
			<ActionMenu
				size="sm"
				label={t('pi.col.actions', { name: invitee(row) })}
				actions={[
					{ label: t('pi.cancel'), icon: 'trash', danger: true, onselect: () => oncancel(row) }
				]}
			/>
		{/if}
	{/snippet}
	{#snippet empty()}
		<EmptyState icon="mail" title={emptyTitle} />
	{/snippet}
</DataTable>

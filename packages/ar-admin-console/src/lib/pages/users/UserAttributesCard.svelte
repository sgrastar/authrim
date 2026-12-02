<script lang="ts">
	import type { AdminUsersClient, UserProfileField } from '#lib/api/admin-users.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Card from '#lib/ui/patterns/Card.svelte';
	import DetailItem from '#lib/ui/patterns/DetailItem.svelte';
	import DetailList from '#lib/ui/patterns/DetailList.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import ProfileEditDialog from './ProfileEditDialog.svelte';
	import { isBasicField } from './user-model';

	/**
	 * The user's other attributes from the tenant's attribute schema (everything the basic card
	 * does not show), two to a row. The edit button opens only these fields.
	 */
	interface Props {
		client: AdminUsersClient;
		userId: string;
		canEdit: boolean;
		/** Bumped by the page when the user changed: the attributes are read again. */
		refresh?: number;
		onsaved: () => void | Promise<void>;
	}

	let { client, userId, canEdit, refresh = 0, onsaved }: Props = $props();

	let fields = $state<UserProfileField[]>([]);
	let phase = $state<'loading' | 'ready' | 'failed'>('loading');
	let editing = $state(false);
	let generation = 0;

	async function load(): Promise<void> {
		const mine = ++generation;
		phase = 'loading';
		try {
			const result = await client.profile(userId);
			if (mine !== generation) return;
			fields = result.fields.filter((field) => !isBasicField(field));
			phase = 'ready';
		} catch {
			if (mine === generation) phase = 'failed';
		}
	}

	$effect(() => {
		void [userId, refresh];
		void load();
	});

	function show(field: UserProfileField): string {
		const raw = field.value;
		const list = Array.isArray(raw) ? raw : raw === null || raw === undefined ? [] : [raw];
		if (list.length === 0) return '';
		return list
			.map((v) =>
				field.field_type === 'boolean' ? t(v ? 'usr.d.edit.true' : 'usr.d.edit.false') : String(v)
			)
			.join(', ');
	}
</script>

<Card title={t('usr.d.attrs')}>
	{#snippet actions()}
		{#if canEdit && phase === 'ready' && fields.length > 0}
			<Button size="sm" icon="pencil" onclick={() => (editing = true)}>
				{t('usr.d.attrs.edit')}
			</Button>
		{/if}
	{/snippet}
	{#if phase === 'loading'}
		<LoadingState label={t('common.loading')} />
	{:else if phase === 'failed'}
		<Button onclick={load}>{t('common.retry')}</Button>
	{:else if fields.length === 0}
		<p class="empty">{t('usr.d.attrs.empty')}</p>
	{:else}
		<DetailList ruled columns={2}>
			{#each fields as field (field.field_key)}
				<DetailItem label={field.display_label || field.field_key}>
					{show(field) || '—'}
				</DetailItem>
			{/each}
		</DetailList>
	{/if}
</Card>

<ProfileEditDialog
	{client}
	{userId}
	open={editing}
	title={t('usr.d.attrs.edit')}
	include={(field) => !isBasicField(field)}
	onclose={() => (editing = false)}
	{onsaved}
/>

<style>
	.empty {
		margin: 0;
		color: var(--text-secondary);
	}
</style>

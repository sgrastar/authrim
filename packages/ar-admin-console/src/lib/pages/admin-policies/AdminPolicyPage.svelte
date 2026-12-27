<script lang="ts">
	import { tick, untrack } from 'svelte';
	import type { AdminPoliciesClient, AdminPolicy } from '#lib/api/admin-policies.js';
	import { ApiError } from '#lib/api/api-error.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import DangerZone from '#lib/ui/patterns/DangerZone.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import SettingRow from '#lib/ui/patterns/SettingRow.svelte';
	import BackLink from '#lib/ui/primitives/BackLink.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import OnOff from '#lib/ui/primitives/OnOff.svelte';
	import Toggle from '#lib/ui/primitives/Toggle.svelte';
	import { Draft } from '#lib/ui/save/draft.svelte.js';
	import { SaveStopped } from '#lib/ui/save/save-scope.js';
	import { saveSubject } from '#lib/ui/save/save-subject.js';
	import SaveScope from '#lib/ui/save/SaveScope.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import {
		adminPolicyErrorKey,
		changesOf,
		checkDraft,
		draftOf,
		emptyDraft,
		type AdminPoliciesAccess,
		type AdminPolicyDraft
	} from './admin-policies-model';
	import AdminPolicyDetails from './AdminPolicyDetails.svelte';
	import AdminPolicyForm from './AdminPolicyForm.svelte';

	/**
	 * One admin policy (`new` for a new one). The fields are saved with the save bar; the switch
	 * takes effect at once. A built-in policy, and any policy for an admin without
	 * `admin:admin_roles:write`, is shown as it is.
	 */
	interface Props {
		client: AdminPoliciesClient;
		/** A policy's id, or `new`. */
		policyId: string;
		access: AdminPoliciesAccess;
		listHref: string;
		oncreated: (policyId: string) => void;
		ondeleted: () => void;
	}

	let { client, policyId, access, listHref, oncreated, ondeleted }: Props = $props();

	const creating = $derived(policyId === 'new');

	let policy = $state<AdminPolicy | null>(null);
	let phase = $state<'loading' | 'ready' | 'notFound' | 'forbidden' | 'failed'>('loading');
	let attempted = $state(false);
	let refusal = $state('');
	let switching = $state(false);
	const form = new Draft<AdminPolicyDraft>(emptyDraft());

	async function load() {
		phase = 'loading';
		attempted = false;
		refusal = '';
		try {
			const found = creating ? null : await client.get(policyId);
			policy = found;
			form.reset(found ? draftOf(found) : emptyDraft());
			phase = 'ready';
		} catch (failure) {
			policy = null;
			const status = failure instanceof ApiError ? failure.status : 0;
			phase = status === 404 ? 'notFound' : status === 403 ? 'forbidden' : 'failed';
		}
	}

	$effect(() => {
		void policyId;
		if (access.read) untrack(() => void load());
	});

	const editable = $derived(access.write && !policy?.system);
	const problems = $derived(attempted ? checkDraft(form.value, creating).problems : {});

	async function save(value: AdminPolicyDraft) {
		refusal = '';
		const { input } = checkDraft(value, creating);
		if (!input) {
			attempted = true;
			await tick();
			document.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
			throw new SaveStopped();
		}
		try {
			if (!policy) {
				const created = await client.create(input);
				toast.success(t('apo.toast.created', { name: input.displayName || input.name }));
				// Nothing is left unsaved, so leaving for the new page does not ask.
				form.commit();
				oncreated(created.id);
				return;
			}
			const changes = changesOf(policy, input);
			if (Object.keys(changes).length > 0) {
				policy = await client.update(policy.id, changes);
				toast.success(t('apo.toast.saved'));
			}
			form.reset(draftOf(policy));
			attempted = false;
		} catch (failure) {
			refusal = t(adminPolicyErrorKey(failure));
			throw new SaveStopped();
		}
	}

	async function setActive(active: boolean) {
		if (!policy) return;
		switching = true;
		refusal = '';
		try {
			// Only the state is taken over: what is typed and not saved stays.
			const next = await client.setActive(policy.id, active);
			policy = { ...policy, active: next.active };
			toast.success(t(next.active ? 'apo.toast.on' : 'apo.toast.off'));
		} catch (failure) {
			toast.error(t(adminPolicyErrorKey(failure)));
		} finally {
			switching = false;
		}
	}

	async function remove() {
		if (!policy) return;
		const name = policy.displayName ?? policy.name;
		try {
			await client.remove(policy.id);
		} catch (failure) {
			toast.error(t(adminPolicyErrorKey(failure)));
			return;
		}
		toast.success(t('apo.toast.deleted', { name }));
		form.discard();
		ondeleted();
	}

	const title = $derived(
		creating ? t('apo.new.title') : (policy?.displayName ?? policy?.name ?? t('nav.pa.policies'))
	);
</script>

<Page>
	<PageHeader {title}>
		{#snippet back()}
			<BackLink href={listHref}>{t('apo.back')}</BackLink>
		{/snippet}
		{#snippet badges()}
			{#if policy}
				<Badge tone={policy.effect === 'deny' ? 'danger' : 'success'}>
					{t(policy.effect === 'deny' ? 'apo.effect.deny' : 'apo.effect.allow')}
				</Badge>
				{#if policy.system}<Badge tone="info">{t('apo.system')}</Badge>{/if}
			{/if}
		{/snippet}
	</PageHeader>

	{#if !access.read || phase === 'forbidden' || (creating && !access.write)}
		<EmptyState icon="lock" title={t('access.none.title')} />
	{:else if phase === 'loading'}
		<LoadingState label={t('common.loading')} />
	{:else if phase === 'notFound'}
		<EmptyState icon="shield" title={t('apo.notFound')} />
	{:else if phase === 'failed'}
		<EmptyState icon="warningCircle" title={t('apo.loadFailed')}>
			{#snippet action()}
				<Button size="sm" onclick={load}>{t('common.retry')}</Button>
			{/snippet}
		</EmptyState>
	{:else}
		{#if policy?.system}
			<Callout icon="lock">{t('apo.systemReadOnly')}</Callout>
		{:else if !editable}
			<Callout icon="eye">{t('apo.readOnly')}</Callout>
		{/if}
		<Callout icon="info">{t('apo.notEnforced')}</Callout>

		{#if policy}
			<Card title={t('apo.col.state')} flush>
				<SettingRow title={t('apo.status.use')} description={t('apo.status.desc')}>
					{#if editable}
						<!-- The switch shows what the API holds. -->
						<Toggle
							label={t('apo.status.use')}
							disabled={switching}
							bind:checked={() => policy?.active ?? false, (next) => void setActive(next)}
						/>
					{:else}
						<OnOff on={policy.active} />
					{/if}
				</SettingRow>
			</Card>
		{/if}

		{#if editable}
			<SaveScope
				draft={form}
				onsave={save}
				subject={saveSubject(t('nav.pa.policies'), policy?.displayName ?? policy?.name)}
			>
				<AdminPolicyForm bind:draft={form.value} {creating} {problems} />
			</SaveScope>
		{:else if policy}
			<AdminPolicyDetails {policy} />
		{/if}

		{#if refusal}
			<Callout tone="danger" live>{refusal}</Callout>
		{/if}

		{#if policy && !policy.system && access.remove}
			<DangerZone
				title={t('apo.delete.title')}
				description={t('apo.delete.desc')}
				actionLabel={t('apo.delete.action')}
				confirmTitle={t('apo.delete.confirmTitle', { name: policy.displayName ?? policy.name })}
				confirmBody={t('apo.delete.confirmBody')}
				onconfirm={remove}
			/>
		{/if}
	{/if}
</Page>

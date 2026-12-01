<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import type { IdentityMappingClient } from '#lib/api/identity-mapping.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import ConfirmDialog from '#lib/ui/patterns/ConfirmDialog.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import SaveBar from '#lib/ui/patterns/SaveBar.svelte';
	import { provideSaveScope } from '#lib/ui/save/save-scope.js';
	import BackLink from '#lib/ui/primitives/BackLink.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import Select from '#lib/ui/primitives/Select.svelte';
	import TextField from '#lib/ui/primitives/TextField.svelte';
	import BusyScope from '#lib/ui/busy/BusyScope.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import MappingSetPanel from './MappingSetPanel.svelte';
	import { MappingSetEditorState } from './mapping-set-editor.svelte.js';
	let {
		client,
		tenantId,
		id,
		canWrite,
		listHref,
		oncreated,
		dirty = $bindable(false)
	}: {
		client: IdentityMappingClient;
		tenantId: string;
		id: string;
		canWrite: boolean;
		listHref: string;
		oncreated: (id: string) => void;
		dirty?: boolean;
	} = $props();
	const editor = untrack(() => new MappingSetEditorState(client, tenantId, id));
	let invalid = $state(false);
	let cancel = $state(false);
	const editable = $derived(
		canWrite && (editor.detail?.owner !== 'platform' || tenantId === 'platform')
	);
	const blockedReason = $derived.by(() => {
		if (invalid) return t('common.fixErrors');
		if (!editor.form.value.name.trim()) return t('cm.problem.name');
		if (!editor.form.value.profileId) return t('cm.problem.profile');
		if (!editor.form.value.catalogVersionId) return t('cm.problem.catalog');
		if (!editor.context) return t('cm.problem.context');
		if (!editor.form.value.mappings.length) return t('cm.problem.mappings');
		return '';
	});
	provideSaveScope({ original: (field) => editor.form.original(field) });
	const saveErrorMessage = $derived.by(() => {
		const error = editor.saveError;
		if (!error) return '';
		const classification =
			/^sensitive mapping cannot lower classification from (\w+) to (\w+): (.+)$/.exec(
				error.description
			);
		const reason = classification
			? t('ms.classificationMismatch', {
					from: classification[1],
					to: classification[2],
					field: classification[3]
				})
			: error.description;
		return reason
			? t(error.kind === 'prepare' ? 'ms.prepareFailed' : 'ms.saveRefused', { reason })
			: t('ms.validationFailed');
	});
	function save() {
		if (!editable || editor.locked || blockedReason) return;
		void editor.save();
	}
	$effect(() => {
		dirty = editor.dirty;
	});
	$effect(() => {
		if (id === 'new' && editor.phase === 'saved' && editor.detail) oncreated(editor.detail.id);
	});
	onMount(() => void editor.load());
	function reload() {
		if (editor.dirty) cancel = true;
		else void editor.load();
	}
	function discard() {
		cancel = false;
		void editor.load();
	}
</script>

<Page>
	<PageHeader
		title={id === 'new' ? t('ms.create') : (editor.detail?.display_name ?? t('mc.page.setTitle'))}
	>
		{#snippet back()}<BackLink href={listHref}>{t('nav.data.mappingSets')}</BackLink>{/snippet}
	</PageHeader>
	{#if id === 'new' && !canWrite}<EmptyState icon="lock" title={t('access.none.title')} />
	{:else if editor.phase === 'loading'}<LoadingState label={t('common.loading')} />
	{:else}
		{#if editor.phase === 'failed'}<Callout tone="warning" live
				>{saveErrorMessage || t('mc.actionFailed')}
				<Button onclick={() => (editor.context && editor.dirty ? save() : reload())}
					>{t('common.retry')}</Button
				></Callout
			>{/if}
		{#if editor.phase === 'paused'}<Callout tone="info" live>{t('common.releasePaused')}</Callout
			>{/if}
		{#if editor.phase === 'saved' && !editor.dirty}<Callout tone="info" live
				>{t('ms.saved')}</Callout
			>{/if}
		{#if editor.phase === 'conflict' || editor.phase === 'stage_failed'}<Callout
				tone="warning"
				live
			>
				{editor.phase === 'conflict'
					? t('cm.conflict')
					: saveErrorMessage || t('cm.stageFailed', { stage: editor.stage })}
				{#if editor.locked}<Button onclick={reload}>{t('cm.reload')}</Button>{/if}
			</Callout>{/if}
		{#if editor.phase === 'outcome_unknown'}<Callout tone="warning" live
				>{t('cm.unknown')}
				<Button disabled={!editable} onclick={() => editor.write()}>{t('common.retry')}</Button>
			</Callout>{/if}
		{#if editor.phase === 'binding_failed'}<Callout tone="warning" live
				>{t('ms.savedReadFailed')}
				<Button onclick={() => editor.retryBinding()}>{t('common.retry')}</Button>
			</Callout>{/if}
		{#if editor.readonlyReason}<Callout tone="warning">{t('cm.readonly')}</Callout>{/if}
		{#if !editable}<Callout tone="info">{t('ms.readonly')}</Callout>{/if}
		<BusyScope busy={!editable || editor.locked || editor.readonlyReason}>
			<Card title={t('ms.settings')}>
				<div class="fields">
					<TextField
						label={t('ms.col.name')}
						required
						maxlength={80}
						field="name"
						bind:value={editor.form.value.name}
					/>
					<TextField
						label={t('ms.description')}
						field="description"
						bind:value={editor.form.value.description}
					/>
					<Select
						label={t('ms.protocol')}
						options={[
							{ value: 'oidc', label: 'OpenID Connect' },
							{ value: 'saml', label: 'SAML' }
						]}
						value={editor.protocol}
						disabled={!!editor.detail || editor.form.value.mappings.length > 0}
						onchange={(value) => editor.changeProtocol(value as 'oidc' | 'saml')}
					/>
					<Select
						label={t('sf.dp.field.label')}
						required
						placeholder={t('mc.ro.choose')}
						options={editor.profiles.map((profile) => ({
							value: profile.id,
							label: profile.displayName
						}))}
						value={editor.form.value.profileId}
						disabled={!!editor.detail || editor.form.value.mappings.length > 0}
						onchange={(value) => {
							editor.form.value.profileId = value;
							editor.configure();
						}}
					/>
				</div>
			</Card>
			{#if editor.context && !editor.readonlyReason}<MappingSetPanel
					title={t('mc.ch.mapping')}
					sources={editor.context.sources}
					targets={editor.context.targets}
					bind:mappings={editor.form.value.mappings}
					bind:invalid
					setId={editor.selected}
					checkable={false}
					preview={null}
					dirty={editor.form.dirty}
					oncheck={() => {}}
				/>{/if}
		</BusyScope>
		{#if editable && !editor.readonlyReason}
			<BusyScope busy={editor.locked}>
				<SaveBar
					dirty={editor.dirty}
					saving={editor.phase === 'saving'}
					invalid={blockedReason !== ''}
					invalidMessage={blockedReason}
					onsave={save}
					ondiscard={discard}
				/>
			</BusyScope>
		{/if}
	{/if}
</Page>
<ConfirmDialog
	open={editor.phase === 'impact'}
	title={t('cm.impactTitle')}
	body={t(editor.impact?.incomplete ? 'cm.impactIncomplete' : 'cm.impact', {
		count: editor.impact?.count ?? 0
	})}
	confirmLabel={t('cm.confirmImpact')}
	onconfirm={() => {
		if (editable) void editor.confirmImpact();
	}}
	oncancel={() => editor.cancelImpact()}
/>
<ConfirmDialog
	open={cancel}
	title={t('cm.discardTitle')}
	body={t('cm.discardBody')}
	confirmLabel={t('common.discard')}
	onconfirm={discard}
	oncancel={() => (cancel = false)}
/>

<style>
	.fields {
		display: grid;
		gap: var(--space-field);
	}
</style>

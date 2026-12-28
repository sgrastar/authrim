<script lang="ts">
	import { onDestroy, onMount, untrack } from 'svelte';
	import { ApiError, isDefiniteRefusal } from '#lib/api/api-error.js';
	import { signInRefusalKey } from '#lib/api/sign-in-refusal.js';
	import type { IdentityMappingClient } from '#lib/api/identity-mapping.js';
	import type { MappingMutationOutcome } from '#lib/api/mapping-set.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import ConfirmDialog from '#lib/ui/patterns/ConfirmDialog.svelte';
	import { createIdempotencyKey } from '#lib/api/admin-request.js';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import SaveBar from '#lib/ui/patterns/SaveBar.svelte';
	import { saveSubject } from '#lib/ui/save/save-subject.js';
	import { provideSaveScope } from '#lib/ui/save/save-scope.js';
	import BackLink from '#lib/ui/primitives/BackLink.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import Select from '#lib/ui/primitives/Select.svelte';
	import TextField from '#lib/ui/primitives/TextField.svelte';
	import BusyScope from '#lib/ui/busy/BusyScope.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import MappingSetPanel from './MappingSetPanel.svelte';
	import { MappingSetEditorState } from './mapping-set-editor.svelte.js';
	let {
		client,
		tenantId,
		id,
		canWrite,
		listHref,
		oncreated,
		ondeleted,
		dirty = $bindable(false)
	}: {
		client: IdentityMappingClient;
		tenantId: string;
		id: string;
		canWrite: boolean;
		listHref: string;
		oncreated: (id: string) => void;
		/** The set was deleted: the page is gone, the caller goes back to the list. */
		ondeleted?: () => void;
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
		if (editor.writeRefusal) return t(editor.writeRefusal);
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
		if (!editable || editor.locked || blockedReason || deleting !== null) return;
		void editor.save();
	}
	$effect(() => {
		dirty = editor.dirty;
	});
	$effect(() => {
		if (id === 'new' && editor.phase === 'saved' && editor.detail) oncreated(editor.detail.id);
	});
	// A save is told in a toast, not on the page: the page itself does not change on a save.
	// Only the phase is tracked: a language change must not say "saved" again.
	$effect(() => {
		if (editor.phase === 'saved') untrack(() => toast.success(t('ms.saved')));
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

	// ---- delete: asked for from the page head, refused while anything still names the set
	let deleting = $state<'checking' | 'asking' | 'deleting' | null>(null);
	let deleteBody = $state('');
	/**
	 * What the admin last confirmed to delete: the set as it was read then. A new attempt (after
	 * a pause, say) deletes this version, not whatever the editor holds, which may be older.
	 */
	let target: { id: string; version: string; contentVersion: string; name: string } | null = null;
	/**
	 * The one delete being made: its key is kept across a retry, so an answer that was lost
	 * (outcome unknown) or a delete still running (425) is retried as the same operation and the
	 * API replays its result.
	 */
	let attempt: { idempotencyKey: string } | null = null;
	/** True once the attempt's answer was lost: the same attempt is kept through a pause. */
	let attemptUnknown = false;
	/**
	 * The API could not record what the delete of this set did (`result_unknown`): the set itself
	 * is read to tell. Set while that reading is still owed, so the next confirm reads again.
	 */
	let settling = false;
	/** The page was left while an answer was still awaited: nothing of it is acted on then. */
	let gone = false;
	onDestroy(() => (gone = true));
	/**
	 * The set may be deleted now: it is stored, the admin may write it, and no save is running.
	 * Whether its rules can be edited here (`readonlyReason`) does not matter for a delete.
	 */
	const deletable = () => editor.detail !== null && editable && !editor.locked;
	/** "3" or, when the scan could not count everything, "3+". */
	const referenceCount = (count: number, lowerBound: boolean) => (lowerBound ? `${count}+` : count);
	/** A delete whose outcome is still open: it is resumed, never started over. */
	const unsettled = () => settling || (attempt !== null && attemptUnknown);
	async function askDelete() {
		if (!deletable() || deleting) return;
		if (unsettled()) {
			// Reopened after a cancel: the open question is asked again, not a new delete.
			deleteBody = t('ms.deleteUnknown');
			deleting = 'asking';
			return;
		}
		deleting = 'checking';
		const detail = editor.detail;
		const id = detail?.id ?? '';
		// The set as it is now: a delete confirms what is on screen, so a version changed elsewhere
		// since the page read it is refused until the page is reloaded. Unreadable: the API's own
		// version check decides.
		const fresh = client.setContent(tenantId, id).catch(() => null);
		try {
			const { usage, blocksChange } = await client.usage(tenantId, id);
			if (gone) return;
			if (usage.count > 0) {
				toast.error(
					t('ms.deleteInUse', { count: referenceCount(usage.count, usage.countIsLowerBound) })
				);
				deleting = null;
				return;
			}
			if (blocksChange || !usage.scanComplete) {
				toast.error(t('ms.deleteUsageUnknown'));
				deleting = null;
				return;
			}
		} catch {
			// The use could not be read: the API refuses a used set on its own.
		}
		const current = await fresh;
		// Re-checked: the page may have moved on (a save started) while the use was read.
		if (gone || !deletable() || editor.detail?.id !== id || !detail) {
			deleting = null;
			return;
		}
		if (current && current.content_version !== detail.content_version) {
			toast.error(t('ms.deleteConflict'));
			deleting = null;
			return;
		}
		resetAttempt();
		target = {
			id: detail.id,
			version: detail.etag ?? detail.content_version,
			contentVersion: detail.content_version,
			name: detail.display_name ?? detail.field_mapping_key ?? ''
		};
		deleteBody = t('ms.deleteBody', { name: target.name });
		deleting = 'asking';
	}
	async function confirmDelete() {
		if (!target || !deletable()) {
			deleting = null;
			return;
		}
		deleting = 'deleting';
		if (settling) {
			await settleUnknownDelete(target.id);
			return;
		}
		attempt ??= { idempotencyKey: createIdempotencyKey() };
		try {
			const outcome = await client.deleteSet(tenantId, target.id, {
				idempotencyKey: attempt.idempotencyKey,
				version: target.version
			});
			if (gone) return;
			if (outcome.kind === 'success') {
				deleted();
				return;
			}
			if (outcome.kind === 'outcome_unknown' && outcome.body.error === 'result_unknown') {
				await settleUnknownDelete(target.id);
				return;
			}
			deleteBody = deleteRefusal(outcome);
			// A lost answer keeps the attempt for the retry, and so does a pause after one (the
			// pause refuses the retry, not the delete); any other answer starts afresh.
			const keep =
				outcome.kind === 'outcome_unknown' || (outcome.kind === 'paused' && attemptUnknown);
			if (!keep) attempt = null;
			attemptUnknown = keep;
			deleting = 'asking';
		} catch (failure) {
			if (gone) return;
			if (failure instanceof ApiError && failure.status === 425) {
				// The first delete is still running: the same key asks again for its result.
				attemptUnknown = true;
				deleteBody = t('ms.deleteUnknown');
			} else if (failure instanceof ApiError && failure.notFound) {
				// Not found: deleted elsewhere since the page read it, or the API no longer replays a
				// lost answer (its record ran out). Reading the set settles it either way.
				await settleUnknownDelete(target.id);
				return;
			} else {
				// Refused for certain: the next confirm is a delete of its own, judged again.
				if (isDefiniteRefusal(failure, attemptUnknown)) {
					attempt = null;
					attemptUnknown = false;
				}
				deleteBody = t(signInRefusalKey(failure) ?? 'ms.deleteFailed');
			}
			deleting = 'asking';
		}
	}
	function resetAttempt() {
		attempt = null;
		attemptUnknown = false;
		settling = false;
	}
	function deleted() {
		resetAttempt();
		target = null;
		toast.success(t('ms.deleted'));
		deleting = null;
		dirty = false;
		ondeleted?.();
	}
	/**
	 * After `result_unknown`: the set is read again. Gone (404) means the delete was done. Still
	 * there means a fresh delete, confirmed anew with the name and version just read. Unreadable
	 * (anything else) keeps the question open: the next confirm reads again, nothing is deleted.
	 */
	async function settleUnknownDelete(id: string) {
		settling = true;
		let current: Awaited<ReturnType<IdentityMappingClient['setContent']>>;
		try {
			current = await client.setContent(tenantId, id);
		} catch (failure) {
			if (gone) return;
			if (failure instanceof ApiError && failure.notFound) {
				deleted();
				return;
			}
			deleteBody = t('ms.deleteUnknown');
			deleting = 'asking';
			return;
		}
		if (gone) return;
		if (current.content_version !== target?.contentVersion) {
			// Changed elsewhere meanwhile: what is on screen is not what would be deleted.
			resetAttempt();
			target = null;
			deleting = null;
			toast.error(t('ms.deleteConflict'));
			return;
		}
		resetAttempt();
		target = {
			id: current.id,
			version: current.etag ?? current.content_version,
			contentVersion: current.content_version,
			name: current.display_name ?? current.field_mapping_key ?? ''
		};
		deleteBody = t('ms.deleteBody', { name: target.name });
		deleting = 'asking';
	}
	/** What the dialog says when the delete was not done, by what the API answered. */
	function deleteRefusal(outcome: Exclude<MappingMutationOutcome<unknown>, { kind: 'success' }>) {
		switch (outcome.kind) {
			case 'impact_confirmation_required':
				return t('ms.deleteInUse', {
					count: referenceCount(
						outcome.references?.count ?? 0,
						outcome.references?.countIsLowerBound ?? false
					)
				});
			case 'conflict': {
				const reason = outcome.body.reason;
				if (reason === 'referenced') {
					const references = outcome.body.references;
					const known =
						typeof references === 'object' && references !== null
							? (references as { count?: unknown; countIsLowerBound?: unknown })
							: {};
					return t('ms.deleteInUse', {
						count: referenceCount(Number(known.count) || 0, known.countIsLowerBound === true)
					});
				}
				if (reason === 'scan_incomplete') return t('ms.deleteUsageUnknown');
				return t('ms.deleteConflict');
			}
			case 'paused':
				return t('common.releasePaused');
			case 'outcome_unknown':
				return t('ms.deleteUnknown');
			default:
				return t('ms.deleteFailed');
		}
	}
	/** Closes the dialog. A delete whose outcome is still open stays remembered for next time. */
	function cancelDelete() {
		if (!unsettled()) {
			resetAttempt();
			target = null;
		}
		deleting = null;
	}
</script>

<Page>
	<PageHeader
		title={id === 'new' ? t('ms.create') : (editor.detail?.display_name ?? t('mc.page.setTitle'))}
	>
		{#snippet back()}<BackLink href={listHref}>{t('nav.data.mappingSets')}</BackLink>{/snippet}
		{#snippet actions()}
			{#if id !== 'new' && editable && editor.detail}
				<Button
					variant="danger"
					size="sm"
					icon="trash"
					loading={deleting === 'checking'}
					disabled={(deleting !== null && deleting !== 'checking') || editor.locked}
					onclick={askDelete}>{t('ms.delete')}</Button
				>
			{/if}
		{/snippet}
	</PageHeader>
	{#if id === 'new' && !canWrite}<EmptyState icon="lock" title={t('access.none.title')} />
	{:else if editor.phase === 'loading'}<LoadingState label={t('common.loading')} />
	{:else if editor.phase === 'unavailable'}<EmptyState icon="map" title={t('mc.unavailable')} />
	{:else}
		{#if editor.phase === 'failed'}<Callout tone="warning" live
				>{saveErrorMessage || t('mc.actionFailed')}
				<Button
					disabled={deleting !== null}
					onclick={() => (editor.context && editor.dirty ? save() : reload())}
					>{t('common.retry')}</Button
				></Callout
			>{/if}
		{#if editor.phase === 'paused'}<Callout tone="info" live>{t('common.releasePaused')}</Callout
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
		<BusyScope busy={!editable || editor.locked || editor.readonlyReason || deleting !== null}>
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
			<BusyScope busy={editor.locked || deleting !== null}>
				<SaveBar
					subject={saveSubject(
						t('nav.data.mappingSets'),
						editor.detail?.display_name ?? editor.form.value.name
					)}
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
	open={deleting === 'asking' || deleting === 'deleting'}
	title={t('ms.deleteTitle')}
	body={deleteBody}
	confirmLabel={t('ms.delete')}
	tone="danger"
	busy={deleting === 'deleting'}
	onconfirm={() => void confirmDelete()}
	oncancel={cancelDelete}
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

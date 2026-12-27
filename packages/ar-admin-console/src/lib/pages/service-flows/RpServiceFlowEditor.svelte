<script lang="ts">
	import type { FlowEditorState } from '@authrim/ar-lib-core';
	import { isUnexposedRouteError } from '#lib/api/api-error.js';
	import { signInRefusalKey } from '#lib/api/sign-in-refusal.js';
	import type { RpServiceFlowClient, RpServiceFlowDefinition } from '#lib/api/rp-service-flow.js';
	import { MAX_FLOW_CONSENT_STEPS } from '@authrim/ar-lib-core/types/flow-step-condition';
	import { t, type MessageKey } from '#lib/i18n/i18n.svelte.js';
	import { Draft } from '#lib/ui/save/draft.svelte.js';
	import SaveScope from '#lib/ui/save/SaveScope.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import ConfirmDialog from '#lib/ui/patterns/ConfirmDialog.svelte';
	import Disclosure from '#lib/ui/patterns/Disclosure.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import ScreenField from './ScreenField.svelte';
	import AccountFlowStep from './AccountFlowStep.svelte';
	import {
		initialState,
		generalParts,
		visibleGroups,
		groupLabel,
		hasIncompleteConditions,
		partDef
	} from './account-flow-model';
	import {
		loginSpecOf,
		loginStateOf,
		loginSpecFitsForm,
		readLoginFlowEditor
	} from './login-flow-mapping';
	import { readRegistrationFlowEditor } from '@authrim/ar-lib-core/types/registration-flow-graph';
	import {
		registrationSpecOf,
		registrationStateOf,
		registrationSpecFitsForm,
		isConsoleShaped
	} from './registration-flow-mapping';
	import {
		rpServiceFlowDefinition,
		rpRegistrationServiceFlowDefinition
	} from './rp-service-flow-definition';
	let {
		clientId,
		kind = 'login',
		client,
		canRead,
		canEdit,
		disabled = false,
		dirty = $bindable(false),
		pending = $bindable(false),
		configured = $bindable(false),
		unavailable = $bindable(false)
	}: {
		clientId: string;
		kind?: 'login' | 'registration';
		client: RpServiceFlowClient;
		canRead: boolean;
		canEdit: boolean;
		disabled?: boolean;
		dirty?: boolean;
		pending?: boolean;
		configured?: boolean;
		unavailable?: boolean;
	} = $props();
	const draft = new Draft({ form: initialState('login'), screen: '' });
	let askingReload = $state(false);
	let source = $state<RpServiceFlowDefinition | null>(null);
	let loading = $state(false),
		saving = $state(false),
		failed = $state(false),
		saveFailed = $state<MessageKey | null>(null),
		saved = $state(false),
		unsupported = $state(false),
		revision = $state(0);
	let editor = $state<FlowEditorState | null>(null);
	$effect(() => {
		dirty = draft.dirty;
		pending = loading || saving || protecting;
		configured = source?.active === true;
	});
	$effect(() => {
		const id = clientId,
			flowKind = kind,
			api = client,
			readable = canRead,
			attempt = revision;
		const abort = new AbortController();
		loading = readable;
		failed = false;
		unavailable = false;
		source = null;
		editor = null;
		unsupported = false;
		saved = false;
		if (readable)
			void api
				.get(id, abort.signal, flowKind)
				.then((value) => {
					if (abort.signal.aborted || attempt !== revision) return;
					source = value;
					if (value) {
						if (flowKind === 'registration') {
							const spec = readRegistrationFlowEditor(value.editor);
							if (!spec || !registrationSpecFitsForm(spec) || !isConsoleShaped(value.editor)) {
								unsupported = true;
								return;
							}
							editor = value.editor as FlowEditorState;
							draft.reset({
								form: registrationStateOf(spec, { name: id, scope: 'other-ui' }),
								screen: spec.screenKey
							});
							return;
						}
						const spec = readLoginFlowEditor(value.editor);
						if (!spec || !loginSpecFitsForm(spec)) {
							unsupported = true;
							return;
						}
						editor = value.editor as FlowEditorState;
						const auth = editor.nodes.find((node) => node.type === 'authentication');
						draft.reset({
							form: loginStateOf(spec, { name: id, scope: 'other-ui' }),
							screen: typeof auth?.config?.screen_ref === 'string' ? auth.config.screen_ref : ''
						});
					} else draft.reset({ form: initialState(kind), screen: '' });
				})
				.catch((error: unknown) => {
					if (!abort.signal.aborted) {
						if (isUnexposedRouteError(error)) {
							unavailable = true;
						} else {
							failed = true;
						}
					}
				})
				.finally(() => {
					if (!abort.signal.aborted) loading = false;
				});
		return () => abort.abort();
	});
	function requestReload() {
		if (pending) return;
		if (draft.dirty) askingReload = true;
		else revision++;
	}
	const screenRef = $derived(
		kind === 'registration'
			? String(draft.value.form.values['reg.screen'] ?? '')
			: draft.value.screen
	);
	const valid = $derived(!!screenRef.trim() && !hasIncompleteConditions(kind, draft.value.form));
	const groups = $derived(visibleGroups(kind, draft.value.form));
	function addConsent() {
		for (let n = 1; n <= MAX_FLOW_CONSENT_STEPS; n++)
			if (!draft.value.form.added.includes(`consent:${n}`)) {
				draft.value.form.added.push(`consent:${n}`);
				return;
			}
	}
	function removeConsent(id: string, parts: readonly string[]) {
		draft.value.form.added = draft.value.form.added.filter((value) => value !== id);
		for (const part of parts)
			for (const field of partDef(part).fields) delete draft.value.form.values[field.key];
	}
	async function save() {
		if (!canEdit || source?.readOnly || disabled || !valid || unsupported)
			throw new Error(t('cs.serviceFlow.invalid'));
		saveFailed = null;
		saved = false;
		try {
			const definition =
				kind === 'registration'
					? rpRegistrationServiceFlowDefinition(
							editor,
							registrationSpecOf(draft.value.form),
							screenRef
						)
					: rpServiceFlowDefinition(editor, loginSpecOf(draft.value.form), draft.value.screen);
			source = await client.save(clientId, definition, source?.versionId ?? null, kind);
			editor = definition;
			saved = true;
		} catch (error) {
			saveFailed = signInRefusalKey(error) ?? 'cs.serviceFlow.saveFailed';
			throw error;
		}
	}
	let protecting = $state(false);
	let protectionError = $state(false);
	async function toggleProtection() {
		if (!source?.flowId || !source.canManageProtection || !client.setProtection || draft.dirty)
			return;
		protecting = true;
		protectionError = false;
		try {
			await client.setProtection(source.flowId, !source.readOnly);
			source = { ...source, readOnly: !source.readOnly };
		} catch {
			protectionError = true;
		} finally {
			protecting = false;
		}
	}
</script>

{#if !unavailable}
	<Card
		title={t(kind === 'registration' ? 'cs.serviceFlow.registrationTitle' : 'cs.serviceFlow.title')}
	>
		<p>{t(kind === 'registration' ? 'cs.serviceFlow.registrationHelp' : 'cs.serviceFlow.help')}</p>
		{#if !canRead}<Callout tone="warning">{t('cs.serviceFlow.noAccess')}</Callout>
		{:else if loading}<LoadingState label={t('common.loading')} />
		{:else if failed}<Callout tone="warning"
				>{t('mc.loadFailed')}
				<Button onclick={() => revision++}>{t('common.retry')}</Button></Callout
			>
		{:else if unsupported}<Callout tone="warning">{t('cs.serviceFlow.unsupported')}</Callout>
		{:else}
			<SaveScope
				{draft}
				onsave={save}
				bar={false}
				guardNavigation={false}
				onstate={(value) => (saving = value.saving)}
			>
				{#snippet children(controls)}
					{#if !source?.active}<Callout tone="warning"
							>{t(
								kind === 'registration'
									? 'cs.serviceFlow.registrationMissing'
									: 'cs.serviceFlow.missing'
							)}</Callout
						>{/if}
					{#if saveFailed}<Callout tone="warning" live
							>{t(saveFailed)}
							<Button onclick={requestReload}>{t('sf.live.reload')}</Button></Callout
						>{/if}
					{#if saved && !draft.dirty}<Callout tone="info" live>{t('sf.live.saved')}</Callout>{/if}
					{#if source?.readOnly}<Callout tone="info">{t('af.live.readOnly')}</Callout>{/if}
					{#if source?.canManageProtection && source.flowId && client.setProtection && canEdit}
						<Button
							size="sm"
							disabled={protecting || draft.dirty || disabled}
							onclick={toggleProtection}
							>{t(source.readOnly ? 'af.live.unlock' : 'af.live.lock')}</Button
						>
					{/if}
					{#if protectionError}<Callout tone="warning">{t('af.live.protectionFailed')}</Callout
						>{/if}
					<fieldset disabled={!canEdit || source?.readOnly || disabled || saving || protecting}>
						<legend class="sr-only"
							>{t(
								kind === 'registration'
									? 'cs.serviceFlow.registrationTitle'
									: 'cs.serviceFlow.title'
							)}</legend
						>
						{#if kind === 'login'}
							<ScreenField
								label={t('cs.serviceFlow.screen')}
								screenKinds={[kind]}
								required
								value={draft.value.screen}
								onchange={(value) => (draft.value.screen = value)}
							/>
						{/if}
						{#each groups as group (group.id)}
							<Disclosure title={groupLabel(group)} open>
								{#each group.parts as part (part)}<AccountFlowStep
										{part}
										flow={kind}
										bind:form={draft.value.form}
									/>{/each}
								{#if group.optional}<Button
										variant="secondary"
										onclick={() => removeConsent(group.id, group.parts)}
										>{t('flow.remove', { name: groupLabel(group) })}</Button
									>{/if}
							</Disclosure>
						{/each}
						{#each generalParts(kind) as part (part)}<AccountFlowStep
								{part}
								flow={kind}
								bind:form={draft.value.form}
							/>{/each}
						<Button
							variant="secondary"
							onclick={addConsent}
							disabled={draft.value.form.added.length >= MAX_FLOW_CONSENT_STEPS}
							>{t('cs.serviceFlow.addConsent')}</Button
						>
					</fieldset>
					{#if canEdit}<div>
							<Button
								onclick={controls.save}
								loading={saving}
								disabled={source?.readOnly ||
									protecting ||
									(!controls.dirty && source?.active === true) ||
									!valid ||
									disabled ||
									saving}>{t('common.save')}</Button
							>
							<Button
								variant="secondary"
								onclick={() => {
									controls.discard();
									saveFailed = null;
									saved = false;
								}}
								disabled={!controls.dirty || disabled || saving}>{t('common.cancel')}</Button
							>
						</div>{/if}
				{/snippet}
			</SaveScope>
		{/if}
	</Card>
{/if}
<ConfirmDialog
	open={askingReload}
	title={t('sf.live.reloadTitle')}
	body={t('sf.live.reloadBody')}
	confirmLabel={t('sf.live.reload')}
	onconfirm={() => {
		askingReload = false;
		revision++;
	}}
	oncancel={() => (askingReload = false)}
/>

<style>
	fieldset {
		display: grid;
		gap: var(--space-field);
		border: 0;
		padding: 0;
		margin: 0;
		min-width: 0;
	}
</style>

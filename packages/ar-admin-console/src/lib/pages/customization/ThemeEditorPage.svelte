<script lang="ts">
	import { onDestroy, tick, untrack } from 'svelte';
	import { ApiError } from '#lib/api/api-error.js';
	import type { LoginUiThemesClient } from '#lib/api/login-ui-themes.js';
	import type { ScreensClient } from '#lib/api/screens.js';
	import type { ChoiceSource } from './screens/screen-model';
	import { t, type MessageKey } from '#lib/i18n/i18n.svelte.js';
	import ConfirmDialog from '#lib/ui/patterns/ConfirmDialog.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import SaveBar from '#lib/ui/patterns/SaveBar.svelte';
	import { saveSubject } from '#lib/ui/save/save-subject.js';
	import BackLink from '#lib/ui/primitives/BackLink.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import IconButton from '#lib/ui/primitives/IconButton.svelte';
	import Toggle from '#lib/ui/primitives/Toggle.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import { guideSignal } from '#lib/onboarding/signals.js';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import ThemeEditor from './ThemeEditor.svelte';
	import { newThemeDraft, type ThemeDraft } from './theme-draft';
	import { themeErrorKey } from './theme-errors';
	import {
		draftToValues,
		DARK_THEME_IMAGES,
		needsResave,
		openStored,
		THEME_IMAGES,
		uploadThemeImages,
		valuesToDraft,
		type StoredTheme
	} from './theme-values';

	/**
	 * A theme's page: a new one (`id` "new") or a saved one. The console's header carries the way
	 * back to the list, the theme's name, and whether it is applied with the switch that applies it;
	 * the theme's name is edited in place there, and the editor fills the rest. Changes are
	 * confirmed with the save bar (a new theme shows it from the start: it is not stored yet).
	 * Images chosen in the editor are uploaded when the theme is saved. A theme with unsaved
	 * changes is not applied (save first), so that what is applied is what was saved. An applied
	 * theme is not switched off here: applying another theme replaces it.
	 */
	interface Props {
		client: LoginUiThemesClient;
		screensClient?: ScreensClient;
		choices?: ChoiceSource;
		/** The theme, or "new". */
		id: string;
		canWrite: boolean;
		/** Uploads an image the editor holds as a file and answers its URL. */
		upload: (kind: string, file: File) => Promise<string>;
		/** The list's address (the way back). */
		listHref: string;
		/** A new theme was saved: it has an id now (the page's address follows). */
		oncreated: (id: string) => void;
		/** Changes not saved yet; the route asks before leaving. */
		dirty?: boolean;
	}

	let {
		client,
		screensClient,
		choices,
		id,
		canWrite,
		upload,
		listHref,
		oncreated,
		dirty = $bindable(false)
	}: Props = $props();

	const isNew = $derived(id === 'new');

	let phase = $state<'loading' | 'ready' | 'missing' | 'failed'>('loading');
	let name = $state('');
	let draft = $state<ThemeDraft>(newThemeDraft());
	/** The theme as stored (none for a new one): what the editor does not edit is saved as it was. */
	// Raw: it is replaced whole (opened, saved), and the editor reads it for the theme's definition.
	let stored = $state.raw<StoredTheme | undefined>(undefined);
	let version = $state(0);
	/** The applied version of this theme, or null when another (or none) is applied. */
	let appliedVersion = $state<number | null>(null);
	let saved = $state('');
	let busy = $state(false);
	/** A save is under way (`busy` is also an apply): what the save bar shows. */
	let savingNow = $state(false);
	let nameError = $state<string>();
	let editingName = $state(false);
	let nameBeforeEdit = '';
	let nameInput = $state<HTMLInputElement>();
	let editNameButton = $state<HTMLButtonElement>();
	let confirming = $state(false);

	function beginNameEdit() {
		nameBeforeEdit = name;
		nameError = undefined;
		editingName = true;
		void tick().then(() => {
			nameInput?.focus();
			nameInput?.select();
		});
	}

	function finishNameEdit() {
		const trimmed = name.trim();
		if (!trimmed) {
			nameError = t('th.page.nameRequired');
			nameInput?.focus();
			return;
		}
		name = trimmed;
		nameError = undefined;
		editingName = false;
		void tick().then(() => editNameButton?.focus());
	}

	function cancelNameEdit() {
		name = nameBeforeEdit;
		nameError = undefined;
		editingName = false;
		void tick().then(() => editNameButton?.focus());
	}

	/** What is compared to tell a change: the name and the draft as they would be saved. */
	const snapshotOf = (theName: string, theDraft: ThemeDraft) =>
		JSON.stringify({ name: theName.trim(), draft: { ...theDraft, language: '' } });
	const snapshot = () => snapshotOf(name, draft);

	// The page is gone (another theme, another tenant): a save under way stops where it is, so
	// that nothing it would still send goes to the tenant the console has moved on to.
	let gone = false;
	onDestroy(() => (gone = true));
	class Gone extends Error {}
	/**
	 * The visit of the page a save is for (the load it started after): the page moved to another
	 * theme, back again included, or is gone, and the save stops. It never resumes.
	 */
	let saving = { id: '', visit: -1 };
	const stillHere = () => {
		if (gone || id !== saving.id || loads !== saving.visit) throw new Gone();
	};

	$effect(() => {
		dirty = phase === 'ready' && snapshot() !== saved;
	});

	/** The latest load: an earlier one answering late (the page moved on) is not taken. */
	let loads = 0;

	async function load() {
		const turn = ++loads;
		const target = id;
		const current = () => !gone && turn === loads && id === target;
		phase = 'loading';
		// Starting over from what is stored: a name error from before no longer applies.
		nameError = undefined;
		if (isNew) {
			name = '';
			nameBeforeEdit = '';
			editingName = canWrite;
			draft = newThemeDraft();
			stored = undefined;
			version = 0;
			appliedVersion = null;
			saved = snapshot();
			phase = 'ready';
			if (editingName) void tick().then(() => nameInput?.focus());
			return;
		}
		try {
			const { theme, active } = await client.get(target);
			let applied: number | null = null;
			if (active) {
				const list = await client.list();
				applied = list.active?.theme_id === target ? list.active.version : null;
			}
			if (!current()) return;
			name = theme.name;
			nameBeforeEdit = theme.name;
			editingName = false;
			draft = valuesToDraft(theme.values);
			stored = openStored(theme.values);
			version = theme.version;
			appliedVersion = applied;
			// A theme the editor would save differently (saved before the bars) opens with changes to
			// save: applying it as stored would not show what the editor shows.
			saved = needsResave(stored) ? '' : snapshot();
			phase = 'ready';
		} catch (error) {
			if (!current()) return;
			phase = error instanceof ApiError && error.status === 404 ? 'missing' : 'failed';
		}
	}

	/** The theme this page has just created: its address follows, and nothing is to load. */
	let created: string | null = null;

	// Loaded again only when the theme changes: what load() reads and writes is not followed. A
	// new theme that was just saved keeps its page as it is (changes made while it was saved too).
	$effect(() => {
		const current = id;
		untrack(() => {
			const justCreated = current === created;
			created = null;
			if (!justCreated) void load();
		});
	});

	/** Put the uploaded images' URLs in the draft, where the admin has not chosen again since. */
	function takeUploads(sent: ThemeDraft, uploaded: ThemeDraft) {
		for (const image of THEME_IMAGES) {
			if (draft[image.field] === sent[image.field]) draft[image.field] = uploaded[image.field];
		}
		for (const image of DARK_THEME_IMAGES) {
			if (draft.darkImages[image.field] === sent.darkImages[image.field]) {
				draft.darkImages[image.field] = uploaded.darkImages[image.field];
			}
		}
	}

	async function save() {
		const trimmed = name.trim();
		if (!trimmed) {
			if (!editingName) beginNameEdit();
			nameError = t('th.page.nameRequired');
			return;
		}
		nameError = undefined;
		busy = true;
		savingNow = true;
		saving = { id, visit: loads };
		// The theme as it was when the save started: what it is saved over, and its version.
		const over = stored;
		const from = version;
		// What is saved is the draft as it is now; changes made while it is saved stay unsaved.
		// Its nested parts are copied: edits made after the save must not change what it compares with.
		const sent: ThemeDraft = {
			...draft,
			darkImages: $state.snapshot(draft.darkImages),
			texts: $state.snapshot(draft.texts),
			backgroundFilters: $state.snapshot(draft.backgroundFilters),
			cardImageFilters: $state.snapshot(draft.cardImageFilters),
			panelImageFilters: $state.snapshot(draft.panelImageFilters)
		};
		try {
			let uploaded: ThemeDraft;
			try {
				uploaded = await uploadThemeImages(sent, async (kind, file) => {
					stillHere();
					return upload(kind, file);
				});
			} catch (error) {
				if (error instanceof Gone) return;
				toast.error(t('th.error.upload'));
				return;
			}
			stillHere();
			const input = { name: trimmed, values: draftToValues(uploaded, over) };
			const theme = isNew
				? await client.create(input)
				: await client.update(saving.id, from, input);
			stillHere();
			takeUploads(sent, uploaded);
			// What was saved is what the theme now is: the next save compares with it.
			stored = { values: theme.values, opened: uploaded };
			version = theme.version;
			saved = snapshotOf(trimmed, uploaded);
			nameBeforeEdit = theme.name;
			if (name.trim() === trimmed) {
				name = theme.name;
				editingName = false;
			}
			if (isNew) {
				created = theme.id;
				toast.success(t('th.toast.created'));
				oncreated(theme.id);
			} else {
				toast.success(t('th.toast.saved'));
			}
			guideSignal('theme.saved');
		} catch (error) {
			if (error instanceof Gone) return;
			const key = themeErrorKey(error, 'th.error.save');
			if (key === 'th.error.nameTaken') {
				if (!editingName) beginNameEdit();
				nameError = t(key);
			} else toast.error(t(key));
		} finally {
			busy = false;
			savingNow = false;
		}
	}

	async function apply() {
		busy = true;
		const target = id;
		try {
			const active = await client.apply(target, version);
			if (gone || id !== target) return;
			appliedVersion = active.version;
			confirming = false;
			toast.success(t('th.toast.applied', { name: name.trim() }));
			guideSignal('theme.applied');
		} catch (error) {
			toast.error(t(themeErrorKey(error, 'th.error.apply')));
		} finally {
			busy = false;
		}
	}

	const title = $derived(name.trim() || t('th.page.new'));
	const applied = $derived(appliedVersion !== null);
	/** Applied, and saved again since: the screens still show the version applied. */
	const pending = $derived(appliedVersion !== null && appliedVersion < version);
	/** Why the switch cannot be pressed, said with it. */
	const applyNote = $derived(
		applied ? t('th.page.appliedNote') : dirty ? t('th.page.applyUnsaved') : undefined
	);
	const loadMessage: Record<'missing' | 'failed', MessageKey> = {
		missing: 'th.page.notFound',
		failed: 'th.page.loadFailed'
	};
</script>

{#snippet editNameAction()}
	<IconButton
		icon="pencil"
		size="sm"
		label={t('th.page.editName')}
		bind:element={editNameButton}
		data-guide="theme-name-edit"
		onclick={beginNameEdit}
	/>
{/snippet}

{#snippet editNameForm()}
	<form
		class="name-editor"
		data-guide="theme-name"
		onsubmit={(event) => {
			event.preventDefault();
			finishNameEdit();
		}}
	>
		<div class="name-editor__row">
			<label class="sr-only" for="theme-name">{t('th.page.name')}</label>
			<input
				id="theme-name"
				bind:this={nameInput}
				bind:value={name}
				maxlength="80"
				aria-required="true"
				aria-invalid={nameError ? 'true' : undefined}
				aria-describedby={nameError ? 'theme-name-error' : 'theme-name-hint'}
				oninput={() => (nameError = undefined)}
				onkeydown={(event) => {
					if (event.key === 'Escape') {
						event.preventDefault();
						cancelNameEdit();
					}
				}}
			/>
			<Button type="submit" variant="primary" size="sm">{t('th.page.nameDone')}</Button>
			<Button variant="ghost" size="sm" onclick={cancelNameEdit}>{t('common.cancel')}</Button>
		</div>
		{#if nameError}
			<p class="name-editor__error" id="theme-name-error" role="alert">{nameError}</p>
		{:else}
			<p class="name-editor__hint" id="theme-name-hint">{t('th.page.nameHint')}</p>
		{/if}
	</form>
{/snippet}

<Page>
	<PageHeader
		{title}
		titleAction={canWrite && phase === 'ready' && !editingName ? editNameAction : undefined}
		titleEditor={canWrite && phase === 'ready' && editingName ? editNameForm : undefined}
	>
		{#snippet back()}
			<BackLink href={listHref}>{t('th.page.back')}</BackLink>
		{/snippet}
		{#snippet badges()}
			{#if phase === 'ready' && !isNew}
				<Badge tone={applied ? 'success' : 'neutral'} dot={applied}
					>{t(applied ? 'th.list.active' : 'th.page.notApplied')}</Badge
				>
				{#if pending}<Badge tone="warning">{t('th.list.pending')}</Badge>{/if}
				{#if canWrite}
					<span class="apply" data-guide="theme-apply" title={applyNote}>
						<Toggle
							label={t('th.action.apply')}
							describedBy={applyNote ? 'theme-apply-note' : undefined}
							disabled={busy || dirty || applied}
							bind:checked={() => applied, (next) => (confirming = next)}
						/>
						{#if applyNote}<span class="sr-only" id="theme-apply-note">{applyNote}</span>{/if}
					</span>
				{/if}
			{/if}
		{/snippet}
		{#snippet actions()}
			{#if canWrite && phase === 'ready' && pending}
				<Button
					variant="secondary"
					disabled={busy || dirty}
					title={dirty ? t('th.page.applyUnsaved') : undefined}
					onclick={() => (confirming = true)}>{t('th.page.applyChanges')}</Button
				>
			{/if}
		{/snippet}
	</PageHeader>

	{#if phase === 'loading'}
		<LoadingState label={t('common.loading')} />
	{:else if phase === 'missing' || phase === 'failed'}
		<EmptyState icon="warningCircle" title={t(loadMessage[phase])}>
			{#snippet action()}
				{#if phase === 'failed'}
					<Button size="sm" onclick={load}>{t('common.retry')}</Button>
				{:else}
					<Button size="sm" href={listHref}>{t('th.page.back')}</Button>
				{/if}
			{/snippet}
		</EmptyState>
	{:else}
		<ThemeEditor bind:draft {stored} {screensClient} {choices} />
	{/if}
	{#if canWrite && phase === 'ready'}
		<!-- A new theme is not stored yet: the bar is there from the start. -->
		<SaveBar
			subject={saveSubject(t('nav.custom.branding'), name)}
			dirty={dirty || isNew}
			saving={savingNow}
			invalid={!!nameError}
			saveLabel={t('th.page.save')}
			saveGuide="theme-save"
			onsave={save}
			ondiscard={() => void load()}
		/>
	{/if}
</Page>

<ConfirmDialog
	open={confirming}
	title={t('th.apply.title', { name: name.trim() })}
	body={t('th.apply.body')}
	confirmLabel={t('th.apply.confirm')}
	{busy}
	onconfirm={apply}
	oncancel={() => (confirming = false)}
/>

<style>
	.apply {
		display: inline-flex;
		align-items: center;
	}

	.name-editor {
		display: grid;
		gap: 4px;
		width: min(100%, 520px);
	}

	.name-editor__row {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 6px;
	}

	.name-editor input {
		flex: 1 1 220px;
		min-width: 0;
		height: calc(var(--fs-page-title) * 1.6);
		padding: 0 10px;
		border: 1px solid var(--border-strong);
		border-radius: var(--radius-control);
		background: var(--bg-input);
		color: var(--text-primary);
		font: inherit;
		font-size: var(--fs-page-title);
		font-weight: var(--heading-weight);
	}

	.name-editor input:focus-visible {
		border-color: var(--focus-ring);
		outline: 2px solid color-mix(in srgb, var(--focus-ring) 35%, transparent);
		outline-offset: 0;
	}

	.name-editor input[aria-invalid='true'] {
		border-color: var(--danger);
	}

	.name-editor__hint,
	.name-editor__error {
		margin: 0;
		font-size: var(--fs-caption);
	}

	.name-editor__hint {
		color: var(--text-muted);
	}

	.name-editor__error {
		color: var(--danger);
	}
</style>

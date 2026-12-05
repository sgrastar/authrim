<script lang="ts">
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { useBusy } from '../busy/busy';
	import Icon from '../icons/Icon.svelte';
	import type { ChoiceOption } from '../primitives/RadioGroup.svelte';

	/**
	 * A multi-select that shows its choices as removable chips: the field holds the chips and a
	 * text box; the ▾ (or typing, or ↓) opens the list of values below, and choosing one adds
	 * it as a chip (choosing it again removes it). Several chips in one field mean "any of them".
	 *
	 * Keyboard: type to narrow the list; ↑/↓ move through it; Enter or comma adds the highlighted
	 * value (the first match when none is highlighted); Backspace in the empty box removes the
	 * last chip; Esc closes the list. × on a chip removes it; the × at the end clears them all.
	 */
	interface Props {
		label: string;
		/** The values that can be chosen, with their labels. */
		options: readonly ChoiceOption[];
		/** The chosen values, in the order they were chosen. */
		value?: string[];
		placeholder?: string;
		/** Keep the label for screen readers only (e.g. inside a filter bar). */
		hideLabel?: boolean;
		size?: 'md' | 'sm';
		/** Fixed width (CSS length) so the box does not resize as chips are added; chips wrap inside it. */
		width?: string;
		/** Lines of chips the empty box is tall enough for, so it does not grow when filled. */
		rows?: number;
		disabled?: boolean;
		/** The most values that can be chosen; once reached, only removing is possible. */
		max?: number;
		/** Mark as changed (the filter bar marks edits that are not searched yet). */
		changed?: boolean;
		onchange?: (value: string[]) => void;
	}

	let {
		label,
		options,
		value = $bindable([]),
		placeholder,
		hideLabel = false,
		size = 'md',
		width = '28rem',
		rows = 1,
		disabled = false,
		max,
		changed = false,
		onchange
	}: Props = $props();

	const uid = $props.id();
	const busy = useBusy();

	let root = $state<HTMLDivElement>();
	let input = $state<HTMLInputElement>();
	let text = $state('');
	let open = $state(false);
	let active = $state(-1);

	// A chosen value the list no longer knows is still shown (by its value) and removable.
	const known = $derived(new Map(options.map((option) => [option.value, option.label])));
	const shown = $derived(
		options.filter((option) => {
			const q = text.trim().toLowerCase();
			return !q || option.label.toLowerCase().includes(q) || option.value.toLowerCase().includes(q);
		})
	);
	const activeId = $derived(
		open && active >= 0 && active < shown.length ? `${uid}-o${active}` : undefined
	);
	const inactive = $derived(disabled || busy());

	function set(next: string[]) {
		value = next;
		onchange?.(next);
	}

	const full = $derived(max !== undefined && value.length >= max);

	function toggle(choice: string) {
		if (inactive) return;
		if (options.find((o) => o.value === choice)?.disabled) return;
		if (!value.includes(choice) && full) {
			text = '';
			return;
		}
		set(value.includes(choice) ? value.filter((v) => v !== choice) : [...value, choice]);
		text = '';
	}

	function remove(choice: string) {
		set(value.filter((v) => v !== choice));
		input?.focus();
	}

	function show() {
		if (inactive) return;
		open = true;
	}

	function addFromText() {
		const pick = shown[active] ?? shown[0];
		if (pick && (active >= 0 || !value.includes(pick.value))) toggle(pick.value);
		else text = '';
		active = -1;
	}

	function onkeydown(event: KeyboardEvent) {
		// Keys that belong to the input method (confirming a conversion) are left to it.
		if (event.isComposing || inactive) return;
		if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
			event.preventDefault();
			if (!open) return show();
			const n = shown.length;
			if (n) {
				active =
					active < 0
						? event.key === 'ArrowDown'
							? 0
							: n - 1
						: (active + (event.key === 'ArrowDown' ? 1 : -1) + n) % n;
				root
					?.querySelector(`#${CSS.escape(`${uid}-o${active}`)}`)
					?.scrollIntoView({ block: 'nearest' });
			}
		} else if (event.key === 'Enter' || event.key === ',') {
			// Enter on an empty, closed box is left to the form (a search).
			if (event.key === 'Enter' && !open && !text) return;
			event.preventDefault();
			// Consumed here: do not let FilterBar also treat this Enter as a search.
			event.stopPropagation();
			if (open || text) addFromText();
		} else if (event.key === 'Backspace' && !text && value.length) {
			set(value.slice(0, -1));
		} else if (event.key === 'Escape' && (open || text)) {
			event.preventDefault();
			event.stopPropagation();
			open = false;
			text = '';
			active = -1;
		}
	}

	function onfocusout(event: FocusEvent) {
		if (!root?.contains(event.relatedTarget as Node | null)) {
			open = false;
			active = -1;
			text = '';
		}
	}
</script>

<div
	class="tags"
	class:tags--sm={size === 'sm'}
	class:is-changed={changed}
	style:--tags-width={width}
	style:--tags-rows={rows}
	bind:this={root}
	{onfocusout}
>
	<label class="tags__label" class:sr-only={hideLabel} for="{uid}-input">
		{label}{#if changed}<span class="sr-only"> ({t('common.changed')})</span>{/if}
	</label>
	<div
		class="tags__box"
		class:is-open={open}
		class:is-disabled={inactive}
		role="presentation"
		onclick={(event) => {
			if (event.target === event.currentTarget) {
				input?.focus();
				show();
			}
		}}
	>
		<ul class="tags__chips" aria-label={t('tag.selected', { label })}>
			{#each value as chosen (chosen)}
				<li class="chip">
					<span>{known.get(chosen) ?? chosen}</span>
					<button
						type="button"
						class="chip__remove"
						disabled={inactive}
						aria-label={t('tag.remove', { name: known.get(chosen) ?? chosen })}
						onclick={() => remove(chosen)}><Icon name="close" /></button
					>
				</li>
			{/each}
		</ul>
		<input
			bind:this={input}
			id="{uid}-input"
			role="combobox"
			aria-expanded={open}
			aria-controls="{uid}-list"
			aria-autocomplete="list"
			aria-activedescendant={activeId}
			autocomplete="off"
			spellcheck="false"
			readonly={inactive}
			placeholder={value.length ? undefined : placeholder}
			bind:value={text}
			oninput={() => {
				show();
				active = text.trim() ? 0 : -1;
			}}
			onfocus={show}
			{onkeydown}
		/>
		{#if value.length}
			<button
				type="button"
				class="tags__end"
				disabled={inactive}
				aria-label={t('tag.clear', { label })}
				onclick={() => {
					set([]);
					input?.focus();
				}}><Icon name="close" /></button
			>
		{/if}
		<button
			type="button"
			class="tags__end"
			class:is-open={open}
			disabled={inactive}
			tabindex="-1"
			aria-label={t('tag.toggle', { label })}
			onmousedown={(event) => event.preventDefault()}
			onclick={() => {
				if (open) {
					open = false;
					text = '';
					active = -1;
				} else {
					input?.focus();
					show();
				}
			}}><Icon name="caret" /></button
		>
	</div>
	{#if open}
		<ul
			class="tags__list"
			id="{uid}-list"
			role="listbox"
			aria-label={label}
			aria-multiselectable="true"
		>
			{#each shown as option, index (option.value)}
				{@const selected = value.includes(option.value)}
				<!-- Keyboard: the combobox input above moves and chooses (aria-activedescendant). -->
				<!-- svelte-ignore a11y_click_events_have_key_events -->
				<li
					id="{uid}-o{index}"
					role="option"
					aria-selected={selected}
					class="opt"
					class:is-active={index === active}
					class:is-selected={selected}
					onmousedown={(event) => event.preventDefault()}
					onclick={() => toggle(option.value)}
					onmousemove={() => (active = index)}
				>
					{option.label}
				</li>
			{:else}
				<li class="opt opt--none" role="presentation">{t('tag.none')}</li>
			{/each}
			{#if full}
				<li class="opt opt--none" role="status">{t('tag.max', { n: max ?? 0 })}</li>
			{/if}
		</ul>
	{/if}
</div>

<style>
	.tags {
		position: relative;
		display: grid;
		gap: 5px;
		min-width: 0;
		inline-size: min(100%, var(--tags-width, 28rem));
		flex: 0 0 auto;
		max-inline-size: 100%;
	}

	.tags__label {
		color: var(--text-secondary);
		font-size: var(--fs-label);
		font-weight: var(--fw-semibold);
	}

	.tags__box {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 4px;
		min-height: calc(var(--control-h) * var(--tags-rows, 1));
		padding: 2px 4px;
		border: 1px solid var(--border-strong);
		border-radius: var(--radius-control);
		background: var(--bg-input);
		cursor: text;
	}

	.tags--sm .tags__box {
		min-height: calc(var(--control-h-sm) * var(--tags-rows, 1));
	}

	.tags__box:focus-within {
		border-color: var(--focus-ring);
		outline: 2px solid color-mix(in srgb, var(--focus-ring) 35%, transparent);
	}

	.tags__box.is-disabled {
		background: var(--bg-subtle);
		cursor: not-allowed;
	}

	:global(:root[data-change-highlight='on']) .is-changed .tags__box {
		border-color: var(--changed-edge);
		background-image: linear-gradient(var(--changed-bg), var(--changed-bg));
	}

	.tags__chips {
		display: contents;
		margin: 0;
		padding: 0;
		list-style: none;
	}

	.chip {
		display: inline-flex;
		align-items: center;
		gap: 2px;
		max-width: 100%;
		padding-inline: 8px 2px;
		border-radius: var(--radius-xs);
		background: var(--bg-hover);
		color: var(--text-primary);
		font-size: var(--fs-body);
		line-height: var(--lh-body);
	}

	.chip__remove,
	.tags__end {
		display: grid;
		place-items: center;
		width: var(--control-h-xs);
		height: var(--control-h-xs);
		padding: 0;
		border: 0;
		border-radius: var(--radius-xs);
		background: transparent;
		color: var(--text-muted);
		cursor: pointer;
		--icon-size: var(--icon-sm);
	}

	.chip__remove:hover,
	.tags__end:hover {
		background: var(--bg-hover);
		color: var(--text-primary);
	}

	.tags__end:first-of-type {
		margin-inline-start: auto;
	}

	.tags__end.is-open :global(svg) {
		transform: rotate(180deg);
	}

	input {
		flex: 1 1 60px;
		min-width: 60px;
		height: calc(var(--control-h-sm) - 6px);
		padding-inline: 6px;
		border: 0;
		outline: 0;
		background: transparent;
		color: var(--text-primary);
		font: inherit;
		font-size: var(--fs-body);
	}

	input::placeholder {
		color: var(--text-muted);
		opacity: 1;
	}

	.tags__list {
		position: absolute;
		inset-inline: 0;
		inset-block-start: 100%;
		z-index: var(--z-menu);
		max-height: 260px;
		margin: 4px 0 0;
		padding: 4px;
		overflow-y: auto;
		list-style: none;
		border: 1px solid var(--border-strong);
		border-radius: var(--radius-control);
		background: var(--bg-card);
		box-shadow: var(--shadow-lg);
	}

	.opt {
		padding: 6px 10px;
		border-radius: var(--radius-xs);
		color: var(--text-secondary);
		font-size: var(--fs-body);
		cursor: pointer;
	}

	.opt.is-selected {
		color: var(--text-primary);
		font-weight: var(--fw-semibold);
		background: var(--bg-subtle);
	}

	.opt.is-active {
		background: var(--bg-hover);
	}

	.opt--none {
		color: var(--text-muted);
		cursor: default;
	}
</style>

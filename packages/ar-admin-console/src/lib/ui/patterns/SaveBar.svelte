<script lang="ts">
	import { untrack } from 'svelte';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import type { SaveSubject } from '../save/save-subject';
	import Button from '../primitives/Button.svelte';

	/**
	 * Confirms settings that do not take effect immediately. It rises from the bottom edge of
	 * the window as soon as something is changed and sinks back once the changes are saved or
	 * discarded — always at the bottom of what is on screen, however long or short the page.
	 * It floats as a compact card, centred on the column it is placed in (measured, so it
	 * follows the left nav and narrow screens), and while shown the page keeps room at its end
	 * so the last setting can be scrolled above it. Normally placed by SaveScope.
	 * While there is something to save its outline glows softly in the main colour (it holds
	 * still while saving and while a field needs fixing), and the card lets a little of the
	 * page show through.
	 * Its first line names what Save will save, so the admin never has to guess which of the
	 * things on screen it belongs to.
	 */
	interface Props {
		/**
		 * What is saved (`saveSubject('Session profile', 'Default')`), shown as the bar's
		 * heading: the feature, then the name of the thing edited — on one line where they fit,
		 * the name on a line of its own where they do not. A plain
		 * string is a feature with nothing to name.
		 */
		subject: SaveSubject | string;
		dirty: boolean;
		saving?: boolean;
		/** A field holds something that cannot be saved: the bar says so, Save points to it. */
		invalid?: boolean;
		onsave: () => void;
		ondiscard: () => void;
		/** What the Save button says where "Save" alone would not tell what it does. */
		saveLabel?: string;
		/** What is wrong, in words, when `invalid` (instead of the general "fix the errors"). */
		invalidMessage?: string;
		/** A `data-guide` name for the Save button, where a guide points at it. */
		saveGuide?: string;
	}

	let {
		subject,
		dirty,
		saving = false,
		invalid = false,
		onsave,
		ondiscard,
		saveLabel,
		invalidMessage,
		saveGuide
	}: Props = $props();

	const shown = $derived(dirty || saving);
	const feature = $derived(typeof subject === 'string' ? subject : subject.feature);
	const name = $derived(typeof subject === 'string' ? undefined : subject.name);
	/** The line that says "… — save": the quoted name where there is one, else the feature. */
	const saved = $derived(
		t('common.saveOf', { subject: name ? t('common.saveName', { name }) : feature })
	);

	let slot = $state<HTMLDivElement>();
	let bar = $state<HTMLDivElement>();
	let place = $state({ left: 0, width: 0 });
	let barHeight = $state(0);

	// Follow the column: its position changes with the window, the left nav and the page width.
	$effect(() => {
		if (!slot) return;
		const measure = () => {
			const target = slot!.getBoundingClientRect();
			// position: fixed is relative to the window — unless an ancestor has a transform or
			// filter (a Storybook preview, an animated container), which re-anchors it. Where the
			// bar actually lands with the current `left` reveals that origin; subtract it.
			const origin = bar ? bar.getBoundingClientRect().left - place.left : 0;
			const left = target.left - origin;
			if (place.left !== left || place.width !== target.width)
				place = { left, width: target.width };
			barHeight = bar?.getBoundingClientRect().height ?? 0;
		};
		// Reads `place` to find the origin; untracked, or writing it would re-run this effect.
		untrack(measure);
		// Measuring changes the bar's size and the space reserved below the page. Defer those
		// writes to the next frame so they cannot re-enter the ResizeObserver delivery loop.
		let frame: number | undefined;
		const schedule = () => {
			if (frame !== undefined) return;
			frame = requestAnimationFrame(() => {
				frame = undefined;
				measure();
			});
		};
		const observer = new ResizeObserver(schedule);
		observer.observe(slot);
		if (bar) observer.observe(bar);
		window.addEventListener('resize', schedule);
		return () => {
			observer.disconnect();
			window.removeEventListener('resize', schedule);
			if (frame !== undefined) cancelAnimationFrame(frame);
		};
	});
</script>

<!-- Zero-height marker in the page column; while shown it reserves room for the bar. -->
<div
	class="save-bar-slot"
	class:is-reserving={shown}
	style:--bar-h="{barHeight}px"
	bind:this={slot}
>
	<div
		class="save-bar"
		class:is-shown={shown}
		role="region"
		aria-label={t('common.unsaved')}
		aria-hidden={shown ? undefined : 'true'}
		inert={!shown}
		bind:this={bar}
		style:left="{place.left}px"
		style:width="{place.width}px"
	>
		<div class="save-bar__card" class:is-glowing={shown && !invalid && !saving}>
			<!-- Cut short after two lines: the whole of it stays readable on hover. -->
			<div class="save-bar__subject">
				{#if name}<p class="save-bar__feature">{feature}</p>{/if}
				<p class="save-bar__saved" title={saved}>{saved}</p>
			</div>
			<div class="save-bar__row">
				<p class="save-bar__msg" class:is-invalid={invalid} role="status">
					{shown ? (invalid ? (invalidMessage ?? t('common.fixErrors')) : t('common.unsaved')) : ''}
				</p>
				<div class="save-bar__actions">
					<Button variant="ghost" disabled={saving} onclick={ondiscard}
						>{t('common.discard')}</Button
					>
					<Button variant="primary" loading={saving} data-guide={saveGuide} onclick={onsave}>
						{saving ? t('common.saving') : (saveLabel ?? t('common.save'))}
					</Button>
				</div>
			</div>
		</div>
	</div>
</div>

<style>
	.save-bar-slot {
		height: 0;
		transition: height 260ms cubic-bezier(0.2, 0.9, 0.3, 1);
	}

	/* Room at the end of the page, so the last setting can scroll above the bar. */
	.save-bar-slot.is-reserving {
		height: calc(var(--bar-h) + 32px);
	}

	/* A lane fixed to the bottom of the window over the column (left/width measured); the card
	   floats in its middle. The lane itself lets clicks through to the page. */
	.save-bar {
		position: fixed;
		bottom: 20px;
		z-index: var(--z-save-bar);
		display: flex;
		justify-content: center;
		padding-inline: 16px;
		pointer-events: none;
		opacity: 0;
		visibility: hidden;
		/* Below the viewport edge: past its own height and the gap under it. */
		translate: 0 calc(100% + 24px);
		transition:
			translate 260ms cubic-bezier(0.4, 0, 1, 1),
			opacity 200ms ease-in,
			visibility 0s 260ms;
	}

	/* Wide enough to be found at a glance, never wider than the column. */
	.save-bar__card {
		display: flex;
		flex-direction: column;
		gap: 6px;
		width: min(100%, 680px);
		padding: 10px 12px 10px 20px;
		border: 1px solid var(--border-strong);
		border-radius: var(--radius-panel);
		/* Slightly see-through (the page shows faintly behind it), softened so text stays clear. */
		--bar-bg: color-mix(in srgb, var(--bg-card) 90%, transparent);

		background: var(--bar-bg);
		-webkit-backdrop-filter: blur(6px);
		backdrop-filter: blur(6px);
		box-shadow: var(--shadow-lg), var(--surface-highlight);
		pointer-events: auto;
	}

	/* A theme whose surfaces are glass already keeps its own. */
	:global([data-admin-theme='frosted']) .save-bar__card {
		--bar-bg: var(--surface-bg);

		-webkit-backdrop-filter: var(--surface-backdrop);
		backdrop-filter: var(--surface-backdrop);
	}

	/* Rises with a slight overshoot-free ease-out; sinks faster with an ease-in. */
	.save-bar.is-shown {
		opacity: 1;
		visibility: visible;
		translate: 0 0;
		transition:
			translate 320ms cubic-bezier(0.2, 0.9, 0.3, 1),
			opacity 160ms ease-out;
	}

	/* What is being saved, above the message: the feature and the name side by side; where
	   they do not fit on one line, the name moves to a line of its own. */
	.save-bar__subject {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		gap: 1px 6px;
		font-size: var(--fs-small);
	}

	.save-bar__feature {
		max-width: 100%;
		margin: 0;
		overflow: hidden;
		color: var(--text-secondary);
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	/* Up to two lines, cut short after that. */
	.save-bar__saved {
		display: -webkit-box;
		min-width: 0;
		margin: 0;
		overflow: hidden;
		font-weight: var(--fw-semibold);
		overflow-wrap: anywhere;
		-webkit-box-orient: vertical;
		-webkit-line-clamp: 2;
		line-clamp: 2;
	}

	.save-bar__row {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 10px 24px;
	}

	.save-bar__msg {
		margin: 0;
		font-size: var(--fs-body);
		font-weight: var(--fw-semibold);
	}

	/* Same colour as the changes it saves. */
	:global(:root[data-change-highlight='on']) .is-shown .save-bar__card {
		border-color: var(--changed-edge);
		background: linear-gradient(var(--changed-bg), var(--changed-bg)), var(--bar-bg);
	}

	/* The outline stays a hairline; only the halo around it breathes in the main colour. */
	.save-bar__card.is-glowing {
		border-color: color-mix(in srgb, var(--primary) 55%, var(--border-strong));
		animation: save-bar-glow 2.2s ease-in-out infinite;
	}

	@keyframes save-bar-glow {
		0%,
		100% {
			box-shadow:
				var(--shadow-lg),
				var(--surface-highlight),
				0 0 8px 0 color-mix(in srgb, var(--primary) 14%, transparent);
		}

		50% {
			box-shadow:
				var(--shadow-lg),
				var(--surface-highlight),
				0 0 0 1px color-mix(in srgb, var(--primary) 28%, transparent),
				0 0 24px 3px color-mix(in srgb, var(--primary) 40%, transparent);
		}
	}

	.save-bar__actions {
		display: flex;
		gap: 8px;
		margin-inline-start: auto;
	}

	@media (prefers-reduced-motion: reduce) {
		.save-bar,
		.save-bar.is-shown {
			translate: none;
			transition:
				opacity 120ms,
				visibility 0s 120ms;
		}

		.save-bar.is-shown {
			transition: opacity 120ms;
		}

		/* No movement: the halo just stays. */
		.save-bar__card.is-glowing {
			animation: none;
			box-shadow:
				var(--shadow-lg),
				var(--surface-highlight),
				0 0 0 1px color-mix(in srgb, var(--primary) 24%, transparent),
				0 0 16px 2px color-mix(in srgb, var(--primary) 28%, transparent);
		}
	}

	.save-bar__msg.is-invalid {
		color: var(--danger);
	}
</style>

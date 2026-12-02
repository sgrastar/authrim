<script lang="ts">
	import type { Snippet } from 'svelte';
	import { provideBusy } from './busy';

	/**
	 * Marks its contents busy while `busy` is true: buttons and choices are disabled, text
	 * fields become read-only (they keep focus and their text stays selectable), links stop
	 * navigating. The control that started the action shows `loading` on its own. Renders no
	 * element, so it never changes the layout.
	 */
	interface Props {
		busy: boolean;
		/** Decide alone: the scopes around this one do not apply inside it (see provideBusy). */
		isolate?: boolean;
		children: Snippet;
	}

	let { busy, isolate = false, children }: Props = $props();

	// Read once on purpose: a scope's place in the nesting is fixed when it is set up.
	// svelte-ignore state_referenced_locally
	provideBusy(() => busy, { isolate });
</script>

{@render children()}

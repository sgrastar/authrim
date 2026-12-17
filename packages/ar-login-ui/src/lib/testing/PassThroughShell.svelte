<script lang="ts">
	// A stand-in for AuthPageShell in page tests: the page's own content, without the branding stores.
	import type { Snippet } from 'svelte';
	let { children }: { children: Snippet } = $props();
</script>

<main>{@render children()}</main>

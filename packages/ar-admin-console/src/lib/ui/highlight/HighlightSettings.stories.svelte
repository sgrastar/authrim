<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import HighlightDemo from './HighlightDemo.svelte';
	const { Story } = defineMeta({ title: 'Settings/Change highlighting', component: HighlightDemo });
</script>

<Story name="Personal preference" />

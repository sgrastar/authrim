<script lang="ts">
	/** Mounts the page under the stores the route layout provides. */
	import { initializeLoginUIStores } from '#lib/stores/login-ui-context.js';
	import Page from './+page.svelte';

	initializeLoginUIStores();
</script>

<Page />

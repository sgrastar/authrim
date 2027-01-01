<script lang="ts">
	import { createFakeSchemaSetting } from '#lib/api/fake/schema-setting-fake.js';
	import SchemaSetting from '#lib/pages/schema-setting/SchemaSetting.svelte';

	const client = createFakeSchemaSetting({ delay: 120 });
</script>

<SchemaSetting {client} tenantId="acme" />

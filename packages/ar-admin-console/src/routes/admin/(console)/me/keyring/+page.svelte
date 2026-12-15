<script lang="ts">
	import { httpWalletCredentials } from '#lib/api/wallet-credentials.js';
	import { httpWalletRefusals } from '#lib/api/wallet-refusals.js';
	import Keyring from '#lib/pages/keyring/Keyring.svelte';
</script>

<Keyring client={httpWalletCredentials} refusals={httpWalletRefusals} />

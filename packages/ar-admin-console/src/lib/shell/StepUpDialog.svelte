<script lang="ts">
	import { onMount } from 'svelte';
	import { setStepUpPrompt, type StepUpPromptRequest } from '#lib/api/admin-step-up.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import ConfirmDialog from '#lib/ui/patterns/ConfirmDialog.svelte';
	import { stepUpAsker, stepUpPromptBody } from './step-up-prompt';

	/**
	 * Asks the admin before a step-up: "This operation is L2. It takes one passkey verification and
	 * one second-factor verification (security key, Keyring or authenticator app). Continue?". Mounted once by the console; every operation run
	 * through `withStepUp` asks here. `request` opens it without the registry (Storybook).
	 */
	interface Props {
		request?: StepUpPromptRequest | null;
		onanswer?: (go: boolean) => void;
	}

	let { request: shown = null, onanswer }: Props = $props();

	let asked = $state<StepUpPromptRequest | null>(null);
	const request = $derived(asked ?? shown);
	const asker = stepUpAsker((next) => (asked = next));

	onMount(() => {
		const unregister = setStepUpPrompt(asker.ask);
		return () => {
			unregister();
			// Leaving the console with the dialog open declines it, so nothing waits on it.
			asker.close();
		};
	});

	function settle(go: boolean) {
		asker.settle(go);
		onanswer?.(go);
	}
	function confirm() {
		if (request?.blocked === 'second_factor_missing') {
			// Keep the original page and its draft while the admin registers their own factor.
			window.open('/admin/me#second-factors', '_blank', 'noopener,noreferrer');
		}
		settle(!request?.blocked);
	}
</script>

<ConfirmDialog
	open={request !== null}
	title={t(request?.blocked ? `stepUp.${request.blocked}.title` : 'stepUp.title')}
	body={request ? stepUpPromptBody(request, t) : ''}
	confirmLabel={t(
		request?.blocked === 'second_factor_missing'
			? 'stepUp.register'
			: request?.blocked
				? 'common.close'
				: 'stepUp.confirm'
	)}
	onconfirm={confirm}
	oncancel={() => settle(false)}
/>

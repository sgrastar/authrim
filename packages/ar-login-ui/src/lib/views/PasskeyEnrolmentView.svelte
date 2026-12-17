<script module lang="ts">
	export type PasskeyEnrolmentState =
		| 'checking'
		| 'ready'
		| 'registering'
		| 'done'
		| 'finishing'
		| 'used'
		| 'expired'
		| 'revoked'
		| 'invalid'
		| 'already_has_passkey'
		| 'account_unavailable'
		| 'unsupported'
		| 'cancelled'
		| 'rate_limited'
		| 'error';
</script>

<script lang="ts">
	/**
	 * The passkey enrolment page (`/enroll/passkey`): an administrator's link brings a person here to
	 * register a passkey. Drawn from the page's state; the route reads the link and runs the
	 * registration.
	 */
	import { LL } from '$i18n/i18n-svelte';
	import { Alert, Button, Card, Spinner } from '#lib/components/index.js';
	import AuthPageShell from '#lib/components/AuthPageShell.svelte';
	import { useLoginUIStores } from '#lib/stores/login-ui-context.js';

	type Props = {
		state: PasskeyEnrolmentState;
		/** Starts the browser's passkey prompt. */
		onRegister?: () => void;
		/** Tries again after a cancel, a rate limit or an error. */
		onRetry?: () => void;
		/** Asks again whether sign-in is available (shown once the page stopped asking by itself). */
		onCheckAgain?: () => void;
		/** True while the page is still asking by itself whether sign-in is available. */
		waiting?: boolean;
	};

	let { state, onRegister, onRetry, onCheckAgain, waiting = true }: Props = $props();
	const { brandingStore } = useLoginUIStores();

	type Message = { title: string; body: string };
	const messages = $derived<Partial<Record<PasskeyEnrolmentState, Message>>>({
		used: { title: $LL.enrol_usedTitle(), body: $LL.enrol_usedBody() },
		expired: { title: $LL.enrol_expiredTitle(), body: $LL.enrol_expiredBody() },
		revoked: { title: $LL.enrol_revokedTitle(), body: $LL.enrol_revokedBody() },
		invalid: { title: $LL.enrol_invalidTitle(), body: $LL.enrol_invalidBody() },
		already_has_passkey: { title: $LL.enrol_alreadyTitle(), body: $LL.enrol_alreadyBody() },
		account_unavailable: {
			title: $LL.enrol_unavailableTitle(),
			body: $LL.enrol_unavailableBody()
		},
		unsupported: { title: $LL.enrol_unsupportedTitle(), body: $LL.enrol_unsupportedBody() },
		cancelled: { title: $LL.enrol_cancelledTitle(), body: $LL.enrol_cancelledBody() },
		rate_limited: { title: $LL.enrol_rateLimitedTitle(), body: $LL.enrol_rateLimitedBody() },
		error: { title: $LL.enrol_errorTitle(), body: $LL.enrol_errorBody() }
	});
	const message = $derived(messages[state]);
	const canRetry = $derived(state === 'cancelled' || state === 'rate_limited' || state === 'error');
	const hasSignInLink = $derived(
		state === 'done' || state === 'used' || state === 'already_has_passkey'
	);
</script>

<svelte:head>
	<title>{$LL.enrol_register()} - {brandingStore.brandName || $LL.app_title()}</title>
	<meta name="robots" content="noindex" />
</svelte:head>

<AuthPageShell>
	<Card>
		{#if state === 'checking'}
			<div class="enrol-stack" aria-busy="true">
				<Spinner size="md" />
				<p class="auth-section-subtitle">{$LL.enrol_checking()}</p>
			</div>
		{:else if state === 'ready' || state === 'registering'}
			<div class="enrol-stack">
				<h1 class="auth-section-title">{$LL.enrol_register()}</h1>
				<p class="auth-section-subtitle">{$LL.enrol_readyBody()}</p>
				{#if state === 'registering'}
					<Alert variant="info">{$LL.enrol_registering()}</Alert>
				{/if}
				<Button class="w-full" loading={state === 'registering'} onclick={() => onRegister?.()}>
					{$LL.enrol_register()}
				</Button>
			</div>
		{:else if state === 'done'}
			<div class="enrol-stack">
				<h1 class="auth-section-title">{$LL.enrol_doneTitle()}</h1>
				<p class="auth-section-subtitle">{$LL.enrol_doneBody()}</p>
				<Button class="w-full" href="/login">{$LL.enrol_signIn()}</Button>
			</div>
		{:else if state === 'finishing'}
			<div class="enrol-stack" aria-busy={waiting}>
				<h1 class="auth-section-title">{$LL.enrol_finishingTitle()}</h1>
				<p class="auth-section-subtitle">{$LL.enrol_finishingBody()}</p>
				{#if waiting}
					<Spinner size="md" />
				{:else}
					<Button class="w-full" variant="secondary" onclick={() => onCheckAgain?.()}>
						{$LL.enrol_checkAgain()}
					</Button>
				{/if}
			</div>
		{:else if message}
			<div class="enrol-stack">
				<h1 class="auth-section-title">{message.title}</h1>
				<p class="auth-section-subtitle">{message.body}</p>
				{#if canRetry}
					<Button class="w-full" onclick={() => onRetry?.()}>{$LL.enrol_tryAgain()}</Button>
				{/if}
				{#if hasSignInLink}
					<Button class="w-full" variant="secondary" href="/login">{$LL.enrol_signIn()}</Button>
				{/if}
			</div>
		{/if}
	</Card>
</AuthPageShell>

<style>
	.enrol-stack {
		display: grid;
		gap: 1rem;
		justify-items: stretch;
		min-width: 0;
	}

	.enrol-stack h1 {
		margin: 0;
	}

	.enrol-stack :global([role='status']) {
		justify-self: center;
	}
</style>

<script lang="ts">
	/**
	 * Passkey enrolment for a link an administrator issued (`/enroll/passkey#u=<userId>&t=<token>`).
	 * The link's secret is read from the fragment once, then the address is cleaned at once; it is
	 * kept only in this component's memory.
	 */
	import { onMount } from 'svelte';
	import { startRegistration } from '@simplewebauthn/browser';
	import PasskeyEnrolmentView, {
		type PasskeyEnrolmentState
	} from '#lib/views/PasskeyEnrolmentView.svelte';
	import {
		readEnrolmentStatus,
		requestEnrolmentOptions,
		verifyEnrolment,
		type EnrolmentFailure
	} from '#lib/api/passkey-enrolment.js';
	import { parseEnrolmentFragment } from '#lib/enrolment/fragment.js';
	import { classifyPasskeyRegistrationError } from '#lib/webauthn/passkey-registration-error.js';
	import { rememberPasskeyUserOfRegistration } from '#lib/webauthn/deleted-tenant.js';

	const FIRST_DELAY_MS = 2_000;
	const SLOWER_DELAY_MS = 5_000;
	const SLOWER_AFTER_MS = 20_000;
	const GIVE_UP_AFTER_MS = 120_000;

	let phase = $state<PasskeyEnrolmentState>('checking');
	let waiting = $state(true);
	// The link's secret: memory only, never a store, storage, URL or log.
	let link: { userId: string; token: string } | null = null;
	let busy = false;
	/** What a retry repeats: the first check of the link, or the registration. */
	let lastAction: 'check' | 'register' = 'check';
	let pollTimer: ReturnType<typeof setTimeout> | undefined;
	let pollGeneration = 0;
	let destroyed = false;

	function stateForFailure(failure: EnrolmentFailure): PasskeyEnrolmentState {
		switch (failure.code) {
			case 'enrolment_link_invalid':
				return 'invalid';
			case 'enrolment_link_used':
				return 'used';
			case 'enrolment_link_expired':
				return 'expired';
			case 'enrolment_link_revoked':
				return 'revoked';
			case 'user_already_has_passkey':
				return 'already_has_passkey';
			case 'account_not_active':
			case 'account_busy':
				return 'account_unavailable';
			default:
				return failure.status === 429 ? 'rate_limited' : 'error';
		}
	}

	function stopPolling() {
		pollGeneration += 1;
		clearTimeout(pollTimer);
	}

	/** Asks every 2 s (every 5 s after a while) for up to 2 minutes whether sign-in is available. */
	function startPolling() {
		stopPolling();
		const generation = pollGeneration;
		const startedAt = Date.now();
		waiting = true;
		const tick = async () => {
			if (generation !== pollGeneration || destroyed || !link) return;
			const answer = await readEnrolmentStatus(link.userId, link.token);
			if (generation !== pollGeneration || destroyed) return;
			if (answer.ok && answer.status === 'ready') {
				phase = 'done';
				return;
			}
			if (!answer.ok && answer.status !== 0 && answer.status !== 429 && answer.status < 500) {
				phase = stateForFailure(answer);
				return;
			}
			const elapsed = Date.now() - startedAt;
			if (elapsed >= GIVE_UP_AFTER_MS) {
				waiting = false;
				return;
			}
			pollTimer = setTimeout(tick, elapsed >= SLOWER_AFTER_MS ? SLOWER_DELAY_MS : FIRST_DELAY_MS);
		};
		pollTimer = setTimeout(tick, FIRST_DELAY_MS);
	}

	async function checkStatus() {
		if (!link) return;
		lastAction = 'check';
		phase = 'checking';
		const answer = await readEnrolmentStatus(link.userId, link.token);
		if (destroyed) return;
		if (!answer.ok) {
			phase = stateForFailure(answer);
		} else if (answer.status === 'issued') {
			phase = 'ready';
		} else if (answer.status === 'pending') {
			phase = 'finishing';
			startPolling();
		} else {
			phase = 'done';
		}
	}

	async function register() {
		if (busy || !link) return;
		busy = true;
		lastAction = 'register';
		try {
			if (typeof window === 'undefined' || !window.isSecureContext || !window.PublicKeyCredential) {
				phase = 'unsupported';
				return;
			}
			phase = 'registering';
			const { userId, token } = link;
			const started = await requestEnrolmentOptions(userId, token);
			if (!started.ok) {
				phase = stateForFailure(started);
				return;
			}
			let credential: Awaited<ReturnType<typeof startRegistration>>;
			try {
				credential = await startRegistration({ optionsJSON: started.options });
			} catch (error) {
				const kind = classifyPasskeyRegistrationError(error);
				phase =
					kind === 'cancelled-or-timed-out' || kind === 'interrupted'
						? 'cancelled'
						: kind === 'authenticator-unsupported' || kind === 'configuration'
							? 'unsupported'
							: 'error';
				return;
			}
			const finished = await verifyEnrolment(userId, token, started.challengeId, credential);
			if (destroyed) return;
			if (!finished.ok) {
				phase = stateForFailure(finished);
				return;
			}
			// The same note the account page's add-passkey flow makes: whose passkey this browser holds.
			rememberPasskeyUserOfRegistration(started.options);
			if (finished.status === 'ready') {
				phase = 'done';
			} else {
				phase = 'finishing';
				startPolling();
			}
		} finally {
			busy = false;
		}
	}

	function retry() {
		if (lastAction === 'check') void checkStatus();
		else void register();
	}

	function checkAgain() {
		waiting = true;
		startPolling();
	}

	onMount(() => {
		// Read the fragment and clean the address before anything else (no await, no request).
		const parts = parseEnrolmentFragment(window.location.hash);
		history.replaceState(null, '', window.location.pathname);
		if (!parts) {
			phase = 'invalid';
		} else {
			link = parts;
			void checkStatus();
		}
		return () => {
			destroyed = true;
			stopPolling();
			link = null;
		};
	});
</script>

<PasskeyEnrolmentView
	state={phase}
	{waiting}
	onRegister={() => void register()}
	onRetry={retry}
	onCheckAgain={checkAgain}
/>

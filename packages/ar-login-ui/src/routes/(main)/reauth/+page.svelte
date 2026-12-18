<script lang="ts">
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import AuthPageShell from '#lib/components/AuthPageShell.svelte';
	import ReauthView, { type ChallengeData } from '#lib/views/ReauthView.svelte';
	import { useLoginUIStores } from '#lib/stores/login-ui-context.js';
	import { LL, getLocale } from '$i18n/i18n-svelte';
	import { passkeyAPI, emailCodeAPI, loginChallengeAPI, totpAPI } from '#lib/api/client.js';
	import { loginUiDisplayError, messageForCaughtError } from '#lib/errors/display-error.js';
	import { messageForRateLimitError } from '#lib/errors/sdk-error-mapper.js';
	import { isValidRedirectUrl } from '#lib/utils/url-validation.js';
	import { auth } from '#lib/stores/auth.js';
	import {
		fetchAuthenticationMethods,
		isHumanVerificationUnavailableFor
	} from '#lib/api/authentication-methods.js';
	import { resolveTurnstileLanguage as resolveConfiguredTurnstileLanguage } from '#lib/turnstile-options.js';
	import { startAuthentication } from '@simplewebauthn/browser';
	import { startTotpReauth, verifyTotpReauth } from './reauth-totp';
	import { resolveReauthMethods } from './reauth-methods';
	import { readReauthEmail } from './reauth-email';
	import {
		signalUnknownCredential,
		shouldSignalUnknownCredentialAfterLoginFailure
	} from '#lib/webauthn/signal.js';
	import { rememberPasskeyUserOfAssertion } from '#lib/webauthn/deleted-tenant.js';

	const { brandingStore } = useLoginUIStores();

	// ---------------------------------------------------------------------------
	// State
	// ---------------------------------------------------------------------------
	let loading = $state(true);
	let error = $state('');
	// Required by the tenant but the provider cannot verify: kept apart from `error`, which actions clear.
	let humanVerificationUnavailable = $state(false);
	let challengeId = $state('');
	let switchingAccount = $state(false);

	// Challenge data
	let challengeData = $state<ChallengeData | null>(null);

	// Auth method states
	let passkeyEnabled = $state(false);
	let emailCodeEnabled = $state(false);
	let totpEnabled = $state(false);
	let passkeyLoading = $state(false);
	let emailCodeLoading = $state(false);
	let totpLoading = $state(false);
	let totpChallengeId = $state('');
	let totpCode = $state('');
	let totpCodeRequested = $state(false);
	let email = $state('');
	let turnstileSiteKey = $state<string | null>(null);
	let humanVerificationProvider = $state<'turnstile' | 'hcaptcha' | 'recaptcha' | 'custom'>(
		'turnstile'
	);
	let humanVerificationMode = $state<'managed' | 'checkbox' | 'invisible' | 'score'>('managed');
	let turnstileRequired = $state(false);
	let turnstileToken = $state('');
	let activeTurnstileTarget = $state<string | null>(null);
	let pendingTurnstileTarget = $state<string | null>(null);
	const turnstileAction = 'authrim-reauth';

	let isDarkMode = $state(false);
	let turnstileLanguage = $state('en');
	const turnstileTheme = $derived(isDarkMode ? 'dark' : 'light');
	const authActionLoading = $derived(passkeyLoading || emailCodeLoading || totpLoading);

	// Derived
	const isPasskeySupported = $derived(
		typeof window !== 'undefined' &&
			window.PublicKeyCredential !== undefined &&
			typeof window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable === 'function'
	);

	const showPasskey = $derived(passkeyEnabled && isPasskeySupported);

	function rateLimitedMessage(minutes: number | null): string {
		return minutes === null
			? $LL.error_rateLimited()
			: $LL.error_rateLimitedRetryAfter({ minutes });
	}

	function resolveTurnstileLanguage(): string {
		return resolveConfiguredTurnstileLanguage(document.documentElement.lang, getLocale());
	}

	// ---------------------------------------------------------------------------
	// Lifecycle
	// ---------------------------------------------------------------------------
	onMount(async () => {
		const checkDarkMode = () => {
			const theme = document.documentElement.getAttribute('data-theme');
			if (theme === 'dark') return true;
			if (!theme && window.matchMedia('(prefers-color-scheme: dark)').matches) return true;
			return false;
		};
		isDarkMode = checkDarkMode();
		turnstileLanguage = resolveTurnstileLanguage();

		const observer = new MutationObserver(() => {
			isDarkMode = checkDarkMode();
			turnstileLanguage = resolveTurnstileLanguage();
		});
		observer.observe(document.documentElement, {
			attributes: true,
			attributeFilter: ['data-theme', 'lang']
		});

		const mql = window.matchMedia('(prefers-color-scheme: dark)');
		mql.addEventListener('change', () => {
			isDarkMode = checkDarkMode();
		});

		challengeId = page.url.searchParams.get('challenge_id') || '';
		if (!challengeId) {
			error = $LL.error_invalid_request();
			loading = false;
			return;
		}

		await Promise.all([loadChallengeData(), loadAuthenticationMethods()]);
		loading = false;
	});

	// ---------------------------------------------------------------------------
	// Data
	// ---------------------------------------------------------------------------
	async function loadChallengeData() {
		try {
			const { data, error: apiError } = await loginChallengeAPI.getData(challengeId);
			if (apiError) {
				throw loginUiDisplayError($LL.error_server_error());
			}
			challengeData = data as unknown as ChallengeData;
			if (challengeData?.user?.email) {
				email = challengeData.user.email;
			}
		} catch (err) {
			error = messageForCaughtError(err, $LL.error_unknown());
		}
	}

	async function loadAuthenticationMethods() {
		try {
			const { data } = await fetchAuthenticationMethods();
			if (data) {
				const reauthMethods = resolveReauthMethods(data.methods);
				passkeyEnabled = reauthMethods.passkey;
				emailCodeEnabled = reauthMethods.emailCode;
				totpEnabled = reauthMethods.totp;
				const humanVerificationRequired = reauthMethods.humanVerification;
				humanVerificationProvider =
					data.methods.humanVerification.provider === 'hcaptcha' ||
					data.methods.humanVerification.provider === 'recaptcha' ||
					data.methods.humanVerification.provider === 'custom'
						? data.methods.humanVerification.provider
						: 'turnstile';
				humanVerificationMode = data.methods.humanVerification.widget.mode ?? 'managed';
				turnstileRequired =
					humanVerificationRequired &&
					humanVerificationProvider !== 'custom' &&
					Boolean(data.methods.humanVerification.siteKey);
				turnstileSiteKey = turnstileRequired ? data.methods.humanVerification.siteKey : null;
				humanVerificationUnavailable = isHumanVerificationUnavailableFor(
					data.methods.humanVerification,
					'reauth'
				);
			}
		} catch {
			passkeyEnabled = true;
			emailCodeEnabled = true;
		}
	}

	// ---------------------------------------------------------------------------
	// Handlers
	// ---------------------------------------------------------------------------
	function getTurnstileToken(target: string): string | undefined {
		if (!turnstileRequired) return undefined;
		if (!turnstileToken) {
			activeTurnstileTarget = target;
			pendingTurnstileTarget = target;
			return undefined;
		}
		return turnstileToken;
	}

	function showTurnstileFor(target: string): boolean {
		return turnstileRequired && Boolean(turnstileSiteKey) && activeTurnstileTarget === target;
	}

	function resumeTurnstileTarget(target: string) {
		if (target === 'passkey') {
			void handlePasskeyReauth();
			return;
		}
		if (target === 'email-code') {
			void handleEmailCodeReauth();
		}
	}

	$effect(() => {
		if (!turnstileToken || !pendingTurnstileTarget) return;
		const target = pendingTurnstileTarget;
		pendingTurnstileTarget = null;
		queueMicrotask(() => resumeTurnstileTarget(target));
	});

	async function handlePasskeyReauth() {
		if (passkeyLoading) return;
		error = '';
		passkeyLoading = true;

		try {
			const cfTurnstileResponse = getTurnstileToken('passkey');
			if (turnstileRequired && !cfTurnstileResponse) return;
			const { data: optionsData, error: optionsError } = await passkeyAPI.getLoginOptions({
				human_verification_response: cfTurnstileResponse,
				authorizationChallengeId: challengeId || undefined
			});
			if (optionsError) {
				throw loginUiDisplayError($LL.error_server_error());
			}

			/* eslint-disable-next-line @typescript-eslint/no-explicit-any */
			const credential = await startAuthentication({ optionsJSON: optionsData!.options as any });

			const { data: verifyData, error: verifyError } = await passkeyAPI.verifyLogin({
				challengeId: optionsData!.challengeId,
				credential,
				authorizationChallengeId: challengeId || undefined
			});

			if (verifyError) {
				if (shouldSignalUnknownCredentialAfterLoginFailure(verifyError)) {
					await signalUnknownCredential(credential.id);
				}
				throw loginUiDisplayError($LL.error_server_error());
			}
			rememberPasskeyUserOfAssertion(credential);

			/* eslint-disable-next-line @typescript-eslint/no-explicit-any */
			const redirectUrl = (verifyData as any)?.redirect_url;
			if (redirectUrl && isValidRedirectUrl(redirectUrl)) {
				window.location.href = redirectUrl;
			} else {
				window.location.href = '/';
			}
		} catch (err) {
			error = messageForCaughtError(err, $LL.error_unknown());
		} finally {
			passkeyLoading = false;
		}
	}

	async function handleEmailCodeReauth() {
		if (emailCodeLoading) return;
		error = '';
		const typed = readReauthEmail(email);
		if (!typed.ok) {
			error =
				typed.reason === 'required'
					? $LL.login_errorEmailRequired()
					: $LL.login_errorEmailInvalid();
			return;
		}
		const address = typed.email;

		emailCodeLoading = true;

		try {
			const cfTurnstileResponse = getTurnstileToken('email-code');
			if (turnstileRequired && !cfTurnstileResponse) return;
			const { error: apiError } = await emailCodeAPI.send({
				email: address,
				human_verification_response: cfTurnstileResponse,
				authorizationChallengeId: challengeId || undefined
			});
			if (apiError) {
				throw loginUiDisplayError($LL.error_server_error());
			}
			window.location.href = `/verify-email-code?email=${encodeURIComponent(address)}&challenge_id=${encodeURIComponent(challengeId)}`;
		} catch (err) {
			error = messageForCaughtError(err, $LL.error_unknown());
		} finally {
			emailCodeLoading = false;
		}
	}

	function handleEmailKeyPress(event: KeyboardEvent) {
		if (event.key !== 'Enter') return;
		event.preventDefault();
		void handleEmailCodeReauth();
	}

	async function handleTotpStart() {
		if (authActionLoading) return;
		error = '';
		totpLoading = true;
		try {
			const { data, error: apiError } = await startTotpReauth(totpAPI, challengeId);
			if (apiError || !data) {
				throw loginUiDisplayError(
					messageForRateLimitError(apiError, rateLimitedMessage) ?? $LL.login_totpStartFailed()
				);
			}
			totpChallengeId = data.challenge_id;
			totpCode = '';
			totpCodeRequested = true;
		} catch (err) {
			error = messageForCaughtError(err, $LL.login_totpStartFailed());
		} finally {
			totpLoading = false;
		}
	}

	async function handleTotpVerify() {
		if (authActionLoading) return;
		error = '';
		const code = totpCode.trim().replace(/\s+/g, '');
		if (!totpChallengeId || !/^\d{6}$|^\d{8}$/.test(code)) {
			error = $LL.login_totpCodeInvalid();
			return;
		}

		totpLoading = true;
		try {
			const { data, error: apiError } = await verifyTotpReauth(totpAPI, {
				totpChallengeId,
				code,
				authorizationChallengeId: challengeId
			});
			if (apiError || !data?.success) {
				throw loginUiDisplayError($LL.login_totpCodeInvalid());
			}
			if (data.redirect_url && isValidRedirectUrl(data.redirect_url)) {
				window.location.href = data.redirect_url;
			} else {
				window.location.href = '/';
			}
		} catch (err) {
			error = messageForCaughtError(err, $LL.login_totpCodeInvalid());
		} finally {
			totpLoading = false;
		}
	}

	// "Use another account": sign the session out, then resume the same authorization request, which
	// now meets a signed-out browser and shows the ordinary sign-in screen (with sign-up if offered).
	// The URL comes only from the server's challenge answer and is checked again here.
	async function handleUseAnotherAccount() {
		const restartUrl = challengeData?.restart_authorization_url;
		if (switchingAccount || authActionLoading || !restartUrl || !isValidRedirectUrl(restartUrl)) {
			return;
		}
		error = '';
		switchingAccount = true;
		try {
			await auth.logout();
			window.location.href = restartUrl;
		} catch (err) {
			error = messageForCaughtError(err, $LL.error_unknown());
			switchingAccount = false;
		}
	}

	function handleTotpKeyPress(event: KeyboardEvent) {
		if (event.key !== 'Enter') return;
		event.preventDefault();
		void (totpCodeRequested ? handleTotpVerify() : handleTotpStart());
	}
</script>

<svelte:head>
	<title>{$LL.reauth_title()} - {brandingStore.brandName || $LL.app_title()}</title>
</svelte:head>

<AuthPageShell>
	<ReauthView
		{loading}
		{error}
		{humanVerificationUnavailable}
		{challengeData}
		{showPasskey}
		{emailCodeEnabled}
		{totpEnabled}
		{passkeyLoading}
		{emailCodeLoading}
		{totpLoading}
		{authActionLoading}
		{totpCodeRequested}
		bind:totpCode
		bind:email
		{showTurnstileFor}
		{turnstileSiteKey}
		{humanVerificationProvider}
		{humanVerificationMode}
		{turnstileAction}
		{turnstileTheme}
		{turnstileLanguage}
		bind:turnstileToken
		onPasskey={handlePasskeyReauth}
		onEmailCode={handleEmailCodeReauth}
		onEmailKeyPress={handleEmailKeyPress}
		onTotpStart={handleTotpStart}
		onTotpVerify={handleTotpVerify}
		onTotpKeyPress={handleTotpKeyPress}
		onDismissError={() => (error = '')}
		{switchingAccount}
		onUseAnotherAccount={challengeData?.restart_authorization_url &&
		isValidRedirectUrl(challengeData.restart_authorization_url)
			? handleUseAnotherAccount
			: undefined}
	/>
</AuthPageShell>

<script lang="ts">
	import AuthPageShell from '#lib/components/AuthPageShell.svelte';
	import SignupView, {
		type RegistrationFieldView,
		type TotpSetupView
	} from '#lib/views/SignupView.svelte';
	import type { ExternalProviderButton, RuntimeStepView } from '#lib/views/auth-entry-types.js';
	import { LL, getLocale } from '$i18n/i18n-svelte';
	import { normalizeLoginUILocale } from '#lib/i18n/locales.js';
	import {
		passkeyAPI,
		emailCodeAPI,
		totpAPI,
		externalIdpAPI,
		invitationAPI,
		loginChallengeAPI,
		type APIError
	} from '#lib/api/client.js';
	import { messageForApiError } from '#lib/errors/sdk-error-mapper.js';
	import { loginUiDisplayError, messageForCaughtError } from '#lib/errors/display-error.js';
	import { fetchRegistrationFields, type RegistrationField } from '#lib/api/registration-fields.js';
	import { useLoginUIStores } from '#lib/stores/login-ui-context.js';
	import { isValidImageUrl, isValidRedirectUrl, sanitizeColor } from '#lib/utils/url-validation.js';
	import {
		fetchAuthenticationMethods,
		isHumanVerificationUnavailableFor,
		fetchAuthenticationMethodsForClient,
		type AuthenticationMethodsResponse,
		type ExternalProvider
	} from '#lib/api/authentication-methods.js';
	import { applyAuthenticationMethodsToLoginUI } from '#lib/stores/login-ui-configuration.js';
	import { installPageResumeHandler } from '#lib/browser/page-resume.js';
	import { buildAuthSwitchHref } from '#lib/authrim/auth-switch-url.js';
	import {
		backScreensOf,
		flowRuntimeAPI,
		type FlowRuntimeEmailVerificationChallenge,
		type FlowRuntimeConsentPolicyContent,
		type FlowRuntimeDestinationFieldConsentContent,
		type FlowRuntimeStartResponse,
		type FlowRuntimeSubmitResponse,
		type FlowRuntimeStep
	} from '#lib/api/flow-runtime.js';
	import {
		MAX_RUNTIME_AUTO_ADVANCE_STEPS,
		loginUiFlowAvailable,
		runtimeAutoSubmitHandle,
		shouldRenderRuntimeStep,
		runtimeStepWaitsForSignIn
	} from '#lib/authrim/flow-runtime-steps.js';
	import {
		clearExternalFlowRuntimeHandoff,
		consumeFlowRuntimeState,
		peekFlowRuntimeState,
		recordExternalFlowRuntimeHandoff,
		persistFlowRuntimeState
	} from '#lib/authrim/flow-runtime-state.js';
	import { consentInputKey, destinationInputKey } from '#lib/authrim/runtime-consent-key.js';
	import {
		isRuntimeAuthStep,
		runtimeAllowsAuthenticationHandle as runtimeStepAllowsAuthenticationHandle,
		runtimeAllowsExternalProvider as runtimeStepAllowsExternalProvider,
		type RuntimeAuthMethod
	} from '#lib/authrim/runtime-auth-handles.js';
	import { getExternalProviderIconClass } from '#lib/login-provider-icons.js';
	import { startRegistration } from '@simplewebauthn/browser';
	import { auth } from '#lib/stores/auth.js';
	import {
		signalUnknownCredential,
		shouldSignalUnknownCredentialAfterRegistrationFailure
	} from '#lib/webauthn/signal.js';
	import { rememberPasskeyUserOfRegistration } from '#lib/webauthn/deleted-tenant.js';
	import TenantDeletedGate from '#lib/components/TenantDeletedGate.svelte';
	import {
		LOGIN_UI_LEGACY_SESSION_STORAGE_KEYS,
		LOGIN_UI_SESSION_STORAGE_KEYS,
		removeLoginUiSessionItems,
		setLoginUiSessionItem
	} from '#lib/authrim/storage-keys.js';
	import { resolveTurnstileLanguage as resolveConfiguredTurnstileLanguage } from '#lib/turnstile-options.js';
	import { onMount, untrack } from 'svelte';
	import { page } from '$app/state';
	import type { PageData } from './$types';
	import {
		hasScreenAnswer,
		isAnswerScreenStep,
		profileFieldKeys,
		offProfileFieldKeys,
		requiredScreenInputParts,
		screenAnswerFields
	} from '#lib/authrim/runtime-screen-answers.js';

	type SignupPageData = PageData & {
		authenticationMethods?: AuthenticationMethodsResponse;
		emailVerificationProtocolEnabled?: boolean;
	};

	let { data: pageData }: { data: SignupPageData } = $props();
	const initialAuthenticationMethods = untrack(() => pageData.authenticationMethods);

	const loginUIStores = useLoginUIStores();
	const { brandingStore, loginUIPageStore } = loginUIStores;
	const loginHref = $derived(buildAuthSwitchHref('/login', page.url.searchParams));
	const localizedRegistrationTitle = $derived(
		loginUIPageStore.getLocalizedText(getLocale(), 'registrationTitle') ?? $LL.register_title()
	);

	type PasskeyProgressPhase = 'idle' | 'preparing' | 'waiting' | 'finishing';

	// ---------------------------------------------------------------------------
	// State
	// ---------------------------------------------------------------------------
	let email = $state('');
	let name = $state('');
	let inviteToken = $state('');
	let inviteTenantName = $state('');
	/** The tenant requires the invited email proved before a passkey or authenticator-app signup. */
	let invitationEmailRequired = $state(false);
	let invitationEmailProof = $state<string | null>(null);
	/** The invitation's code step, and the signup it holds back. */
	let invitationEmailStep = $state<{
		verificationId: string;
		maskedEmail: string;
		resume: 'passkey' | 'totp';
		error?: string;
	} | null>(null);
	let invitationCode = $state('');
	let invitationCodeLoading = $state(false);
	let runtimeInteractionId = $state('');
	let authorizationChallengeId = $state('');
	let clientInfo = $state<{ client_id: string } | null>(null);

	let registrationFields = $state<RegistrationField[]>([]);
	let customFieldValues = $state<Record<string, string>>({});
	let customFieldErrors = $state<Record<string, string>>({});
	let error = $state('');
	let methodsError = $state('');
	// Each failure to reach the tenant; TenantDeletedGate then asks whether it was deleted.
	let tenantLoadFailures = $state(0);
	let passkeyLoading = $state(false);
	let passkeyProgress = $state<PasskeyProgressPhase>('idle');
	let emailCodeLoading = $state(false);
	let totpLoading = $state(false);
	let totpCode = $state('');
	let totpQrDataUrl = $state('');
	/**
	 * Set once the authenticator app is activated: the account and the session exist then, and the
	 * backup codes are shown only once. If the sign-up Flow cannot be finished just then (the terms
	 * changed and are asked again, a moment's failure), activating again would fail, so what is
	 * left to do is submit the Flow's selection again, with this kept.
	 */
	let totpActivated = $state<{ backupCodes: string[]; redirectUrl: string } | null>(null);
	let totpSignup = $state<{
		challengeId: string;
		secret: string;
		otpauthUri: string;
		backupCodes: string[];
		redirectUrl: string;
	} | null>(null);
	let emailError = $state('');
	let nameError = $state('');
	let externalIdpLoading = $state<string | null>(null);
	let runtimeFlow = $state<FlowRuntimeStartResponse | null>(null);
	/** The screens a link part on the current screen can go back to. */
	let runtimeBackScreens = $state<string[]>([]);
	let runtimeFlowStep = $state<FlowRuntimeStep | null>(null);
	// Answers that are not registration attributes, for the step they were entered on: a screen
	// step's own parts (a profile completion, a survey) and any part kept off the profile. Another
	// step starts empty, and none of them is ever sent as a registration attribute.
	let runtimeScreenAnswers = $state<{ stepId: string | null; values: Record<string, string> }>({
		stepId: null,
		values: {}
	});
	const currentRuntimeScreenAnswers = $derived(
		runtimeScreenAnswers.stepId !== null && runtimeScreenAnswers.stepId === runtimeFlowStep?.id
			? runtimeScreenAnswers.values
			: {}
	);
	let emailVerificationChallenge = $state<FlowRuntimeEmailVerificationChallenge | null>(null);
	let emailVerificationChallengeRequestKey = '';
	let runtimeFlowLoading = $state(true);
	let runtimeFlowError = $state('');
	let runtimeFlowBlocked = $state(false);
	let runtimeConsentDecisions = $state<Record<string, boolean>>({});
	let runtimeConsentSelectedValues = $state<Record<string, string>>({});
	let runtimeConsentDecisionKey = $state('');
	let runtimeDestinationFieldDecisions = $state<Record<string, boolean>>({});
	let runtimeDestinationFieldDecisionKey = $state('');
	let pendingPostAuthRedirect = $state<string | null>(null);
	const authActionLoading = $derived(
		passkeyLoading ||
			emailCodeLoading ||
			totpLoading ||
			invitationCodeLoading ||
			externalIdpLoading !== null ||
			runtimeFlowLoading
	);
	const passkeyProgressMessage = $derived(getPasskeyProgressMessage(passkeyProgress));
	const emailCodeProgressMessage = $derived(
		emailCodeLoading ? `${$LL.register_sendCode()} — ${$LL.common_loading()}` : ''
	);

	// Authentication methods (from API)
	let methodsLoading = $state(!initialAuthenticationMethods);
	let hasAuthenticationMethodsResponse = $state(Boolean(initialAuthenticationMethods));
	let authenticationMethodsRequestSequence = 0;
	let passkeyEnabled = $state(false);
	let emailCodeEnabled = $state(false);
	let emailCodeDigits = $state(6);
	let totpEnabled = $state(false);
	let totpDigits = $state(6);
	let externalEnabled = $state(false);
	let externalProviders = $state<ExternalProvider[]>([]);
	let turnstileSiteKey = $state<string | null>(null);
	let humanVerificationProvider = $state<'turnstile' | 'hcaptcha' | 'recaptcha' | 'custom'>(
		'turnstile'
	);
	let humanVerificationMode = $state<'managed' | 'checkbox' | 'invisible' | 'score'>('managed');
	let turnstileRequired = $state(false);
	let humanVerificationUnavailable = $state(false);
	let turnstileToken = $state('');
	let turnstileResetKey = $state(0);
	let activeTurnstileTarget = $state<string | null>(null);
	let pendingTurnstileTarget = $state<string | null>(null);
	const turnstileAction = 'authrim-signup';

	function normalizeSixOrEightDigits(value: unknown): number {
		return value === 8 ? 8 : 6;
	}

	$effect(() => {
		const policy = getRuntimeConsentPolicy(runtimeFlowStep);
		const key = runtimeFlowStep?.id && policy ? consentInputKey(runtimeFlowStep.id, policy) : '';
		if (key === runtimeConsentDecisionKey) return;
		runtimeConsentDecisionKey = key;
		runtimeConsentDecisions = policy
			? Object.fromEntries(
					policy.items.map((item) => [
						item.statement_id,
						item.checkbox_mode === 'none' || item.checkbox_default_checked
					])
				)
			: {};
		runtimeConsentSelectedValues = {};
	});

	$effect(() => {
		const consent = getRuntimeDestinationFieldConsent(runtimeFlowStep);
		const key =
			runtimeFlowStep?.id && consent ? destinationInputKey(runtimeFlowStep.id, consent) : '';
		if (key === runtimeDestinationFieldDecisionKey) return;
		runtimeDestinationFieldDecisionKey = key;
		runtimeDestinationFieldDecisions = consent
			? Object.fromEntries(consent.fields.map((field) => [field.key, true]))
			: {};
	});

	$effect(() => {
		const signup = totpSignup;
		const uri = signup?.otpauthUri;
		if (!uri || signup.backupCodes.length > 0) {
			totpQrDataUrl = '';
			return;
		}
		import('qrcode')
			.then(({ toDataURL }) => toDataURL(uri, { margin: 1, width: 192 }))
			.then((value) => {
				if (totpSignup?.otpauthUri === uri) {
					totpQrDataUrl = value;
				}
			})
			.catch(() => {
				if (totpSignup?.otpauthUri === uri) {
					totpQrDataUrl = '';
				}
			});
	});

	// Dark mode detection for external provider button colors
	let isDarkMode = $state(false);
	let turnstileLanguage = $state('en');
	const turnstileTheme = $derived(isDarkMode ? 'dark' : 'light');

	// Derived: WebAuthn support check
	const isPasskeySupported = $derived(
		typeof window !== 'undefined' &&
			window.PublicKeyCredential !== undefined &&
			typeof window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable === 'function'
	);

	// A passkey signup has no mailbox proof of its own, and the server refuses one that carries an
	// address nothing proved. Two signups are left: an invitation's, once its email is proved, and
	// an ordinary one that makes an account WITHOUT an address (see `passkeySignupEmail`). An
	// invitation that asks no proof would attach its address unproved, so it offers no passkey.
	const passkeyAfterInvitationProof = $derived(Boolean(inviteToken && invitationEmailRequired));
	const showPasskey = $derived(
		passkeyEnabled && isPasskeySupported && (passkeyAfterInvitationProof || !inviteToken)
	);
	const showRuntimePasskey = $derived(showPasskey && runtimeAllowsAuthenticationHandle('passkey'));
	const showRuntimeEmailCode = $derived(
		emailCodeEnabled && runtimeAllowsAuthenticationHandle('mail_otp', ['email_code'])
	);
	const showRuntimeTotp = $derived(
		totpEnabled && runtimeAllowsAuthenticationHandle('totp', ['otp'])
	);
	const visibleExternalProviders = $derived(
		externalProviders.filter((provider) => runtimeAllowsExternalProvider(provider))
	);
	const showRuntimeExternal = $derived(externalEnabled && visibleExternalProviders.length > 0);
	const hasVisibleSignupMethod = $derived(
		showRuntimePasskey || showRuntimeEmailCode || showRuntimeTotp || showRuntimeExternal
	);
	const runtimeScreen = $derived(getRuntimeScreen(runtimeFlowStep));
	const runtimeScreenWide = $derived(isRuntimeScreenWide(runtimeScreen));
	const useRuntimeScreenLayout = $derived(
		Boolean(runtimeScreen) &&
			runtimeFlowStep !== null &&
			runtimeFlowStep.render &&
			shouldRenderRuntimeStep(runtimeFlowStep)
	);
	const useRuntimeAuthFormLayout = $derived(
		useRuntimeScreenLayout && isRuntimeAuthStep(runtimeFlowStep)
	);
	const runtimeInitialLoading = $derived(
		runtimeFlowLoading && !runtimeFlow && !runtimeFlowStep && !runtimeFlowError
	);
	let initialRuntimeBootstrapPending = $state(true);
	const initialAuthUiLoading = $derived(methodsLoading || initialRuntimeBootstrapPending);
	let entryMotionEnabled = $state(true);
	let runtimeStartSequence = 0;

	$effect(() => {
		if (initialAuthUiLoading) return;

		const timeout = window.setTimeout(() => {
			entryMotionEnabled = false;
		}, 1600);
		return () => window.clearTimeout(timeout);
	});
	const runtimeAuthFormMissing = $derived(
		Boolean(
			runtimeFlowStep &&
			runtimeFlowStep.render &&
			isRuntimeAuthStep(runtimeFlowStep) &&
			!runtimeScreen &&
			!runtimeFlowError
		)
	);
	const runtimeFormHasHumanVerificationField = $derived(
		hasRuntimeScreenHumanVerificationField(runtimeScreen)
	);
	const showRuntimeFallbackHumanVerification = $derived(
		useRuntimeAuthFormLayout &&
			turnstileRequired &&
			Boolean(turnstileSiteKey) &&
			Boolean(activeTurnstileTarget) &&
			!runtimeFormHasHumanVerificationField
	);
	const blockLegacyFormLayout = $derived(
		useRuntimeScreenLayout || runtimeFlowBlocked || runtimeAuthFormMissing
	);
	const blockLegacyAuthLayout = $derived(
		useRuntimeAuthFormLayout || runtimeFlowBlocked || runtimeAuthFormMissing
	);
	// A screen to answer shows what was entered on it only (what its submit sends); any other
	// screen, the registration's own values.
	const runtimeAnswerStep = $derived(
		isAnswerScreenStep(runtimeFlowStep, getRuntimeScreen(runtimeFlowStep))
	);
	const runtimeScreenFieldValues = $derived<Record<string, string>>(
		runtimeAnswerStep
			? currentRuntimeScreenAnswers
			: {
					...customFieldValues,
					...currentRuntimeScreenAnswers,
					email,
					name,
					mail_otp_code_length: String(emailCodeDigits),
					totp_code_length: String(totpDigits)
				}
	);
	const runtimeMethodAvailability = $derived<Partial<Record<RuntimeAuthMethod, boolean>>>({
		passkey: showRuntimePasskey,
		mail_otp: showRuntimeEmailCode,
		mail_otp_totp: showRuntimeEmailCode || showRuntimeTotp,
		totp: showRuntimeTotp,
		external_idp: showRuntimeExternal,
		directory_password: false
	});
	const runtimeMethodLoading = $derived<Partial<Record<RuntimeAuthMethod, boolean>>>({
		passkey: passkeyLoading,
		mail_otp: emailCodeLoading,
		mail_otp_totp: emailCodeLoading || totpLoading,
		totp: totpLoading,
		external_idp: externalIdpLoading !== null,
		directory_password: false
	});
	const runtimeExternalProviders = $derived<ExternalProviderButton[]>(
		visibleExternalProviders.map((provider) => {
			const safeColor =
				isDarkMode && provider.buttonColorDark
					? sanitizeColor(provider.buttonColorDark)
					: sanitizeColor(provider.buttonColor);
			return {
				id: provider.id,
				label: provider.name,
				text: getProviderButtonText(provider),
				iconUrl: provider.iconUrl && isValidImageUrl(provider.iconUrl) ? provider.iconUrl : null,
				iconClass: getProviderIcon(provider),
				style: safeColor ? `border-color: ${safeColor}; color: ${safeColor};` : ''
			};
		})
	);
	const runtimeStepView = $derived<RuntimeStepView | null>(
		runtimeFlowStep && runtimeFlowStep.render && shouldRenderRuntimeStep(runtimeFlowStep)
			? {
					component: runtimeFlowStep.component,
					isAuthStep: isRuntimeAuthStep(runtimeFlowStep),
					screen: runtimeScreen,
					title: getRuntimeStepTitle(runtimeFlowStep),
					description: getRuntimeStepDescription(runtimeFlowStep),
					consentPolicy: getRuntimeConsentPolicy(runtimeFlowStep),
					destinationFieldConsent: getRuntimeDestinationFieldConsent(runtimeFlowStep)
				}
			: null
	);
	const registrationFieldViews = $derived<RegistrationFieldView[]>(
		registrationFields.map((field) => ({
			key: field.field_key,
			kind: isNameRegistrationField(field)
				? 'name'
				: isEmailRegistrationField(field)
					? 'email'
					: field.field_type === 'boolean' ||
						  field.field_type === 'enum' ||
						  field.field_type === 'date' ||
						  field.field_type === 'number'
						? field.field_type
						: 'text',
			label: getFieldLabel(field),
			placeholder: field.placeholder,
			required: field.required,
			options: field.field_type === 'enum' ? getEnumOptions(field) : []
		}))
	);
	const totpSetupView = $derived<TotpSetupView | null>(
		totpSignup
			? {
					secret: totpSignup.secret,
					qrDataUrl: totpQrDataUrl,
					backupCodes: totpSignup.backupCodes
				}
			: null
	);
	const NAME_REGISTRATION_FIELD_KEYS = new Set(['name', 'field.canonical.name']);
	const EMAIL_REGISTRATION_FIELD_KEYS = new Set(['email', 'field.canonical.email']);
	// The Identity Schema's built-in attribute for the name: a screen's part stores to it, and
	// its answer is the name the account is made with.
	const DISPLAY_NAME_REGISTRATION_FIELD_KEYS = new Set([
		'display_name',
		'field.canonical.display_name'
	]);
	const GIVEN_NAME_REGISTRATION_FIELD_KEYS = new Set([
		'given_name',
		'first_name',
		'field.canonical.given_name',
		'field.canonical.first_name'
	]);
	const FAMILY_NAME_REGISTRATION_FIELD_KEYS = new Set([
		'family_name',
		'last_name',
		'field.canonical.family_name',
		'field.canonical.last_name'
	]);
	const FIXED_REGISTRATION_FIELD_KEYS = new Set([
		...NAME_REGISTRATION_FIELD_KEYS,
		...EMAIL_REGISTRATION_FIELD_KEYS,
		'email_verified',
		'field.canonical.email_verified'
	]);

	function resolveTurnstileLanguage(): string {
		return resolveConfiguredTurnstileLanguage(document.documentElement.lang, getLocale());
	}

	function hasMissingRequiredRegistrationFields(apiError: APIError | null | undefined): boolean {
		const missingRequiredFields = apiError?.extensions?.missing_required_fields;
		return Array.isArray(missingRequiredFields) && missingRequiredFields.length > 0;
	}

	function getMissingRequiredRegistrationFieldsMessage(): string {
		return $LL.register_requiredFieldsMissing();
	}

	function getApiErrorMessage(apiError: APIError | null | undefined): string {
		if (hasMissingRequiredRegistrationFields(apiError)) {
			return getMissingRequiredRegistrationFieldsMessage();
		}

		return messageForApiError(apiError, {
			unknown: () => $LL.error_unknown(),
			invalidRequest: () => $LL.error_invalid_request(),
			accessDenied: () => $LL.error_access_denied(),
			unauthorizedClient: () => $LL.error_unauthorized_client(),
			unsupportedResponseType: () => $LL.error_unsupported_response_type(),
			invalidScope: () => $LL.error_invalid_scope(),
			serverError: () => $LL.error_server_error(),
			temporarilyUnavailable: () => $LL.error_temporarily_unavailable(),
			requestExpired: () => $LL.error_authorizationRequestExpired(),
			rateLimited: (minutes) =>
				minutes === null ? $LL.error_rateLimited() : $LL.error_rateLimitedRetryAfter({ minutes }),
			loginRequired: () => $LL.error_login_required(),
			emailCodeInvalid: () => $LL.emailCode_errorInvalid()
		});
	}

	// ---------------------------------------------------------------------------
	// Lifecycle
	// ---------------------------------------------------------------------------
	onMount(async () => {
		// Detect dark mode from data-theme attribute or prefers-color-scheme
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

		// Read invite context from URL params
		const params = new URLSearchParams(window.location.search);
		const token = params.get('invite_token');
		const prefilledEmail = params.get('email');
		const tenant = params.get('tenant');
		runtimeInteractionId = params.get('runtime_interaction_id') || '';
		authorizationChallengeId = params.get('challenge_id') || '';

		if (token) {
			inviteToken = token;
			void loadInvitation(token);
		}
		if (prefilledEmail) {
			email = prefilledEmail;
		}
		if (tenant) {
			inviteTenantName = tenant;
		}

		const tasks: Promise<void>[] = [loadAuthenticationMethods(), loadRegistrationFields()];
		let runtimeTargetReady: Promise<void> = Promise.resolve();
		if (authorizationChallengeId) {
			const challengeTask = loadChallengeData(authorizationChallengeId);
			tasks.push(challengeTask);
			if (!runtimeInteractionId) {
				runtimeTargetReady = challengeTask;
			}
		}
		tasks.push(
			runtimeTargetReady
				.then(() => startRuntimeFlowIfAvailable())
				.finally(() => {
					initialRuntimeBootstrapPending = false;
				})
		);
		await Promise.all(tasks);
		await refreshEmailVerificationProtocolChallenge();
	});

	onMount(() => {
		const handleLocaleChange = (event: Event) => {
			const locale = (event as CustomEvent<{ locale?: string }>).detail?.locale;
			if (locale) void refreshRuntimeLocale(locale);
		};
		window.addEventListener('authrim:locale-change', handleLocaleChange);
		return () => window.removeEventListener('authrim:locale-change', handleLocaleChange);
	});

	onMount(() =>
		installPageResumeHandler(async () => {
			const retryRuntime = runtimeInitialLoading;
			await Promise.all([
				loadAuthenticationMethods({ forceRefresh: true }),
				...(retryRuntime ? [startRuntimeFlowIfAvailable()] : [])
			]);
		})
	);

	function applySignupAuthenticationMethods(data: AuthenticationMethodsResponse) {
		passkeyEnabled = data.methods.passkey.signupEnabled ?? data.methods.passkey.enabled;
		emailCodeEnabled = data.methods.emailCode.signupEnabled ?? data.methods.emailCode.enabled;
		emailCodeDigits = normalizeSixOrEightDigits(data.methods.emailCode.digits);
		totpEnabled = data.methods.totp.signupEnabled ?? data.methods.totp.enabled;
		totpDigits = normalizeSixOrEightDigits(data.methods.totp.digits);
		const humanVerificationRequired =
			data.methods.humanVerification.enabled && data.methods.humanVerification.signupEnabled;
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
			'signup'
		);
		externalProviders = data.methods.external.providers.filter(
			(provider) => provider.signupEnabled ?? provider.enabled !== false
		);
		externalEnabled = data.methods.external.enabled && externalProviders.length > 0;
	}

	if (initialAuthenticationMethods) {
		applySignupAuthenticationMethods(initialAuthenticationMethods);
	}

	async function loadAuthenticationMethods(
		options: { forceRefresh?: boolean; clientId?: string | null } = {}
	) {
		if (pageData.authenticationMethods && !options.forceRefresh && !options.clientId) {
			methodsLoading = false;
			return;
		}

		const requestSequence = ++authenticationMethodsRequestSequence;
		const showLoading = !hasAuthenticationMethodsResponse;
		if (showLoading) methodsLoading = true;
		methodsError = '';
		try {
			const requestedClientId = options.clientId ?? clientInfo?.client_id ?? null;
			const result = requestedClientId
				? await fetchAuthenticationMethodsForClient(requestedClientId, {
						forceRefresh: options.forceRefresh
					})
				: await fetchAuthenticationMethods({ forceRefresh: options.forceRefresh });
			if (requestSequence !== authenticationMethodsRequestSequence) return;
			const { data } = result;
			if (data) {
				applySignupAuthenticationMethods(data);
				hasAuthenticationMethodsResponse = true;
				applyAuthenticationMethodsToLoginUI(data, loginUIStores);
			} else {
				if (!hasVisibleSignupMethod) methodsError = $LL.register_noMethodsAvailable();
				tenantLoadFailures += 1;
			}
		} catch {
			if (requestSequence === authenticationMethodsRequestSequence && !hasVisibleSignupMethod) {
				methodsError = $LL.register_noMethodsAvailable();
			}
			tenantLoadFailures += 1;
		} finally {
			if (requestSequence === authenticationMethodsRequestSequence && showLoading) {
				methodsLoading = false;
			}
		}
	}

	async function loadRegistrationFields() {
		registrationFields = await fetchRegistrationFields();
		customFieldValues = {};
		customFieldErrors = {};
		for (const f of registrationFields) {
			if (!isFixedRegistrationField(f)) {
				customFieldValues[f.field_key] = f.field_type === 'boolean' ? 'false' : '';
			}
		}
	}

	async function loadChallengeData(challengeId: string) {
		try {
			const { data } = await loginChallengeAPI.getData(challengeId);
			if (data?.client?.client_id) {
				clientInfo = { client_id: data.client.client_id };
				await loadAuthenticationMethods({ clientId: data.client.client_id });
			}
			if (data?.login_hint && !email) {
				email = data.login_hint;
			}
		} catch {
			// Runtime start validates the challenge itself; it never borrows an RP definition.
		}
	}

	function getRuntimeTarget() {
		return {
			target_type: 'tenant' as const,
			target_id: null
		};
	}

	function getRuntimeCurrentStep(flow: FlowRuntimeStartResponse | null): FlowRuntimeStep | null {
		if (!flow?.interaction.current_step_id) return null;

		return (
			flow.contract.ui.steps.find((step) => step.id === flow.interaction.current_step_id) ?? null
		);
	}

	async function refreshEmailVerificationProtocolChallenge(force = false): Promise<void> {
		const flow = runtimeFlow;
		const step = runtimeFlowStep ?? getRuntimeCurrentStep(flow);
		const requestKey = flow && step ? `${flow.interaction.id}:${step.id}:${flow.signature}` : '';
		if (!force && requestKey && emailVerificationChallengeRequestKey === requestKey) return;
		emailVerificationChallengeRequestKey = requestKey;
		emailVerificationChallenge = null;

		if (
			!requestKey ||
			!flow ||
			!step ||
			!emailCodeEnabled ||
			pageData.emailVerificationProtocolEnabled !== true
		) {
			return;
		}

		const { data } = await flowRuntimeAPI.createEmailVerificationChallenge(flow.interaction.id, {
			step_id: step.id,
			contract_hash: flow.contract_hash,
			signature: flow.signature
		});
		if (emailVerificationChallengeRequestKey !== requestKey) return;
		if (
			data?.available === true &&
			typeof data.challenge_id === 'string' &&
			typeof data.nonce === 'string' &&
			data.interaction_id === flow.interaction.id &&
			data.step_id === step.id
		) {
			emailVerificationChallenge = data;
		}
	}

	function handleEmailVerificationProtocolSubmit(event: SubmitEvent): void {
		event.preventDefault();
		const challenge = emailVerificationChallenge;
		const form = event.currentTarget;
		if (!(form instanceof HTMLFormElement) || !challenge?.challenge_id) {
			void handleEmailCodeSignup();
			return;
		}
		const token = String(new FormData(form).get('email_verification_token') ?? '').trim();
		void handleEmailCodeSignup(
			token
				? {
						token,
						challengeId: challenge.challenge_id,
						interactionId: challenge.interaction_id ?? ''
					}
				: undefined
		);
	}

	function failRuntimeStart(message: string) {
		runtimeFlow = null;
		runtimeBackScreens = [];
		runtimeFlowStep = null;
		runtimeFlowError = message;
		runtimeFlowBlocked = true;
	}

	async function startRuntimeFlowIfAvailable() {
		const startSequence = ++runtimeStartSequence;
		runtimeFlowLoading = true;
		runtimeFlowError = '';
		runtimeFlowBlocked = false;
		try {
			if (runtimeInteractionId) {
				const storedRuntime = peekFlowRuntimeState(runtimeInteractionId);
				if (!storedRuntime) {
					failRuntimeStart($LL.error_invalid_request());
					return;
				}
				pendingPostAuthRedirect = storedRuntime.post_auth_redirect ?? null;
				const { data, error: apiError } = await flowRuntimeAPI.start({
					resume_interaction_id: storedRuntime.interaction_id,
					contract_hash: storedRuntime.contract_hash,
					signature: storedRuntime.signature
				});
				if (startSequence !== runtimeStartSequence) return;
				if (apiError) {
					failRuntimeStart(getApiErrorMessage(apiError));
					return;
				}
				if (!data) return;
				runtimeFlow = data;
				runtimeBackScreens = backScreensOf(data);
				runtimeFlowStep = getRuntimeCurrentStep(data);
				if (
					data.interaction.state !== 'completed' &&
					data.interaction.current_step_id &&
					!runtimeFlowStep
				) {
					failRuntimeStart($LL.error_invalid_request());
					return;
				}
				if (!persistFlowRuntimeState(data, { postAuthRedirect: pendingPostAuthRedirect })) {
					failRuntimeStart($LL.error_invalid_request());
					return;
				}
				await advanceRuntimePastNonRenderedSteps();
				redirectIfCompletedRuntime();
				return;
			}

			const { data, error: apiError } = await flowRuntimeAPI.start({
				flow_kind: 'registration',
				locale: getLocale(),
				authorization_challenge_id: authorizationChallengeId || undefined,
				...getRuntimeTarget()
			});
			if (startSequence !== runtimeStartSequence) return;
			if (apiError) {
				failRuntimeStart(getApiErrorMessage(apiError));
				return;
			}
			if (!data) return;
			runtimeFlow = data;
			runtimeBackScreens = backScreensOf(data);
			runtimeFlowStep = getRuntimeCurrentStep(data);
			if (
				data.interaction.state !== 'completed' &&
				data.interaction.current_step_id &&
				!runtimeFlowStep
			) {
				failRuntimeStart($LL.error_invalid_request());
				return;
			}
			await advanceRuntimePastNonRenderedSteps();
		} catch {
			if (startSequence !== runtimeStartSequence) return;
			failRuntimeStart($LL.error_server_error());
		} finally {
			if (startSequence === runtimeStartSequence) runtimeFlowLoading = false;
		}
	}

	async function refreshRuntimeLocale(locale: string) {
		const flow = runtimeFlow;
		if (!flow || flow.interaction.state === 'completed') return;
		const normalizedLocale = normalizeLoginUILocale(locale);
		if (!normalizedLocale) return;
		const { data } = await flowRuntimeAPI.start({
			resume_interaction_id: flow.interaction.id,
			contract_hash: flow.contract_hash,
			signature: flow.signature,
			locale: normalizedLocale
		});
		if (!data) return;
		runtimeFlow = data;
		runtimeBackScreens = backScreensOf(data);
		runtimeFlowStep = getRuntimeCurrentStep(data);
		persistFlowRuntimeState(data, { postAuthRedirect: pendingPostAuthRedirect });
	}

	/**
	 * A link part that goes back to a screen passed before: the backend moves the interaction there
	 * (only back, and only across screens) and the page draws it. Refused, the interaction is drawn
	 * where it is.
	 */
	async function goBackRuntimeScreen(screenKey: string) {
		const flow = runtimeFlow;
		const step = runtimeFlowStep ?? getRuntimeCurrentStep(flow);
		if (!flow || !step || runtimeFlowLoading) return;
		runtimeFlowLoading = true;
		try {
			const { data, error: apiError } = await flowRuntimeAPI.back(flow.interaction.id, {
				step_id: step.id,
				node_id: step.source_node_id,
				contract_hash: flow.contract_hash,
				signature: flow.signature,
				target_screen: screenKey
			});
			if (data?.step) {
				runtimeFlow = { ...flow, interaction: data.interaction };
				runtimeBackScreens = backScreensOf(data);
				runtimeFlowStep = data.step;
				return;
			}
			const { data: resumed } = await flowRuntimeAPI.start({
				resume_interaction_id: flow.interaction.id,
				contract_hash: flow.contract_hash,
				signature: flow.signature
			});
			if (resumed) {
				runtimeFlow = resumed;
				runtimeBackScreens = backScreensOf(resumed);
				runtimeFlowStep = getRuntimeCurrentStep(resumed);
			} else if (apiError) {
				runtimeFlowError = getApiErrorMessage(apiError);
			}
		} finally {
			runtimeFlowLoading = false;
		}
	}

	async function submitRuntimeStep(
		selectedHandle?: string,
		input?: unknown,
		options: { awaitingSignIn?: boolean } = {}
	): Promise<boolean> {
		const flow = runtimeFlow;
		const step = runtimeFlowStep ?? getRuntimeCurrentStep(flow);
		if (!flow || !step || flow.interaction.state === 'completed') {
			return true;
		}

		const { data, error: apiError } = await flowRuntimeAPI.submit(flow.interaction.id, {
			step_id: step.id,
			node_id: step.source_node_id,
			selected_handle: selectedHandle,
			contract_hash: flow.contract_hash,
			signature: flow.signature,
			input
		});
		if (apiError) {
			if (apiError.error === 'consent_changed' || apiError.error === 'step_conflict') {
				// The terms changed after they were accepted: the interaction is back at the step that
				// asks for them. This same interaction is resumed here, with the id and signature
				// held in memory (a new one, which a signed-in browser would pass through without
				// the terms, is never started), which draws that step with the terms as they are now.
				// The same for a step submitted at the same time from elsewhere (another tab): the
				// interaction is drawn where that submit left it.
				const { data: resumed, error: resumeError } = await flowRuntimeAPI.start({
					resume_interaction_id: flow.interaction.id,
					contract_hash: flow.contract_hash,
					signature: flow.signature
				});
				if (resumed) {
					runtimeFlow = resumed;
					runtimeBackScreens = backScreensOf(resumed);
					runtimeFlowStep = getRuntimeCurrentStep(resumed);
					persistFlowRuntimeState(resumed, { postAuthRedirect: pendingPostAuthRedirect });
				} else {
					runtimeFlowError = getApiErrorMessage(resumeError ?? apiError);
				}
				return false;
			}
			runtimeFlowError = getApiErrorMessage(apiError);
			return false;
		}
		if (!data) return false;

		runtimeFlow = {
			...flow,
			interaction: data.interaction
		};
		runtimeBackScreens = backScreensOf(data);
		runtimeFlowStep = data.step ?? getRuntimeCurrentStep(runtimeFlow);
		if (data.completed) {
			runtimeFlowStep = null;
			const redirect = resolveRuntimeCompletionRedirect(data.output);
			if (redirect) {
				pendingPostAuthRedirect = redirect;
			}
		} else if (!runtimeFlowStep) {
			runtimeFlowError = $LL.error_invalid_request();
			return false;
		}
		// A method chosen before its sign-in (an emailed code, an external provider) leaves the
		// completion waiting: it is submitted once the sign-in has given a session.
		await advanceRuntimePastNonRenderedSteps({ stopAtCompletion: options.awaitingSignIn === true });
		await refreshEmailVerificationProtocolChallenge();
		return true;
	}

	function resolveRuntimeCompletionRedirect(
		output: FlowRuntimeSubmitResponse['output']
	): string | null {
		return output?.redirect_url && isValidRedirectUrl(output.redirect_url)
			? output.redirect_url
			: null;
	}

	async function advanceRuntimePastNonRenderedSteps(options: { stopAtCompletion?: boolean } = {}) {
		let guard = 0;
		while (runtimeFlow && runtimeFlowStep && guard < MAX_RUNTIME_AUTO_ADVANCE_STEPS) {
			if (options.stopAtCompletion && runtimeStepWaitsForSignIn(runtimeFlowStep)) return;
			const autoSubmitHandle = runtimeAutoSubmitHandle(runtimeFlowStep);
			if (autoSubmitHandle === null) return;
			guard += 1;
			const ok = await submitRuntimeStep(autoSubmitHandle);
			if (!ok) return;
		}
	}

	function redirectIfCompletedRuntime(): boolean {
		if (runtimeFlow?.interaction.state !== 'completed') return false;
		consumeFlowRuntimeState(runtimeFlow.interaction.id);
		window.location.href = pendingPostAuthRedirect || '/';
		return true;
	}

	async function completeRuntimeOnlyStep(selectedHandle: string, input?: unknown) {
		if (!runtimeFlow || authActionLoading) return;
		runtimeFlowLoading = true;
		try {
			const ok = await submitRuntimeStep(selectedHandle, input);
			if (!ok) return;
			redirectIfCompletedRuntime();
		} finally {
			runtimeFlowLoading = false;
		}
	}

	function getRuntimeStepTitle(step: FlowRuntimeStep): string {
		const title = step.content?.title;
		if (typeof title === 'string' && title.trim()) return title;
		if (step.component === 'consent_policy') return $LL.common_consent();
		if (step.component === 'completion') return $LL.common_complete();
		return $LL.common_continue();
	}

	function getRuntimeStepDescription(step: FlowRuntimeStep): string {
		const description = step.content?.description;
		return typeof description === 'string' ? description : '';
	}

	function getRuntimeScreen(step: FlowRuntimeStep | null): Record<string, unknown> | null {
		const screen = step?.config?.screen ?? step?.content?.screen;

		return screen && typeof screen === 'object' && !Array.isArray(screen)
			? (screen as Record<string, unknown>)
			: null;
	}

	function isRuntimeScreenWide(screen: Record<string, unknown> | null): boolean {
		const settings = screen?.settings;

		return (
			settings !== null &&
			typeof settings === 'object' &&
			!Array.isArray(settings) &&
			(settings as Record<string, unknown>).canvas_layout === 'wide'
		);
	}

	function getRuntimeConsentPolicy(
		step: FlowRuntimeStep | null
	): FlowRuntimeConsentPolicyContent | null {
		const policy = step?.content?.consent_policy;
		if (!policy || typeof policy !== 'object' || Array.isArray(policy)) return null;
		const items = (policy as FlowRuntimeConsentPolicyContent).items;
		return Array.isArray(items) ? (policy as FlowRuntimeConsentPolicyContent) : null;
	}

	function getRuntimeDestinationFieldConsent(
		step: FlowRuntimeStep | null
	): FlowRuntimeDestinationFieldConsentContent | null {
		const consent = step?.content?.destination_field_consent;
		if (!consent || typeof consent !== 'object' || Array.isArray(consent)) return null;
		const fields = (consent as FlowRuntimeDestinationFieldConsentContent).fields;

		return Array.isArray(fields) ? (consent as FlowRuntimeDestinationFieldConsentContent) : null;
	}

	function getRuntimeConsentItemDecisionPayload() {
		const policy = getRuntimeConsentPolicy(runtimeFlowStep);
		return {
			consent_item_decisions: Object.fromEntries(
				(policy?.items ?? []).map((item) => [
					item.statement_id,
					item.content_mode === 'radio'
						? runtimeConsentSelectedValues[item.statement_id]
							? 'selected'
							: 'denied'
						: item.checkbox_mode === 'none' || runtimeConsentDecisions[item.statement_id]
							? 'granted'
							: 'denied'
				])
			),
			consent_item_selected_values: Object.fromEntries(
				(policy?.items ?? [])
					.filter((item) => item.content_mode === 'radio')
					.map((item) => [item.statement_id, runtimeConsentSelectedValues[item.statement_id] || ''])
			),
			destination_field_decisions: runtimeDestinationFieldDecisions
		};
	}

	function getRuntimeStepSubmitInputForAuthenticatedAction() {
		return getRuntimeConsentPolicy(runtimeFlowStep) ||
			getRuntimeDestinationFieldConsent(runtimeFlowStep)
			? getRuntimeConsentItemDecisionPayload()
			: undefined;
	}

	function hasRuntimeScreenHumanVerificationField(screen: Record<string, unknown> | null): boolean {
		const fields = Array.isArray(screen?.fields) ? screen.fields : [];
		return fields.some((field) => {
			if (!field || typeof field !== 'object' || Array.isArray(field)) return false;
			const record = field as Record<string, unknown>;
			const blockType = typeof record.block_type === 'string' ? record.block_type : '';
			const fieldName = typeof record.field === 'string' ? record.field.toLowerCase() : '';

			return (
				blockType === 'security_verification' ||
				fieldName === 'security_verification' ||
				fieldName.startsWith('security.')
			);
		});
	}

	function canSubmitRuntimeConsent(): boolean {
		const policy = getRuntimeConsentPolicy(runtimeFlowStep);
		const policyReady =
			!policy ||
			policy.items.every(
				(item) =>
					!item.is_required ||
					(item.content_mode === 'radio' &&
						Boolean(runtimeConsentSelectedValues[item.statement_id])) ||
					item.checkbox_mode === 'none' ||
					runtimeConsentDecisions[item.statement_id] === true
			);
		const destinationConsent = getRuntimeDestinationFieldConsent(runtimeFlowStep);
		const destinationReady =
			!destinationConsent ||
			destinationConsent.fields.every(
				(field) => !field.required || runtimeDestinationFieldDecisions[field.key] === true
			);
		return policyReady && destinationReady;
	}

	function getRuntimeScreenContinueHandle(step: FlowRuntimeStep | null): string {
		if (step?.component === 'consent_policy') return 'accepted';
		if (step?.component === 'screen') return 'submitted';
		return 'completed';
	}

	function runtimeAllowsAuthenticationHandle(handle: string, aliases: string[] = []): boolean {
		return runtimeStepAllowsAuthenticationHandle(runtimeFlowStep, handle, aliases);
	}

	function runtimeAllowsExternalProvider(provider: ExternalProvider): boolean {
		return runtimeStepAllowsExternalProvider(runtimeFlowStep, provider);
	}

	// ---------------------------------------------------------------------------
	// Handlers
	// ---------------------------------------------------------------------------
	function validateEmail(value: string): boolean {
		return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
	}

	function normalizeRegistrationFieldKey(fieldKey: string): string {
		return fieldKey.trim().toLowerCase();
	}

	function isNameRegistrationField(field: RegistrationField): boolean {
		return NAME_REGISTRATION_FIELD_KEYS.has(normalizeRegistrationFieldKey(field.field_key));
	}

	function isEmailRegistrationField(field: RegistrationField): boolean {
		return EMAIL_REGISTRATION_FIELD_KEYS.has(normalizeRegistrationFieldKey(field.field_key));
	}

	function isFixedRegistrationField(field: RegistrationField): boolean {
		return FIXED_REGISTRATION_FIELD_KEYS.has(normalizeRegistrationFieldKey(field.field_key));
	}

	function getRegistrationFieldValue(field: RegistrationField): string {
		if (isNameRegistrationField(field)) return name;
		if (isEmailRegistrationField(field)) return email;
		return customFieldValues[field.field_key] ?? '';
	}

	function getCustomFieldValueByKeys(keys: Set<string>): string {
		for (const [fieldKey, value] of Object.entries(customFieldValues)) {
			if (keys.has(normalizeRegistrationFieldKey(fieldKey)) && value.trim()) {
				return value.trim();
			}
		}
		return '';
	}

	function getSubmittedDisplayName(): string {
		const explicitName = name.trim();
		if (explicitName) return explicitName;
		const displayName = getCustomFieldValueByKeys(DISPLAY_NAME_REGISTRATION_FIELD_KEYS);
		if (displayName) return displayName;
		const givenName = getCustomFieldValueByKeys(GIVEN_NAME_REGISTRATION_FIELD_KEYS);
		const familyName = getCustomFieldValueByKeys(FAMILY_NAME_REGISTRATION_FIELD_KEYS);
		const compositeName = [givenName, familyName].filter(Boolean).join(' ').trim();
		if (compositeName) return compositeName;
		return email.trim() ? email.trim().split('@')[0] : '';
	}

	function getFieldLabel(field: RegistrationField): string {
		return field.required ? `${field.display_label} *` : field.display_label;
	}

	function getEnumOptions(field: RegistrationField): string[] {
		const enumValues = field.validation_rules?.enum_values;
		if (!Array.isArray(enumValues)) {
			return [];
		}

		return enumValues.filter((value): value is string => typeof value === 'string');
	}

	function setCustomFieldValue(fieldKey: string, value: string) {
		customFieldValues[fieldKey] = value;
		if (customFieldErrors[fieldKey]) {
			customFieldErrors[fieldKey] = '';
		}
	}

	function validateCustomFields(): boolean {
		customFieldErrors = {};

		for (const field of registrationFields) {
			const value = getRegistrationFieldValue(field);
			if (field.required && value.trim() === '') {
				const message = $LL.common_requiredField({ field: field.display_label });
				if (isNameRegistrationField(field)) {
					nameError = message;
				} else if (isEmailRegistrationField(field)) {
					emailError = message;
				} else {
					customFieldErrors[field.field_key] = message;
				}
			}
		}

		return !nameError && !emailError && Object.values(customFieldErrors).every((value) => !value);
	}

	function getSubmittedCustomFields(): Record<string, string> {
		// On a Flow's screen, only the attributes its parts ask for and store to the profile (a
		// part kept off the profile, or an attribute of the registration list the screen does not
		// show, is never sent: the server checks the sign-up against the screen).
		const screen = getRuntimeScreen(runtimeFlowStep);
		const asked = screen ? profileFieldKeys(screen) : null;
		return Object.fromEntries(
			Object.entries(customFieldValues).filter(([fieldKey, value]) => {
				if (FIXED_REGISTRATION_FIELD_KEYS.has(normalizeRegistrationFieldKey(fieldKey))) {
					return false;
				}
				if (asked && !asked.has(fieldKey)) return false;
				return value !== '';
			})
		);
	}

	/** A screen step's submit: its consent decisions and the answers of its own parts. */
	function getRuntimeScreenSubmitInput() {
		const consent = getRuntimeConsentItemDecisionPayload();
		if (!runtimeAnswerStep) return consent;
		const fields = screenAnswerFields(
			getRuntimeScreen(runtimeFlowStep),
			(field) => currentRuntimeScreenAnswers[field]
		);
		return { ...consent, fields };
	}

	function getRuntimeScreenFieldValue(field: string): string {
		if (runtimeAnswerStep) return currentRuntimeScreenAnswers[field] ?? '';
		const normalized = field.toLowerCase();
		if (normalized === 'email' || normalized.endsWith('.email')) return email;
		if (normalized === 'name' || normalized.endsWith('.name')) return name;
		if (isRuntimeScreenAnswer(field)) return currentRuntimeScreenAnswers[field] ?? '';
		return customFieldValues[field] ?? '';
	}

	/** Whether a part's value is an answer kept for its step, not a registration attribute. */
	function isRuntimeScreenAnswer(field: string): boolean {
		return runtimeAnswerStep || offProfileFieldKeys(getRuntimeScreen(runtimeFlowStep)).has(field);
	}

	function setRuntimeScreenFieldError(field: string, message: string) {
		const normalized = field.toLowerCase();
		if (normalized === 'email' || normalized.endsWith('.email')) {
			emailError = message;
			return;
		}
		if (normalized === 'name' || normalized.endsWith('.name')) {
			nameError = message;
			return;
		}
		customFieldErrors[field] = message;
	}

	function validateRuntimeScreenFields(): boolean {
		if (!useRuntimeAuthFormLayout) return true;
		for (const part of requiredScreenInputParts(getRuntimeScreen(runtimeFlowStep))) {
			if (typeof part.field !== 'string') continue;
			if (hasScreenAnswer(part, getRuntimeScreenFieldValue(part.field))) continue;
			const label = typeof part.label === 'string' && part.label.trim() ? part.label : part.field;
			setRuntimeScreenFieldError(part.field, $LL.common_requiredField({ field: label }));
		}
		return !nameError && !emailError && Object.values(customFieldErrors).every((value) => !value);
	}

	function validateForm(): boolean {
		emailError = '';
		nameError = '';
		customFieldErrors = {};

		if (!validateCustomFields()) {
			return false;
		}
		if (!validateRuntimeScreenFields()) {
			return false;
		}
		if (email.trim() && !validateEmail(email)) {
			emailError = $LL.login_errorEmailInvalid();
			return false;
		}
		return true;
	}

	function getTurnstileToken(target: string): string | undefined {
		if (!turnstileRequired) return undefined;
		if (!turnstileToken) {
			activeTurnstileTarget = target;
			pendingTurnstileTarget = target;
			return undefined;
		}
		activeTurnstileTarget = null;
		pendingTurnstileTarget = null;
		return turnstileToken;
	}

	function resetHumanVerificationToken() {
		if (!turnstileRequired) return;
		turnstileToken = '';
		pendingTurnstileTarget = null;
		activeTurnstileTarget = null;
		turnstileResetKey += 1;
	}

	function markHumanVerificationTokenSubmitted(token: string | undefined) {
		if (!token) return;
		resetHumanVerificationToken();
	}

	function showTurnstileFor(target: string): boolean {
		return turnstileRequired && Boolean(turnstileSiteKey) && activeTurnstileTarget === target;
	}

	function resumeTurnstileTarget(target: string) {
		if (target === 'passkey') {
			void handlePasskeyRegister();
			return;
		}
		if (target === 'email-code') {
			void handleEmailCodeSignup();
			return;
		}
		if (target === 'totp') {
			void handleTotpSignupStart();
			return;
		}
		if (target.startsWith('external:')) {
			const providerId = target.slice('external:'.length);
			const provider = externalProviders.find((candidate) => candidate.id === providerId);
			if (provider) {
				void handleExternalLogin(provider);
			}
		}
	}

	$effect(() => {
		if (!turnstileToken || !pendingTurnstileTarget) return;
		const target = pendingTurnstileTarget;
		pendingTurnstileTarget = null;
		queueMicrotask(() => resumeTurnstileTarget(target));
	});

	function getPasskeyProgressMessage(phase: PasskeyProgressPhase): string {
		switch (phase) {
			case 'preparing':
				return $LL.register_passkeyPreparing();
			case 'waiting':
				return $LL.register_passkeyPrompt();
			case 'finishing':
				return $LL.register_passkeyVerifying();
			default:
				return '';
		}
	}

	/** What the invitation asks of this signup: proof of its email, and the email itself. */
	async function loadInvitation(token: string) {
		const { data } = await invitationAPI.validate(token);
		if (!data) return;
		invitationEmailRequired = data.email_verification_required === true;
		if (data.invited_email && !email.trim()) email = data.invited_email;
		// A link opened on its tenant's own host carries no tenant name.
		if (!inviteTenantName) inviteTenantName = data.tenant_name;
	}

	/**
	 * Holds a passkey or authenticator-app signup back while the tenant requires the invited email
	 * proved and it is not yet: sends the code and opens the code step instead.
	 */
	async function holdForInvitationEmailProof(resume: 'passkey' | 'totp'): Promise<boolean> {
		if (!inviteToken || !invitationEmailRequired || invitationEmailProof) return false;
		await sendInvitationEmailCode(resume);
		return true;
	}

	async function sendInvitationEmailCode(resume: 'passkey' | 'totp') {
		invitationCodeLoading = true;
		error = '';
		try {
			const { data, error: apiError } = await invitationAPI.sendEmailCode(inviteToken);
			if (apiError || !data) {
				throw loginUiDisplayError(apiError ? getApiErrorMessage(apiError) : $LL.error_unknown());
			}
			invitationCode = '';
			invitationEmailStep = {
				verificationId: data.verification_id,
				maskedEmail: data.masked_email,
				resume
			};
		} catch (err) {
			error = messageForCaughtError(err, $LL.error_unknown());
		} finally {
			invitationCodeLoading = false;
		}
	}

	async function verifyInvitationEmailCode() {
		const step = invitationEmailStep;
		if (!step || authActionLoading) return;
		invitationCodeLoading = true;
		try {
			const { data, error: apiError } = await invitationAPI.verifyEmailCode({
				token: inviteToken,
				verificationId: step.verificationId,
				code: invitationCode.trim()
			});
			if (apiError || !data) {
				invitationEmailStep = { ...step, error: $LL.emailCode_errorInvalid() };
				return;
			}
			invitationEmailProof = data.invitation_email_proof;
			invitationEmailStep = null;
		} finally {
			invitationCodeLoading = false;
		}
		// The signup the code step held back goes on, from this click as it would from its button.
		if (step.resume === 'passkey') void handlePasskeyRegister();
		else void handleTotpSignupStart();
	}

	/** A start the server refused for want of the proof (an expired one): ask for it anew. */
	function forgetExpiredInvitationEmailProof(apiError: APIError | undefined) {
		if (inviteToken && invitationEmailRequired && apiError?.error === 'interaction_required') {
			invitationEmailProof = null;
		}
	}

	/**
	 * The address a passkey signup sends: the invited one, which the invitation's proof covers, and
	 * otherwise none. An address typed or prefilled on this page is proved by nobody, so an ordinary
	 * passkey signup leaves it out; signing up with that address goes through the email code.
	 */
	function passkeySignupEmail(): string | undefined {
		return passkeyAfterInvitationProof ? email : undefined;
	}

	async function handlePasskeyRegister() {
		if (authActionLoading) return;
		error = '';
		if (!validateForm()) return;
		if (await holdForInvitationEmailProof('passkey')) return;

		passkeyLoading = true;
		passkeyProgress = 'preparing';

		try {
			const cfTurnstileResponse = getTurnstileToken('passkey');
			if (turnstileRequired && !cfTurnstileResponse) return;
			const submittedCustomFields = getSubmittedCustomFields();
			const { data: optionsData, error: optionsError } = await passkeyAPI.getRegisterOptions({
				email: passkeySignupEmail(),
				name: getSubmittedDisplayName(),
				custom_fields: submittedCustomFields,
				authorizationChallengeId: authorizationChallengeId || undefined,
				human_verification_response: cfTurnstileResponse,
				inviteToken: inviteToken || undefined,
				invitationEmailProof: invitationEmailProof ?? undefined,
				runtimeInteractionId: runtimeFlow?.interaction.id
			});

			if (optionsError) {
				forgetExpiredInvitationEmailProof(optionsError);
				throw loginUiDisplayError(getApiErrorMessage(optionsError));
			}
			if (!optionsData?.options) {
				throw loginUiDisplayError($LL.error_server_error());
			}
			markHumanVerificationTokenSubmitted(cfTurnstileResponse);

			passkeyProgress = 'waiting';
			/* eslint-disable-next-line @typescript-eslint/no-explicit-any */
			const credential = await startRegistration({ optionsJSON: optionsData.options as any });

			passkeyProgress = 'finishing';
			const { error: verifyError } = await passkeyAPI.verifyRegistration({
				userId: optionsData.userId,
				credential,
				deviceName: navigator.userAgent.includes('Mobile')
					? $LL.register_mobileDevice()
					: $LL.register_desktopDevice(),
				authorizationChallengeId: authorizationChallengeId || undefined
			});

			if (verifyError) {
				if (shouldSignalUnknownCredentialAfterRegistrationFailure(verifyError)) {
					await signalUnknownCredential(credential.id);
				}
				throw loginUiDisplayError(getApiErrorMessage(verifyError));
			}
			rememberPasskeyUserOfRegistration(optionsData.options);

			// Restore authenticated state from the HttpOnly managed session cookie.
			await auth.refreshFromSession();

			try {
				removeLoginUiSessionItems([
					LOGIN_UI_SESSION_STORAGE_KEYS.signupCustomFields,
					LOGIN_UI_LEGACY_SESSION_STORAGE_KEYS.signupCustomFields
				]);
			} catch {
				// Non-fatal
			}

			if (runtimeFlow) {
				const ok = await submitRuntimeStep(
					'passkey',
					getRuntimeStepSubmitInputForAuthenticatedAction()
				);
				if (!ok) return;
				if (runtimeFlow?.interaction.state !== 'completed') return;
				consumeFlowRuntimeState(runtimeFlow.interaction.id);
			}
			// A completed sign-up goes where the server says (the Flow's destination), else home.
			window.location.href = getCompletedSignupRedirect();
		} catch (err) {
			error = messageForCaughtError(err, $LL.error_unknown());
		} finally {
			passkeyLoading = false;
			passkeyProgress = 'idle';
		}
	}

	async function handleEmailCodeSignup(emailVerification?: {
		token: string;
		challengeId: string;
		interactionId: string;
	}) {
		if (authActionLoading) return;
		error = '';
		if (!validateForm()) return;
		if (!email.trim()) {
			emailError = $LL.login_errorEmailRequired();
			return;
		}

		emailCodeLoading = true;

		try {
			const cfTurnstileResponse = getTurnstileToken('email-code');
			if (turnstileRequired && !cfTurnstileResponse) return;
			const submittedCustomFields = getSubmittedCustomFields();
			const { data: sendData, error: apiError } = await emailCodeAPI.send({
				email,
				name: getSubmittedDisplayName(),
				invite_token: inviteToken || undefined,
				authorizationChallengeId: authorizationChallengeId || undefined,
				custom_fields: submittedCustomFields,
				human_verification_response: cfTurnstileResponse,
				humanVerificationScreen: 'signup',
				deferAuthorizationContinuation: Boolean(runtimeFlow),
				runtimeInteractionId: runtimeFlow?.interaction.id,
				emailVerification
			});
			if (apiError) {
				throw loginUiDisplayError(getApiErrorMessage(apiError));
			}
			markHumanVerificationTokenSubmitted(cfTurnstileResponse);
			if (sendData && 'verified' in sendData && sendData.verified) {
				const verifiedRedirectUrl =
					'redirect_url' in sendData && typeof sendData.redirect_url === 'string'
						? sendData.redirect_url
						: undefined;
				emailVerificationChallenge = null;
				removeLoginUiSessionItems([
					LOGIN_UI_SESSION_STORAGE_KEYS.signupCustomFields,
					LOGIN_UI_LEGACY_SESSION_STORAGE_KEYS.signupCustomFields
				]);
				await auth.refreshFromSession();
				if (runtimeFlow) {
					if (
						runtimeFlowStep?.component === 'authentication_method_selector' ||
						runtimeFlowStep?.component === 'registration_method_selector'
					) {
						if (
							!(await submitRuntimeStep(
								'mail_otp',
								getRuntimeStepSubmitInputForAuthenticatedAction()
							))
						)
							return;
					}
					if (runtimeFlowStep?.component === 'email_verification') {
						if (!(await submitRuntimeStep('verified'))) return;
					}
					if (runtimeFlow?.interaction.state !== 'completed') {
						pendingPostAuthRedirect = getCompletedSignupRedirect(verifiedRedirectUrl);
						return;
					}
				}
				window.location.href = getCompletedSignupRedirect(verifiedRedirectUrl);
				return;
			}
			emailVerificationChallenge = null;
			// Persist custom field values for post-verification saving
			if (Object.keys(submittedCustomFields).length > 0) {
				try {
					setLoginUiSessionItem(
						LOGIN_UI_SESSION_STORAGE_KEYS.signupCustomFields,
						JSON.stringify(submittedCustomFields)
					);
				} catch {
					// Non-fatal
				}
			} else {
				removeLoginUiSessionItems([
					LOGIN_UI_SESSION_STORAGE_KEYS.signupCustomFields,
					LOGIN_UI_LEGACY_SESSION_STORAGE_KEYS.signupCustomFields
				]);
			}
			let verifyQs = `email=${encodeURIComponent(email)}`;
			if (inviteToken) verifyQs += `&invite_token=${encodeURIComponent(inviteToken)}`;
			if (authorizationChallengeId) {
				verifyQs += `&challenge_id=${encodeURIComponent(authorizationChallengeId)}`;
			}
			if (runtimeFlow) {
				const ok = await submitRuntimeStep(
					'mail_otp',
					getRuntimeStepSubmitInputForAuthenticatedAction(),
					{ awaitingSignIn: true }
				);
				if (!ok) return;
				const flowAfterSelection = runtimeFlow;
				if (!flowAfterSelection) {
					runtimeFlowError = $LL.error_invalid_request();
					return;
				}
				if (flowAfterSelection.interaction.state === 'completed') {
					// A session the authorization request accepts already existed, so the Flow is
					// complete and there is no code to verify.
					window.location.href = pendingPostAuthRedirect || '/';
					return;
				}
				if (!persistFlowRuntimeState(flowAfterSelection)) {
					runtimeFlowError = $LL.error_invalid_request();
					return;
				}
				verifyQs += `&runtime_interaction_id=${encodeURIComponent(flowAfterSelection.interaction.id)}`;
				verifyQs += '&runtime_flow_kind=registration';
			}
			window.location.href = `/verify-email-code?${verifyQs}`;
		} catch (err) {
			error = messageForCaughtError(err, $LL.error_unknown());
		} finally {
			emailCodeLoading = false;
		}
	}

	function getCompletedSignupRedirect(redirectUrl?: string): string {
		if (pendingPostAuthRedirect) return pendingPostAuthRedirect;
		if (redirectUrl && isValidRedirectUrl(redirectUrl)) return redirectUrl;
		return '/';
	}

	async function handleTotpSignupStart() {
		if (authActionLoading) return;
		error = '';
		if (!validateForm()) return;
		if (!email.trim()) {
			emailError = $LL.login_errorEmailRequired();
			return;
		}
		if (await holdForInvitationEmailProof('totp')) return;

		totpLoading = true;
		try {
			const cfTurnstileResponse = getTurnstileToken('totp');
			if (turnstileRequired && !cfTurnstileResponse) return;
			const submittedCustomFields = getSubmittedCustomFields();
			const { data, error: apiError } = await totpAPI.createSignupOptions({
				email,
				name: getSubmittedDisplayName(),
				custom_fields: submittedCustomFields,
				authorizationChallengeId: authorizationChallengeId || undefined,
				human_verification_response: cfTurnstileResponse,
				inviteToken: inviteToken || undefined,
				invitationEmailProof: invitationEmailProof ?? undefined,
				runtimeInteractionId: runtimeFlow?.interaction.id
			});
			if (apiError || !data) {
				forgetExpiredInvitationEmailProof(apiError);
				throw loginUiDisplayError(apiError ? getApiErrorMessage(apiError) : $LL.error_unknown());
			}
			markHumanVerificationTokenSubmitted(cfTurnstileResponse);
			totpActivated = null;
			totpSignup = {
				challengeId: data.challenge_id,
				secret: data.secret,
				otpauthUri: data.otpauth_uri,
				backupCodes: [],
				redirectUrl: ''
			};
			totpCode = '';
		} catch (err) {
			error = messageForCaughtError(err, $LL.register_totpStartFailed());
		} finally {
			totpLoading = false;
		}
	}

	async function handleTotpSignupActivate() {
		if (authActionLoading || !totpSignup) return;
		error = '';
		const code = totpCode.trim().replace(/\s+/g, '');
		if (!/^\d{6}$|^\d{8}$/.test(code)) {
			error = $LL.login_totpCodeInvalid();
			return;
		}

		totpLoading = true;
		try {
			if (!totpActivated) {
				const { data, error: apiError } = await totpAPI.activateSignup({
					challengeId: totpSignup.challengeId,
					code,
					deferAuthorizationContinuation: Boolean(
						runtimeFlow && runtimeFlow.interaction.state !== 'completed'
					)
				});
				if (apiError || !data?.success) {
					throw loginUiDisplayError(
						apiError ? getApiErrorMessage(apiError) : $LL.login_totpCodeInvalid()
					);
				}

				await auth.refreshFromSession();
				totpActivated = {
					backupCodes: data.backup_codes ?? [],
					redirectUrl: getCompletedSignupRedirect(data.redirect_url)
				};
			}
			const { backupCodes, redirectUrl } = totpActivated;
			if (runtimeFlow) {
				const ok = await submitRuntimeStep(
					'totp',
					getRuntimeStepSubmitInputForAuthenticatedAction()
				);
				if (!ok) return;
				if (runtimeFlow?.interaction.state !== 'completed') {
					pendingPostAuthRedirect = redirectUrl;
					return;
				}
			}
			totpSignup = {
				...totpSignup,
				backupCodes,
				redirectUrl
			};
			totpCode = '';
		} catch (err) {
			error = messageForCaughtError(err, $LL.login_totpCodeInvalid());
		} finally {
			totpLoading = false;
		}
	}

	function continueAfterTotpBackupCodes() {
		window.location.href = getCompletedSignupRedirect(totpSignup?.redirectUrl);
	}

	async function handleExternalLogin(provider: ExternalProvider) {
		const providerId = provider.id;
		if (authActionLoading) return;
		const cfTurnstileResponse = getTurnstileToken(`external:${providerId}`);
		if (turnstileRequired && !cfTurnstileResponse) return;
		externalIdpLoading = providerId;
		try {
			// Whatever an earlier, abandoned external sign-in left must not be resumed by this one.
			clearExternalFlowRuntimeHandoff();
			let runtimeResumeUrl: string | null = null;
			if (runtimeFlow) {
				const ok = await submitRuntimeStep(
					providerId,
					getRuntimeStepSubmitInputForAuthenticatedAction(),
					{ awaitingSignIn: true }
				);
				if (!ok) return;
				const flowAfterSelection = runtimeFlow;
				if (!flowAfterSelection) {
					runtimeFlowError = $LL.error_invalid_request();
					return;
				}
				if (flowAfterSelection.interaction.state === 'completed') {
					// A session the authorization request accepts already existed: the Flow is
					// complete, and the browser does not need the provider.
					window.location.href = pendingPostAuthRedirect || '/';
					return;
				}
				if (
					!persistFlowRuntimeState(flowAfterSelection, {
						postAuthRedirect: provider.startMode === 'saml_sp' ? '/' : null
					}) ||
					!recordExternalFlowRuntimeHandoff(flowAfterSelection, 'registration')
				) {
					runtimeFlowError = $LL.error_invalid_request();
					return;
				}
				runtimeResumeUrl = `/signup?runtime_interaction_id=${encodeURIComponent(
					flowAfterSelection.interaction.id
				)}`;
			}
			const redirectUri =
				provider.startMode === 'saml_sp' && runtimeResumeUrl
					? `${window.location.origin}${runtimeResumeUrl}`
					: provider.startMode === 'saml_sp'
						? `${window.location.origin}/`
						: `${window.location.origin}/callback`;
			const { url } = await externalIdpAPI.startLogin(
				providerId,
				redirectUri,
				provider.startUrl,
				provider.startMode,
				turnstileRequired ? { token: cfTurnstileResponse } : undefined,
				// The Flow this sign-up runs and the request it answers: the session is made for them,
				// and finishing the sign-up is refused without them.
				authorizationChallengeId || undefined,
				inviteToken || undefined,
				runtimeFlow?.interaction.id,
				'signup'
			);

			if (!isValidRedirectUrl(url)) {
				throw loginUiDisplayError($LL.error_invalid_request());
			}
			markHumanVerificationTokenSubmitted(cfTurnstileResponse);

			// Provider ID is diagnostic-only; the managed LoginUI flow does not store PKCE secrets.
			try {
				setLoginUiSessionItem(LOGIN_UI_SESSION_STORAGE_KEYS.externalProviderId, providerId);
			} catch (storageError) {
				console.warn('Failed to store external provider diagnostic state:', storageError);
			}

			// Redirect to external IdP
			window.location.href = url;
		} catch (err) {
			error = messageForCaughtError(err, $LL.error_unknown());
			externalIdpLoading = null;
		}
	}

	function getProviderIcon(provider: ExternalProvider): string {
		return getExternalProviderIconClass(provider);
	}

	function getProviderButtonText(provider: ExternalProvider): string {
		if (provider.buttonText) return provider.buttonText;
		return $LL.login_continueWith({ provider: provider.name });
	}

	function handleKeyPress(event: KeyboardEvent) {
		if (event.key === 'Enter' && showRuntimeEmailCode) {
			if (emailVerificationChallenge) return;
			handleEmailCodeSignup();
		}
	}

	function handleRuntimeScreenFieldValueChange(field: string, value: string | boolean) {
		const stringValue = typeof value === 'string' ? value : value ? 'true' : 'false';
		if (runtimeAnswerStep) {
			setRuntimeScreenAnswer(field, stringValue);
			return;
		}
		const normalized = field.toLowerCase();
		if (normalized === 'email' || normalized.endsWith('.email')) {
			email = stringValue;
			return;
		}
		if (normalized === 'name' || normalized.endsWith('.name')) {
			name = stringValue;
			return;
		}
		if (isRuntimeScreenAnswer(field)) {
			setRuntimeScreenAnswer(field, stringValue);
			return;
		}
		setCustomFieldValue(field, stringValue);
	}

	function setRuntimeScreenAnswer(field: string, value: string) {
		const stepId = runtimeFlowStep?.id ?? null;
		runtimeScreenAnswers = {
			stepId,
			values: {
				...(runtimeScreenAnswers.stepId === stepId ? runtimeScreenAnswers.values : {}),
				[field]: value
			}
		};
		if (customFieldErrors[field]) customFieldErrors[field] = '';
	}

	function handleRuntimeScreenAuthAction(method: RuntimeAuthMethod, _action?: string) {
		if (method === 'passkey') {
			void handlePasskeyRegister();
			return;
		}
		if (method === 'mail_otp') {
			void handleEmailCodeSignup();
			return;
		}
		if (method === 'totp') {
			void handleTotpSignupStart();
		}
	}

	function handleRuntimeExternalProviderAction(providerId: string) {
		const provider = visibleExternalProviders.find((candidate) => candidate.id === providerId);
		if (provider) {
			void handleExternalLogin(provider);
		}
	}

	function setRuntimeConsentDecision(statementId: string, checked: boolean) {
		runtimeConsentDecisions = {
			...runtimeConsentDecisions,
			[statementId]: checked
		};
	}

	function setRuntimeConsentSelectedValue(statementId: string, value: string) {
		runtimeConsentSelectedValues = {
			...runtimeConsentSelectedValues,
			[statementId]: value
		};
	}

	function setRuntimeDestinationFieldDecision(fieldKey: string, checked: boolean) {
		runtimeDestinationFieldDecisions = {
			...runtimeDestinationFieldDecisions,
			[fieldKey]: checked
		};
	}
</script>

<svelte:head>
	<title
		>{localizedRegistrationTitle || $LL.register_title()} - {brandingStore.brandName ||
			$LL.app_title()}</title
	>
	<meta name="description" content={$LL.register_metaDescription()} />
</svelte:head>

<AuthPageShell wide={runtimeScreenWide} entryMotion={entryMotionEnabled}>
	<TenantDeletedGate failures={tenantLoadFailures}>
		<SignupView
			initialLoading={initialAuthUiLoading}
			{methodsLoading}
			{methodsError}
			title={localizedRegistrationTitle}
			{inviteTenantName}
			legacyHeading={!blockLegacyFormLayout}
			legacyMethods={!blockLegacyAuthLayout}
			alerts={{
				error,
				humanVerificationUnavailable,
				runtimeFlow: runtimeFlowError,
				runtimeScreenMissing: runtimeAuthFormMissing,
				passkeyProgress: passkeyProgressMessage,
				emailCodeProgress: emailCodeProgressMessage
			}}
			runtimeStep={runtimeStepView}
			runtime={{
				fieldValues: runtimeScreenFieldValues,
				methodAvailability: runtimeMethodAvailability,
				methodLoading: runtimeMethodLoading,
				destinationFieldDecisions: runtimeDestinationFieldDecisions,
				consentSelectedValues: runtimeConsentSelectedValues,
				consentReady: canSubmitRuntimeConsent(),
				loading: runtimeFlowLoading,
				backScreens: runtimeBackScreens
			}}
			runtimeHumanVerification={showRuntimeFallbackHumanVerification}
			methods={{
				passkey: showRuntimePasskey,
				emailCode: showRuntimeEmailCode,
				totp: showRuntimeTotp,
				external: showRuntimeExternal,
				any: hasVisibleSignupMethod
			}}
			loading={{
				passkey: passkeyLoading,
				emailCode: emailCodeLoading,
				totp: totpLoading,
				externalIdp: externalIdpLoading,
				invitationEmailCode: invitationCodeLoading
			}}
			busy={authActionLoading}
			registrationFields={registrationFieldViews}
			{nameError}
			{emailError}
			{customFieldErrors}
			totpSetup={totpSetupView}
			invitationEmailCode={invitationEmailStep
				? { maskedEmail: invitationEmailStep.maskedEmail, error: invitationEmailStep.error }
				: null}
			externalProviders={runtimeExternalProviders}
			emailVerification={{
				enabled: Boolean(emailVerificationChallenge),
				nonce: emailVerificationChallenge?.nonce ?? null
			}}
			humanVerification={{
				siteKey: turnstileSiteKey,
				provider: humanVerificationProvider,
				mode: humanVerificationMode,
				action: turnstileAction,
				theme: turnstileTheme,
				language: turnstileLanguage,
				resetKey: turnstileResetKey,
				runtimeRequired: useRuntimeAuthFormLayout && turnstileRequired,
				runtimeVisible: Boolean(activeTurnstileTarget)
			}}
			{showTurnstileFor}
			loginHref={loginUIPageStore.authSwitchLinkEnabled &&
			loginUiFlowAvailable(runtimeFlow, 'login')
				? loginHref
				: null}
			bind:name
			bind:email
			bind:customFieldValues
			bind:totpCode
			bind:invitationCode
			bind:turnstileToken
			bind:consentDecisions={runtimeConsentDecisions}
			onSubmit={handleEmailVerificationProtocolSubmit}
			onDismissError={() => (error = '')}
			onDismissRuntimeFlowError={() => (runtimeFlowError = '')}
			onRuntimeFieldValueChange={handleRuntimeScreenFieldValueChange}
			onRuntimeAuthAction={handleRuntimeScreenAuthAction}
			onRuntimeBack={goBackRuntimeScreen}
			onRuntimeExit={(handle) =>
				// A screen that asks for consent judges it on every way out, as on its submit.
				completeRuntimeOnlyStep(handle, getRuntimeStepSubmitInputForAuthenticatedAction())}
			onConsentDecisionChange={setRuntimeConsentDecision}
			onDestinationFieldDecisionChange={setRuntimeDestinationFieldDecision}
			onConsentSelectedValueChange={setRuntimeConsentSelectedValue}
			onRuntimeContinue={() =>
				completeRuntimeOnlyStep(
					getRuntimeScreenContinueHandle(runtimeFlowStep),
					getRuntimeScreenSubmitInput()
				)}
			onRuntimeAccept={() =>
				completeRuntimeOnlyStep('accepted', getRuntimeConsentItemDecisionPayload())}
			onRuntimeComplete={() => completeRuntimeOnlyStep('completed')}
			onCustomFieldChange={setCustomFieldValue}
			onPasskey={handlePasskeyRegister}
			onEmailCode={() => handleEmailCodeSignup()}
			onEmailKeyPress={handleKeyPress}
			onTotpStart={handleTotpSignupStart}
			onTotpActivate={handleTotpSignupActivate}
			onTotpCancel={() => {
				totpSignup = null;
				totpActivated = null;
				totpCode = '';
			}}
			onTotpDone={continueAfterTotpBackupCodes}
			onExternalProvider={handleRuntimeExternalProviderAction}
			onInvitationCodeVerify={verifyInvitationEmailCode}
			onInvitationCodeResend={() => {
				if (invitationEmailStep) void sendInvitationEmailCode(invitationEmailStep.resume);
			}}
			onInvitationCodeCancel={() => {
				invitationEmailStep = null;
				invitationCode = '';
			}}
		/>
	</TenantDeletedGate>
</AuthPageShell>

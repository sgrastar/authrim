<script module lang="ts">
	export interface ChallengeData {
		/** Absent for the challenge of a SAML request, which names no client. */
		client?: {
			client_id: string;
			client_name: string;
			logo_uri?: string;
		};
		/**
		 * Not in the login challenge's answer, which names no one. When a source does give it, the
		 * address is shown and need not be typed.
		 */
		user?: {
			id: string;
			email: string;
			name?: string;
		};
		max_age?: number;
		login_hint?: string;
		/** Present only when the request can be resumed by a signed-out browser. */
		restart_authorization_url?: string;
	}
</script>

<script lang="ts">
	/**
	 * The re-authentication page, as the user sees it. The route owns the state and the requests;
	 * this component only draws what it is given and reports what the user does.
	 */
	import { Button, Card, Alert, Input, TurnstileWidget } from '#lib/components/index.js';
	import { LL } from '$i18n/i18n-svelte';
	import { isValidImageUrl } from '#lib/utils/url-validation.js';

	type HumanVerificationProvider = 'turnstile' | 'hcaptcha' | 'recaptcha' | 'custom';
	type HumanVerificationMode = 'managed' | 'checkbox' | 'invisible' | 'score';

	type Props = {
		loading?: boolean;
		error?: string;
		/** The tenant requires human verification the provider cannot give; shown apart from `error`. */
		humanVerificationUnavailable?: boolean;
		challengeData?: ChallengeData | null;
		showPasskey?: boolean;
		emailCodeEnabled?: boolean;
		totpEnabled?: boolean;
		passkeyLoading?: boolean;
		emailCodeLoading?: boolean;
		totpLoading?: boolean;
		authActionLoading?: boolean;
		totpCodeRequested?: boolean;
		totpCode?: string;
		/** The address to send the code to, typed when the challenge does not name it. */
		email?: string;
		/** Whether the human-verification widget shows under the given action. */
		showTurnstileFor?: (target: string) => boolean;
		turnstileSiteKey?: string | null;
		humanVerificationProvider?: HumanVerificationProvider;
		humanVerificationMode?: HumanVerificationMode;
		turnstileAction?: string;
		turnstileTheme?: 'light' | 'dark';
		turnstileLanguage?: string;
		turnstileToken?: string;
		onPasskey?: () => void;
		onEmailCode?: () => void;
		onEmailKeyPress?: (event: KeyboardEvent) => void;
		onTotpStart?: () => void;
		onTotpVerify?: () => void;
		onTotpKeyPress?: (event: KeyboardEvent) => void;
		onDismissError?: () => void;
		/** Signs the session out and resumes the request; given only when that is possible. */
		onUseAnotherAccount?: () => void;
		/** The sign-out is in progress. */
		switchingAccount?: boolean;
	};

	let {
		loading = false,
		error = '',
		humanVerificationUnavailable = false,
		challengeData = null,
		showPasskey = false,
		emailCodeEnabled = false,
		totpEnabled = false,
		passkeyLoading = false,
		emailCodeLoading = false,
		totpLoading = false,
		authActionLoading = false,
		totpCodeRequested = false,
		totpCode = $bindable(''),
		email = $bindable(''),
		showTurnstileFor = () => false,
		turnstileSiteKey = null,
		humanVerificationProvider = 'turnstile',
		humanVerificationMode = 'managed',
		turnstileAction = 'authrim-reauth',
		turnstileTheme = 'light',
		turnstileLanguage = 'en',
		turnstileToken = $bindable(''),
		onPasskey,
		onEmailCode,
		onEmailKeyPress,
		onTotpStart,
		onTotpVerify,
		onTotpKeyPress,
		onDismissError,
		onUseAnotherAccount,
		switchingAccount = false
	}: Props = $props();
</script>

{#if loading}
	<Card class="text-center py-8">
		<div
			class="h-8 w-8 border-3 rounded-full animate-spin mx-auto mb-3"
			style="border-color: var(--border); border-top-color: var(--primary);"
		></div>
		<p style="color: var(--text-muted); font-size: 0.875rem;">{$LL.common_loading()}</p>
	</Card>
{:else}
	<Card class="mb-6">
		<h2 class="auth-section-title text-center">
			{$LL.reauth_title()}
		</h2>
		<p class="auth-section-subtitle text-center mb-6">
			{$LL.reauth_subtitle()}
		</p>

		<!-- Challenge Info -->
		{#if challengeData?.client}
			<div class="auth-info-box mb-6">
				<div class="flex items-center gap-3">
					{#if challengeData.client.logo_uri && isValidImageUrl(challengeData.client.logo_uri)}
						<img
							src={challengeData.client.logo_uri}
							alt={challengeData.client.client_name}
							class="h-10 w-10 rounded-lg"
						/>
					{/if}
					<div>
						<p class="auth-info-box__value">
							{challengeData.client.client_name}
						</p>
						{#if challengeData.user?.email}
							<p class="auth-info-box__label" style="margin: 0;">
								{challengeData.user.email}
							</p>
						{/if}
					</div>
				</div>
			</div>
		{/if}

		{#if humanVerificationUnavailable}
			<Alert variant="error" class="mb-4">
				{$LL.login_humanVerificationUnavailable()}
			</Alert>
		{/if}

		{#if error}
			<Alert variant="error" dismissible={true} onDismiss={onDismissError} class="mb-4">
				{error}
			</Alert>
		{/if}

		<!-- Passkey Button -->
		{#if showPasskey}
			<Button
				variant="primary"
				class="w-full mb-3"
				loading={passkeyLoading}
				disabled={emailCodeLoading}
				onclick={onPasskey}
			>
				<div class="i-ph-key h-5 w-5"></div>
				{$LL.reauth_verifyWithPasskey()}
			</Button>
			{#if showTurnstileFor('passkey') && turnstileSiteKey}
				<TurnstileWidget
					siteKey={turnstileSiteKey}
					provider={humanVerificationProvider}
					mode={humanVerificationMode}
					action={turnstileAction}
					theme={turnstileTheme}
					language={turnstileLanguage}
					bind:token={turnstileToken}
					disabled={authActionLoading}
					loadingLabel={$LL.login_humanVerificationLoading()}
					errorLabel={$LL.login_humanVerificationLoadFailed()}
				/>
			{/if}

			{#if emailCodeEnabled}
				<div class="auth-divider">
					<div class="auth-divider__line"></div>
					<span class="auth-divider__text">{$LL.common_or()}</span>
					<div class="auth-divider__line"></div>
				</div>
			{/if}
		{/if}

		<!-- Email Code Button -->
		{#if emailCodeEnabled}
			{#if !challengeData?.user?.email}
				<Input
					label={$LL.common_email()}
					type="email"
					name="email"
					placeholder={$LL.common_emailPlaceholder()}
					bind:value={email}
					onkeypress={onEmailKeyPress}
					autocomplete="email"
					disabled={authActionLoading}
					required
					class="mb-3"
				/>
			{/if}
			<Button
				variant="secondary"
				class="w-full"
				loading={emailCodeLoading}
				disabled={passkeyLoading}
				onclick={onEmailCode}
			>
				<div class="i-ph-envelope-simple h-5 w-5"></div>
				{$LL.reauth_verifyWithEmailCode()}
			</Button>
			{#if showTurnstileFor('email-code') && turnstileSiteKey}
				<TurnstileWidget
					siteKey={turnstileSiteKey}
					provider={humanVerificationProvider}
					mode={humanVerificationMode}
					action={turnstileAction}
					theme={turnstileTheme}
					language={turnstileLanguage}
					bind:token={turnstileToken}
					disabled={authActionLoading}
					loadingLabel={$LL.login_humanVerificationLoading()}
					errorLabel={$LL.login_humanVerificationLoadFailed()}
				/>
			{/if}
		{/if}

		<!-- Authenticator App (TOTP) -->
		{#if totpEnabled}
			{#if showPasskey || emailCodeEnabled}
				<div class="auth-divider">
					<div class="auth-divider__line"></div>
					<span class="auth-divider__text">{$LL.common_or()}</span>
					<div class="auth-divider__line"></div>
				</div>
			{/if}

			{#if totpCodeRequested}
				<Input
					label={$LL.login_totpCodeLabel()}
					type="text"
					placeholder={$LL.login_totpCodePlaceholder()}
					bind:value={totpCode}
					onkeypress={onTotpKeyPress}
					autocomplete="one-time-code"
					inputmode="numeric"
					maxlength={8}
					disabled={authActionLoading}
					required
				/>
			{/if}

			<Button
				variant="secondary"
				class="w-full"
				loading={totpLoading}
				disabled={passkeyLoading || emailCodeLoading}
				onclick={totpCodeRequested ? onTotpVerify : onTotpStart}
			>
				<div class="i-ph-device-mobile h-5 w-5"></div>
				{totpCodeRequested ? $LL.login_totpVerify() : $LL.reauth_verifyWithTotp()}
			</Button>
		{/if}

		{#if onUseAnotherAccount}
			<div class="text-center mt-4">
				<button
					type="button"
					onclick={onUseAnotherAccount}
					disabled={authActionLoading || switchingAccount}
					class="text-sm"
					style="color: var(--primary); background: none; border: none; cursor: pointer; padding: 0;"
				>
					{$LL.reauth_useAnotherAccount()}
				</button>
			</div>
		{/if}
	</Card>
{/if}

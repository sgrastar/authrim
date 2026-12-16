<script lang="ts">
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import { replaceState } from '$app/navigation';
	import AuthPageShell from '#lib/components/AuthPageShell.svelte';
	import ConsentView, { type ConsentScreenData } from '#lib/views/ConsentView.svelte';
	import CredentialConsentView from '#lib/views/CredentialConsentView.svelte';
	import { useLoginUIStores } from '#lib/stores/login-ui-context.js';
	import { LL } from '$i18n/i18n-svelte';
	import { API_BASE_URL, consentAPI, type ConsentSubmission } from '#lib/api/client.js';
	import { loginUiDisplayError, messageForCaughtError } from '#lib/errors/display-error.js';
	import { isValidRedirectUrl } from '#lib/utils/url-validation.js';
	import { keepOfferedChoices, releaseSelectedNames } from '#lib/consent-release.js';

	const { brandingStore } = useLoginUIStores();

	// ---------------------------------------------------------------------------
	// Types
	// ---------------------------------------------------------------------------

	// ---------------------------------------------------------------------------
	// State
	// ---------------------------------------------------------------------------
	let loading = $state(true);
	let allowLoading = $state(false);
	let denyLoading = $state(false);
	let consentData = $state<ConsentScreenData | null>(null);
	let error = $state('');
	// An identity credential's screen whose challenge or session is gone: nothing can be approved.
	let credentialBlocked = $state(false);
	let consentItemDecisions = $state<Record<string, 'granted' | 'denied'>>({});
	// The optional information items the user changed; an unset one starts from its default.
	let releaseChoices = $state<Record<string, boolean>>({});

	// The challenge this page is about: the URL's at first; a replacement the API hands out after
	// a document change takes over (page.url does not follow replaceState in this SvelteKit).
	let challengeId = $state<string | null>(page.url.searchParams.get('challenge_id'));

	// ---------------------------------------------------------------------------
	// Lifecycle
	// ---------------------------------------------------------------------------
	onMount(async () => {
		if (!challengeId) {
			error = $LL.error_invalid_request();
			loading = false;
			return;
		}
		await loadConsentData();
	});

	// ---------------------------------------------------------------------------
	// Data
	// ---------------------------------------------------------------------------
	async function loadConsentData() {
		if (!challengeId) return;

		try {
			const { data, error: apiError } = await consentAPI.getData(challengeId);
			if (apiError) {
				throw loginUiDisplayError($LL.error_server_error());
			}

			consentData = data as ConsentScreenData;
			credentialBlocked = false;
			// A reloaded screen (the documents changed) keeps what the person had already decided
			// about the items still offered; anything new starts from its default.
			releaseChoices = keepOfferedChoices(
				releaseChoices,
				consentData?.information_release?.items ?? []
			);
			// The decisions start over from what this answer shows: none left over from an earlier
			// challenge of this page (a replacement may carry different items, or none).
			const decisions: Record<string, 'granted' | 'denied'> = {};
			for (const item of consentData?.consent_items ?? []) {
				decisions[item.statement_id] =
					item.checkbox_mode === 'none' || item.checkbox_default_checked === true
						? 'granted'
						: 'denied';
			}
			consentItemDecisions = decisions;
			loading = false;
		} catch (err) {
			error = messageForCaughtError(err, $LL.error_unknown());
			loading = false;
		}
	}

	// ---------------------------------------------------------------------------
	// Handlers
	// ---------------------------------------------------------------------------
	/**
	 * An identity credential's answer that failed: a temporary failure can be tried again; any other
	 * (the challenge or the session expired, or no longer matches) ends this screen, and the user
	 * starts again from the wallet.
	 */
	function failCredentialAnswer(apiError: { error: string }) {
		if (apiError.error === 'temporarily_unavailable') {
			error = $LL.error_temporarily_unavailable();
			return;
		}
		credentialBlocked = true;
		error = $LL.error_authorizationRequestExpired();
	}

	async function handleAllow() {
		if (!consentData || allowLoading || denyLoading) return;
		allowLoading = true;

		try {
			const submitPayload: ConsentSubmission = {
				challenge_id: consentData.challenge_id,
				approved: true,
				acting_as_user_id: consentData.acting_as?.id
			};
			if (consentData.protocol === 'credential') {
				// Proof that the credential's values were shown on this screen.
				submitPayload.credential_presentation_key =
					consentData.credential_consent?.presentation_key;
			}
			// Echo the documents displayed, including optional items omitted from decisions.
			submitPayload.consent_item_versions = Object.fromEntries(
				(consentData.consent_items ?? []).map((item) => [
					item.statement_id,
					{ version_id: item.version_id, content_hash: item.content_hash ?? null }
				])
			);
			// The information release, for what was shown: the optional items kept checked.
			if (consentData.information_release) {
				submitPayload.release_selected = releaseSelectedNames(
					consentData.information_release,
					releaseChoices
				);
				submitPayload.release_presentation_key = consentData.information_release.presentation_key;
			}
			// Include consent item decisions if consent management is enabled
			if (consentData.consent_management_enabled && Object.keys(consentItemDecisions).length > 0) {
				submitPayload.consent_item_decisions = consentItemDecisions;
			}
			const { data, error: apiError } = await consentAPI.submit(submitPayload);

			if (apiError?.error === 'document_changed') {
				const replacement = apiError.error_details?.consent_challenge_id;
				if (typeof replacement === 'string' && replacement) {
					// The replacement challenge is read in place (the URL follows), so what the person
					// had decided about the items still offered is kept, as on a refresh.
					const updated = new URL(window.location.href);
					updated.searchParams.set('challenge_id', replacement);
					challengeId = replacement;
					try {
						await replaceState(updated, page.state);
					} catch {
						// The URL could not be changed in place: the page is loaded at the new one.
						window.location.replace(updated.toString());
						return;
					}
					error = '';
					await loadConsentData();
				} else if (apiError.error_details?.refresh_consent === true) {
					error = '';
					await loadConsentData();
				} else {
					consentData = null;
					error = $LL.error_authorizationRequestExpired();
				}
				return;
			}
			if (apiError && consentData.protocol === 'credential') {
				failCredentialAnswer(apiError);
				return;
			}
			if (apiError) {
				throw loginUiDisplayError($LL.error_server_error());
			}
			if (data?.redirect_url) {
				if (isValidRedirectUrl(data.redirect_url)) {
					window.location.href = data.redirect_url;
				} else {
					error = $LL.device_errorInvalidRedirect();
				}
			}
		} catch (err) {
			error = messageForCaughtError(err, $LL.error_unknown());
		} finally {
			allowLoading = false;
		}
	}

	async function handleDeny() {
		if (!consentData || allowLoading || denyLoading) return;
		denyLoading = true;

		try {
			const { data, error: apiError } = await consentAPI.submit({
				challenge_id: consentData.challenge_id,
				approved: false
			});

			if (apiError && consentData.protocol === 'credential') {
				failCredentialAnswer(apiError);
				return;
			}
			if (apiError) {
				throw loginUiDisplayError($LL.error_server_error());
			}
			if (data?.redirect_url) {
				if (isValidRedirectUrl(data.redirect_url)) {
					window.location.href = data.redirect_url;
				} else {
					error = $LL.device_errorInvalidRedirect();
				}
			}
		} catch (err) {
			error = messageForCaughtError(err, $LL.error_unknown());
		} finally {
			denyLoading = false;
		}
	}

	function handleSwitchAccount() {
		// Only preserve challenge_id to prevent parameter injection
		const cid = new URLSearchParams(window.location.search).get('challenge_id');
		const returnPath = cid ? `/consent?challenge_id=${encodeURIComponent(cid)}` : '/consent';
		const returnUrl = new URL(returnPath, window.location.origin).toString();
		window.location.href = `${API_BASE_URL}/logout?redirect_uri=${encodeURIComponent(returnUrl)}`;
	}
</script>

<svelte:head>
	<title
		>{consentData?.protocol === 'credential'
			? $LL.credentialConsent_title({ walletName: consentData.client.client_name })
			: $LL.consent_title({ clientName: consentData?.client.client_name || '' })} - {brandingStore.brandName ||
			$LL.app_title()}</title
	>
</svelte:head>

<AuthPageShell wide>
	{#if consentData?.protocol === 'credential'}
		<CredentialConsentView
			{loading}
			{error}
			{consentData}
			{allowLoading}
			{denyLoading}
			blocked={credentialBlocked}
			onAllow={handleAllow}
			onDeny={handleDeny}
		/>
	{:else}
		<ConsentView
			{loading}
			{error}
			{consentData}
			bind:consentItemDecisions
			bind:releaseChoices
			{allowLoading}
			{denyLoading}
			onSwitchAccount={handleSwitchAccount}
			onAllow={handleAllow}
			onDeny={handleDeny}
		/>
	{/if}
</AuthPageShell>

<script lang="ts">
	/**
	 * The consent page for an end user's identity credential, as the user sees it: which wallet it
	 * goes to, who issues it, and each detail that would be put in it. Nothing is hidden: a claim
	 * that will not be included says so (an email address only counts once it is verified). With a
	 * refusal there is nothing to approve and one way back to the wallet. The route owns the state
	 * and the requests; this component only draws what it is given and reports what the user does.
	 */
	import { Button, Card, Spinner } from '#lib/components/index.js';
	import { LL } from '$i18n/i18n-svelte';
	import type { ConsentScreenData } from './ConsentView.svelte';
	import { isCredentialClaimName, issuerDisplayName } from './credential-consent.js';

	type Props = {
		loading?: boolean;
		error?: string;
		consentData?: ConsentScreenData | null;
		allowLoading?: boolean;
		denyLoading?: boolean;
		/** The challenge or session is gone: nothing can be approved, the user restarts at the wallet. */
		blocked?: boolean;
		onAllow?: () => void;
		onDeny?: () => void;
	};

	let {
		loading = false,
		error = '',
		consentData = null,
		allowLoading = false,
		denyLoading = false,
		blocked = false,
		onAllow,
		onDeny
	}: Props = $props();

	const credential = $derived(consentData?.credential_consent ?? null);
	const refusal = $derived(credential?.refusal ?? null);

	function claimLabel(name: string): string {
		switch (name) {
			case 'given_name':
				return $LL.credentialConsent_claim_given_name();
			case 'family_name':
				return $LL.credentialConsent_claim_family_name();
			case 'email':
				return $LL.credentialConsent_claim_email();
			case 'birthdate':
				return $LL.credentialConsent_claim_birthdate();
			default:
				return name;
		}
	}

	function refusalText(reason: NonNullable<typeof refusal>): string {
		switch (reason) {
			case 'no_claims':
				return $LL.credentialConsent_refusal_no_claims();
			case 'not_eligible':
				return $LL.credentialConsent_refusal_not_eligible();
			case 'claims_changed':
				return $LL.credentialConsent_refusal_claims_changed();
			default:
				return $LL.credentialConsent_refusal_unavailable();
		}
	}
</script>

{#if loading}
	<Card class="text-center py-12">
		<Spinner size="xl" color="primary" class="mb-4" />
		<p style="color: var(--text-secondary);">{$LL.common_loading()}</p>
	</Card>
{:else if consentData && credential}
	<Card>
		<div class="text-center mb-6">
			<h2 class="auth-section-title credential-heading" style="text-align: center;">
				{$LL.credentialConsent_title({ walletName: credential.wallet_name })}
			</h2>
			{#if !refusal}
				<p class="auth-section-subtitle" style="text-align: center;">
					{$LL.credentialConsent_subtitle({ issuer: issuerDisplayName(credential.issuer) })}
				</p>
			{/if}
		</div>

		<div style="border-top: 1px solid var(--border); padding-top: 24px; margin-bottom: 24px;">
			{#if refusal}
				<p role="alert" data-testid="credential-refusal" style="color: var(--text-primary);">
					{refusalText(refusal)}
				</p>
			{:else}
				<dl class="credential-facts">
					<div class="credential-facts__row">
						<dt>{$LL.credentialConsent_issuer()}</dt>
						<dd data-testid="credential-issuer">{issuerDisplayName(credential.issuer)}</dd>
					</div>
					<div class="credential-facts__row">
						<dt>{$LL.credentialConsent_wallet()}</dt>
						<dd data-testid="credential-wallet">{credential.wallet_name}</dd>
					</div>
				</dl>

				<h3 class="text-sm font-medium mb-3" style="color: var(--text-primary);">
					{$LL.credentialConsent_claimsTitle()}
				</h3>
				<ul class="credential-claims" data-testid="credential-claims">
					{#each credential.claims.filter( (claim) => isCredentialClaimName(claim.name) ) as claim (claim.name)}
						<li
							class="credential-claims__row"
							data-claim={claim.name}
							data-included={claim.included ? 'true' : 'false'}
						>
							<span class="credential-claims__label">{claimLabel(claim.name)}</span>
							{#if claim.included && claim.value !== undefined}
								<span class="credential-claims__value">{claim.value}</span>
							{:else}
								<span class="credential-claims__value credential-claims__value--absent">
									{claim.name === 'email'
										? $LL.credentialConsent_emailNotIncluded()
										: $LL.credentialConsent_notIncluded()}
								</span>
							{/if}
						</li>
					{/each}
				</ul>

				<p class="text-xs mt-4" style="color: var(--text-secondary);">
					{$LL.credentialConsent_walletHolds()}
				</p>
				<p class="text-xs mt-2" style="color: var(--text-secondary);">
					{$LL.credentialConsent_validity({ days: credential.validity_days })}
				</p>
			{/if}

			<div class="auth-info-box mt-6">
				<p class="auth-info-box__label mb-2">{$LL.consent_userInfo()}</p>
				<div class="auth-user-info">
					<div class="auth-user-info__avatar-placeholder">
						<div class="i-ph-user h-5 w-5" style="color: var(--primary);"></div>
					</div>
					<div>
						{#if consentData.user.name}
							<p class="auth-user-info__name">{consentData.user.name}</p>
						{/if}
						<p class="auth-user-info__email">{consentData.user.email}</p>
					</div>
				</div>
			</div>
		</div>

		{#if error}
			<p role="alert" data-testid="credential-error" class="credential-error">{error}</p>
		{/if}

		<div class="auth-actions">
			{#if refusal}
				<Button variant="primary" class="flex-1" loading={denyLoading} onclick={onDeny}>
					{$LL.credentialConsent_back()}
				</Button>
			{:else}
				<Button
					variant="secondary"
					class="flex-1"
					loading={denyLoading}
					disabled={allowLoading}
					onclick={onDeny}
				>
					{$LL.credentialConsent_deny()}
				</Button>
				<Button
					variant="primary"
					class="flex-1"
					loading={allowLoading}
					disabled={denyLoading || blocked}
					onclick={onAllow}
				>
					{$LL.credentialConsent_allow()}
				</Button>
			{/if}
		</div>
	</Card>
{:else}
	<Card class="text-center py-12">
		<p style="color: var(--danger-fg, var(--danger));">{error || $LL.error_unknown()}</p>
	</Card>
{/if}

<style>
	.credential-error {
		margin: 0 0 16px;
		color: var(--danger-fg, var(--danger));
		font-size: 0.875rem;
	}

	.credential-heading {
		overflow-wrap: anywhere;
	}

	.credential-facts {
		margin: 0 0 20px;
		display: grid;
		gap: 4px;
	}

	.credential-facts__row {
		display: flex;
		flex-wrap: wrap;
		justify-content: space-between;
		gap: 4px 12px;
		font-size: 0.875rem;
	}

	.credential-facts__row dt {
		color: var(--text-secondary);
	}

	.credential-facts__row dd {
		margin: 0;
		font-weight: 500;
		color: var(--login-text-color, var(--text-primary));
		overflow-wrap: anywhere;
	}

	.credential-claims {
		margin: 0;
		padding: 0;
		list-style: none;
		display: grid;
		gap: 4px;
	}

	.credential-claims__row {
		display: flex;
		align-items: baseline;
		flex-wrap: wrap;
		justify-content: space-between;
		gap: 4px 12px;
		padding: 8px 10px;
		border-radius: var(--radius-sm, 8px);
		background: var(--bg-subtle);
	}

	.credential-claims__label {
		font-size: 0.875rem;
		font-weight: 500;
		color: var(--login-text-color, var(--text-primary));
	}

	.credential-claims__value {
		flex: 1 1 10rem;
		min-width: 0;
		font-size: 0.875rem;
		text-align: end;
		color: var(--text-primary);
		overflow-wrap: anywhere;
	}

	.credential-claims__value--absent {
		font-size: 0.75rem;
		font-style: italic;
		color: var(--text-muted);
	}
</style>

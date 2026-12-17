<script lang="ts">
	/**
	 * The middle of the lite consent page for an end user's identity credential: who issues it,
	 * where it goes, each detail that would be put in it (values as plain text), or the reason
	 * there is nothing to approve. The page owns the form and its buttons.
	 */
	interface Props {
		credential: {
			walletName: string;
			issuerName: string;
			refused: boolean;
			refusalText: string;
			claims: Array<{ name: string; included: boolean; label: string; shown: string }>;
			text: {
				issuer: string;
				wallet: string;
				claimsTitle: string;
				holds: string;
				validity: string;
			};
		};
	}

	let { credential }: Props = $props();
</script>

{#if credential.refused}
	<p role="alert" data-testid="credential-refusal">{credential.refusalText}</p>
{:else}
	<p class="muted">
		{credential.text.issuer}:
		<strong data-testid="credential-issuer">{credential.issuerName}</strong>
	</p>
	<p class="muted">
		{credential.text.wallet}:
		<strong data-testid="credential-wallet">{credential.walletName}</strong>
	</p>
	<h2>{credential.text.claimsTitle}</h2>
	<ul data-testid="credential-claims">
		{#each credential.claims as claim (claim.name)}
			<li data-claim={claim.name} data-included={claim.included ? 'true' : 'false'}>
				{claim.label}:
				{#if claim.included}<strong>{claim.shown}</strong>{:else}<span class="muted"
						>{claim.shown}</span
					>{/if}
			</li>
		{/each}
	</ul>
	<p class="muted">{credential.text.holds}</p>
	<p class="muted">{credential.text.validity}</p>
{/if}

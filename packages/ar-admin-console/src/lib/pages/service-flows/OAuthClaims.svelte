<script lang="ts">
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import TextRow from '#lib/ui/patterns/TextRow.svelte';
	import { PROFILE_CLAIMS } from './op-provider';

	/**
	 * Which field of an OAuth 2.0 provider's user info answer is the user ID, and which ones fill
	 * the profile. OpenID Connect providers are mapped with the mapping editor instead.
	 */
	interface Props {
		claims: Record<string, string>;
		/** The user ID field as saved: another one makes everyone a new person. */
		savedUserId: string;
	}

	let { claims = $bindable(), savedUserId }: Props = $props();

	/** The known ones first, then any other the provider was given (by the API or its template). */
	const rows = $derived([
		...PROFILE_CLAIMS,
		...Object.keys(claims).filter(
			(claim) => claim !== 'sub' && !PROFILE_CLAIMS.some((known) => known === claim)
		)
	]);
	const known = (claim: string) => PROFILE_CLAIMS.find((candidate) => candidate === claim);
</script>

<TextRow
	label={t('soc.f.subjectClaim')}
	required
	dir="ltr"
	hint={t('soc.f.subjectClaim.hint')}
	bind:value={claims.sub}
/>
{#if claims.sub.trim() && claims.sub.trim() !== savedUserId}
	<Callout tone="warning" live>{t('sf.oauth.userIdChanged')}</Callout>
{/if}
{#each rows as claim (claim)}
	{@const name = known(claim)}
	<TextRow
		label={name ? t(`sf.oauth.claim.${name}`) : claim}
		dir="ltr"
		placeholder={claim}
		bind:value={claims[claim]}
	/>
{/each}

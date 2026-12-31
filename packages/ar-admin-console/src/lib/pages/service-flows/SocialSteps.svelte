<script lang="ts">
	import { t } from '#lib/i18n/i18n.svelte.js';
	import {
		callbackUri,
		emptyProvider,
		newProviderProblems,
		SOCIAL_TEMPLATE_IDS,
		templateName,
		type NewProvider,
		type TemplateId
	} from '#lib/pages/authentication/social/social-model.js';
	import type { IconName } from '#lib/ui/icons/icons.js';
	import ChoiceCards from '#lib/ui/patterns/ChoiceCards.svelte';
	import Disclosure from '#lib/ui/patterns/Disclosure.svelte';
	import FieldRow from '#lib/ui/patterns/FieldRow.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import TextRow from '#lib/ui/patterns/TextRow.svelte';
	import ToggleRow from '#lib/ui/patterns/ToggleRow.svelte';
	import CopyButton from '#lib/ui/primitives/CopyButton.svelte';
	import SecretField from '#lib/ui/primitives/SecretField.svelte';
	import TextArea from '#lib/ui/primitives/TextArea.svelte';

	/**
	 * The steps of "Add service flow" for a social provider: which one, then what its template
	 * cannot start without, in the same rows as any other provider. It is created turned off; the
	 * rest is set in its service flow.
	 */
	interface Props {
		step: string;
		/** The provider being added; null until one is chosen. */
		form: NewProvider | null;
		/** Slugs and IDs in use, and the tenant's issuer; null while they are read. */
		context: { taken: readonly string[]; issuer: string } | null;
	}

	let { step, form = $bindable(), context }: Props = $props();

	/** Each provider's own mark; the generic one gets the plug of any other connection. */
	const ICONS: Record<TemplateId, IconName> = {
		google: 'googleLogo',
		microsoft: 'microsoftLogo',
		github: 'githubLogo',
		apple: 'appleLogo',
		linkedin: 'linkedinLogo',
		facebook: 'facebookLogo',
		twitter: 'xLogo',
		oauth2: 'plug'
	};
	const options = $derived(
		SOCIAL_TEMPLATE_IDS.map((id) => ({
			value: id,
			label: templateName(id) || t('soc.f.template.oauth2'),
			icon: ICONS[id]
		}))
	);
	/** Another provider chosen starts its form again: what one asks, another does not. */
	function choose(value: string) {
		if (!context || form?.template === value) return;
		form = emptyProvider(value as TemplateId, context.taken);
	}

	const problems = $derived(form && context ? newProviderProblems(form, context.taken) : {});
	/** Said under a field once something is in it: an empty one only keeps Save off. */
	function problem(key: keyof NewProvider): string | undefined {
		const found = problems[key];
		return found && found !== 'required' && form && String(form[key]).trim()
			? t(`soc.problem.${found}`)
			: undefined;
	}
	const redirect = $derived(form && context ? callbackUri(context.issuer, form.slug.trim()) : '');
</script>

{#if !context}
	<LoadingState label={t('common.loading')} />
{:else if step === 'social-provider'}
	<ChoiceCards
		label={t('sf.wizard.socialProviderLabel')}
		hideLabel
		columns={3}
		value={form?.template ?? ''}
		onchange={choose}
		{options}
	/>
{:else if step === 'social-details' && form}
	<TextRow
		label={t('sf.row.name')}
		required
		hint={t('sf.in.nameHint')}
		maxlength={80}
		bind:value={form.name}
	/>
	<TextRow
		label={t('soc.f.slug')}
		required
		dir="ltr"
		autocomplete="off"
		hint={t('soc.f.slug.hint')}
		maxlength={64}
		error={problem('slug')}
		bind:value={form.slug}
	/>
	<FieldRow label={t('soc.f.redirect')} align="text" plain>
		<div class="redirect">
			{#if redirect}
				<div class="redirect__row">
					<code dir="ltr">{redirect}</code>
					<CopyButton text={redirect} label={t('soc.f.redirect')} variant="icon" />
				</div>
			{/if}
			{#if !context.issuer}
				<p>{t('soc.f.redirect.unknown')}</p>
			{:else if redirect}
				<p>{t('soc.f.redirect.hint')}</p>
			{/if}
		</div>
	</FieldRow>
	{#if form.template === 'microsoft'}
		<TextRow
			label={t('soc.f.directory')}
			required
			dir="ltr"
			hint={t('soc.f.directory.hint')}
			bind:value={form.directory}
		/>
	{/if}
	{#if form.template === 'oauth2'}
		<TextRow
			label={t('soc.f.authorizationEndpoint')}
			type="url"
			required
			dir="ltr"
			error={problem('authorizationEndpoint')}
			bind:value={form.authorizationEndpoint}
		/>
		<TextRow
			label={t('soc.f.tokenEndpoint')}
			type="url"
			required
			dir="ltr"
			error={problem('tokenEndpoint')}
			bind:value={form.tokenEndpoint}
		/>
		<TextRow
			label={t('soc.f.userinfoEndpoint')}
			type="url"
			required
			dir="ltr"
			error={problem('userinfoEndpoint')}
			bind:value={form.userinfoEndpoint}
		/>
		<TextRow
			label={t('soc.f.subjectClaim')}
			required
			dir="ltr"
			hint={t('soc.f.subjectClaim.hint')}
			bind:value={form.subjectClaim}
		/>
	{/if}
	<TextRow
		label={t('sf.row.clientId')}
		required
		dir="ltr"
		autocomplete="off"
		hint={t('sf.in.clientIdHint')}
		bind:value={form.clientId}
	/>
	{#if form.template === 'apple'}
		<TextRow
			label={t('soc.f.teamId')}
			required
			dir="ltr"
			error={problem('teamId')}
			bind:value={form.teamId}
		/>
		<TextRow
			label={t('soc.f.keyId')}
			required
			dir="ltr"
			error={problem('keyId')}
			bind:value={form.keyId}
		/>
		<TextArea
			label={t('soc.f.privateKey')}
			required
			mono
			dir="ltr"
			rows={4}
			autocomplete="off"
			spellcheck={false}
			bind:value={form.privateKey}
		/>
	{:else}
		<FieldRow label={t('sf.in.clientSecret')} required plain>
			<SecretField
				label={t('sf.in.clientSecret')}
				mode="enter"
				required
				hideLabel
				bind:value={form.clientSecret}
			/>
		</FieldRow>
	{/if}
	<TextRow
		label={t('sf.row.scopes')}
		dir="ltr"
		required={form.template === 'oauth2'}
		hint={t('soc.f.scopes.hint')}
		bind:value={form.scopes}
	/>
	<Disclosure title={t('sf.live.accountOptions')}>
		<ToggleRow
			label={t('soc.f.autoLink')}
			description={t('soc.f.autoLink.desc')}
			bind:checked={form.autoLinkEmail}
		/>
		<ToggleRow
			label={t('soc.f.jit')}
			description={t('soc.f.jit.desc')}
			bind:checked={form.jitProvisioning}
		/>
		<ToggleRow
			label={t('soc.f.verified')}
			description={t('soc.f.verified.desc')}
			bind:checked={form.requireEmailVerified}
		/>
	</Disclosure>
{/if}

<style>
	.redirect {
		display: grid;
		gap: 5px;
	}

	.redirect__row {
		display: flex;
		align-items: center;
		gap: 8px;
	}

	.redirect code {
		min-width: 0;
		overflow-wrap: anywhere;
		font-family: var(--font-mono);
		font-size: var(--fs-small);
	}

	.redirect p {
		margin: 0;
		color: var(--text-muted);
		font-size: var(--fs-caption);
	}
</style>

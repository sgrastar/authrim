<script lang="ts">
	import { StepUpCancelledError } from '#lib/api/admin-step-up.js';
	import { ApiError } from '#lib/api/api-error.js';
	import type { ExternalProvidersClient } from '#lib/api/external-providers.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import FormDialog from '#lib/ui/patterns/FormDialog.svelte';
	import ToggleRow from '#lib/ui/patterns/ToggleRow.svelte';
	import CopyButton from '#lib/ui/primitives/CopyButton.svelte';
	import Link from '#lib/ui/primitives/Link.svelte';
	import SecretField from '#lib/ui/primitives/SecretField.svelte';
	import Select from '#lib/ui/primitives/Select.svelte';
	import TextArea from '#lib/ui/primitives/TextArea.svelte';
	import TextField from '#lib/ui/primitives/TextField.svelte';
	import {
		BRAND_NAMES,
		callbackUri,
		createInput,
		emptyProvider,
		newProviderProblems,
		type Problems,
		type TemplateId
	} from './social-model';

	/**
	 * Adds a social provider from a template, turned off. Opened from the social connections page
	 * and from "Add service flow", which both go on to the provider's service flow.
	 */
	interface Props {
		open: boolean;
		client: Pick<ExternalProvidersClient, 'create'>;
		/** Slugs and IDs in use: a callback address belongs to one provider. */
		taken: readonly string[];
		/** The tenant's issuer; empty when it could not be read. */
		issuer: string;
		/** Where other OpenID Connect providers are added; left out where that is the page behind. */
		serviceFlowsHref?: string;
		onadded: (provider: { id: string; name: string }) => void;
		oncancel: () => void;
	}

	let { open, client, taken, issuer, serviceFlowsHref, onadded, oncancel }: Props = $props();

	let form = $state(emptyProvider('google', []));
	let problems = $state<Problems>({});
	let error = $state('');
	let busy = $state(false);
	let wasOpen = false;

	// A fresh form each time the dialog opens.
	$effect.pre(() => {
		if (open && !wasOpen) choose('google');
		wasOpen = open;
	});

	function choose(template: TemplateId) {
		form = emptyProvider(template, taken);
		problems = {};
		error = '';
	}

	const options = $derived([
		...(['google', 'microsoft', 'github', 'apple', 'linkedin', 'facebook', 'twitter'] as const).map(
			(id) => ({ value: id, label: BRAND_NAMES[id] })
		),
		{ value: 'oauth2', label: t('soc.f.template.oauth2') },
		...(serviceFlowsHref ? [{ value: 'oidc', label: t('soc.f.template.oidc') }] : [])
	]);
	const redirect = $derived(callbackUri(issuer, form.slug.trim()));
	const problem = (key: keyof Problems) => {
		const found = problems[key];
		return found ? t(`soc.problem.${found}`) : undefined;
	};

	async function submit() {
		if (busy || form.template === 'oidc') return;
		problems = newProviderProblems(form, taken);
		error = '';
		if (Object.keys(problems).length) return;
		busy = true;
		try {
			const input = createInput($state.snapshot(form));
			const { id } = await client.create(input);
			onadded({ id, name: input.name });
		} catch (failure) {
			// Never echo an API error: it could contain a credential that was sent.
			error = t(
				failure instanceof StepUpCancelledError
					? 'settings.stepUpCancelled'
					: failure instanceof ApiError && failure.forbidden
						? 'soc.error.forbidden'
						: 'soc.error.change'
			);
		} finally {
			busy = false;
		}
	}
</script>

<FormDialog
	{open}
	size="wide"
	title={t('soc.new.title')}
	submitLabel={t('soc.new.submit')}
	{busy}
	{error}
	submitDisabled={form.template === 'oidc'}
	onsubmit={submit}
	{oncancel}
>
	<Select
		label={t('soc.f.template')}
		{options}
		value={form.template}
		onchange={(value) => choose(value as TemplateId)}
	/>
	{#if form.template === 'oidc' && serviceFlowsHref}
		<Callout tone="info">
			{t('soc.new.oidc')}
			<Link href={serviceFlowsHref}>{t('soc.serviceFlows')}</Link>
		</Callout>
	{:else}
		<TextField
			label={t('soc.f.name')}
			required
			bind:value={form.name}
			error={problem('name')}
			maxlength={80}
		/>
		<TextField
			label={t('soc.f.slug')}
			required
			dir="ltr"
			autocomplete="off"
			hint={t('soc.f.slug.hint')}
			bind:value={form.slug}
			error={problem('slug')}
			maxlength={64}
		/>
		<div class="redirect">
			<p class="redirect__label">{t('soc.f.redirect')}</p>
			{#if !issuer}
				<p class="redirect__hint">{t('soc.f.redirect.unknown')}</p>
			{:else if redirect}
				<div class="redirect__row">
					<code dir="ltr">{redirect}</code>
					<CopyButton text={redirect} label={t('soc.f.redirect')} variant="icon" />
				</div>
				<p class="redirect__hint">{t('soc.f.redirect.hint')}</p>
			{/if}
		</div>
		{#if form.template === 'microsoft'}
			<TextField
				label={t('soc.f.directory')}
				required
				dir="ltr"
				hint={t('soc.f.directory.hint')}
				bind:value={form.directory}
				error={problem('directory')}
			/>
		{/if}
		{#if form.template === 'oauth2'}
			<TextField
				label={t('soc.f.authorizationEndpoint')}
				type="url"
				required
				bind:value={form.authorizationEndpoint}
				error={problem('authorizationEndpoint')}
			/>
			<TextField
				label={t('soc.f.tokenEndpoint')}
				type="url"
				required
				bind:value={form.tokenEndpoint}
				error={problem('tokenEndpoint')}
			/>
			<TextField
				label={t('soc.f.userinfoEndpoint')}
				type="url"
				required
				bind:value={form.userinfoEndpoint}
				error={problem('userinfoEndpoint')}
			/>
			<TextField
				label={t('soc.f.subjectClaim')}
				required
				dir="ltr"
				hint={t('soc.f.subjectClaim.hint')}
				bind:value={form.subjectClaim}
				error={problem('subjectClaim')}
			/>
		{/if}
		<TextField
			label={t('soc.f.clientId')}
			required
			dir="ltr"
			autocomplete="off"
			bind:value={form.clientId}
			error={problem('clientId')}
		/>
		{#if form.template === 'apple'}
			<TextField
				label={t('soc.f.teamId')}
				required
				dir="ltr"
				bind:value={form.teamId}
				error={problem('teamId')}
			/>
			<TextField
				label={t('soc.f.keyId')}
				required
				dir="ltr"
				bind:value={form.keyId}
				error={problem('keyId')}
			/>
			<TextArea
				label={t('soc.f.privateKey')}
				required
				mono
				dir="ltr"
				autocomplete="off"
				spellcheck={false}
				bind:value={form.privateKey}
				error={problem('privateKey')}
			/>
		{:else}
			<SecretField
				label={t('soc.f.secret')}
				required
				bind:value={form.clientSecret}
				error={problem('clientSecret')}
			/>
		{/if}
		<TextField
			label={t('soc.f.scopes')}
			dir="ltr"
			required={form.template === 'oauth2'}
			hint={t('soc.f.scopes.hint')}
			bind:value={form.scopes}
			error={problem('scopes')}
		/>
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
	{/if}
</FormDialog>

<style>
	.redirect {
		display: grid;
		gap: 5px;
	}

	.redirect p {
		margin: 0;
	}

	.redirect__label {
		font-size: var(--fs-label);
		font-weight: var(--fw-semibold);
		color: var(--text-secondary);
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

	.redirect__hint {
		color: var(--text-muted);
		font-size: var(--fs-caption);
	}
</style>

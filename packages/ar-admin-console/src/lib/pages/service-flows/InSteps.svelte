<script lang="ts">
	import { untrack } from 'svelte';
	import type { SamlMetadataClient } from '#lib/api/saml-providers.js';
	import type { OidcDiscovery } from '#lib/api/external-providers.js';
	import Disclosure from '#lib/ui/patterns/Disclosure.svelte';
	import TextArea from '#lib/ui/primitives/TextArea.svelte';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import ChoiceCards from '#lib/ui/patterns/ChoiceCards.svelte';
	import FieldRow from '#lib/ui/patterns/FieldRow.svelte';
	import DetailItem from '#lib/ui/patterns/DetailItem.svelte';
	import DetailList from '#lib/ui/patterns/DetailList.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import SecretField from '#lib/ui/primitives/SecretField.svelte';
	import SelectRow from '#lib/ui/patterns/SelectRow.svelte';
	import TextRow from '#lib/ui/patterns/TextRow.svelte';
	import ToggleRow from '#lib/ui/patterns/ToggleRow.svelte';
	import ConnectionTest from './ConnectionTest.svelte';
	import {
		entityIdProblem,
		httpsUrlProblem,
		type IdpForm,
		type LinkRule,
		type OpForm
	} from './connection-model';
	import type { OpSettings } from './connection-settings';
	import { isAppleId } from '#lib/pages/authentication/social/social-model.js';
	import MetadataImport from './MetadataImport.svelte';
	import OurDetails from './OurDetails.svelte';

	/**
	 * The parts of a provider that Authrim signs people in through: an OpenID Connect provider
	 * (OP) or a SAML identity provider (IdP). Authrim is the relying party here, so what it gives
	 * the provider is a callback address or its own SAML details, and what it takes back are
	 * attributes. Dummy copy and dummy results.
	 */
	interface Props {
		step: string;
		live?: boolean;
		editing?: boolean;
		previewMetadata?: SamlMetadataClient['preview'];
		hasSecret?: boolean;
		discovering?: boolean;
		discoverOidc?: (issuer: string, signal?: AbortSignal) => Promise<OidcDiscovery>;
		op: OpForm;
		idp: IdpForm;
		/** What the test runs against (see `testBasis`). */
		basis?: string;
		/** The provider's connection settings: matching by email says whose "verified" counts. */
		opSettings?: OpSettings;
	}

	let {
		step,
		live = false,
		editing = false,
		previewMetadata,
		hasSecret = false,
		discovering = $bindable(false),
		discoverOidc,
		op = $bindable(),
		idp = $bindable(),
		basis,
		opSettings = $bindable()
	}: Props = $props();

	let discoveryError = $state('');
	let controller: AbortController | undefined;

	/** Which read is the current one: a read for an issuer that has since changed is dropped. */
	let reads = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	async function discover() {
		if (discovering) return;
		const read = ++reads;
		const issuer = op.issuer;
		discovering = true;
		clearTimeout(timer);
		discoveryError = '';
		if (live) {
			op.discovered = false;
			op.discovery = undefined;
			controller?.abort();
			controller = new AbortController();
			try {
				if (!discoverOidc) throw new Error(t('sf.create.unavailable'));
				const result = await discoverOidc(issuer.trim(), controller.signal);
				if (read !== reads || op.issuer !== issuer) return;
				if (result.issuer !== issuer.trim()) throw new Error(t('sf.live.issuerMismatch'));
				op.discovery = result;
				op.discovered = true;
			} catch (error) {
				if (read === reads && op.issuer === issuer)
					discoveryError = error instanceof Error ? error.message : t('sf.live.discoveryFailed');
			} finally {
				if (read === reads) discovering = false;
			}
			return;
		}
		timer = setTimeout(() => {
			if (read !== reads || op.issuer !== issuer) return;
			op.discovered = true;
			discovering = false;
		}, 500);
	}

	// Moving the issuer means the configuration read before no longer applies. It runs on a
	// change, not when the step is built again.
	let lastIssuer = op.issuer;
	$effect(() => {
		const issuer = op.issuer;
		if (issuer === lastIssuer) return;
		lastIssuer = issuer;
		// Whatever was being read belongs to the old issuer.
		reads++;
		clearTimeout(timer);
		controller?.abort();
		discoveryError = '';
		op.discovery = undefined;
		discovering = false;
		op.discovered = false;
	});

	// A read that is still waiting when this goes away is dropped with it.
	$effect(() => () => {
		reads++;
		controller?.abort();
		clearTimeout(timer);
	});

	// The test passed for this provider and these credentials: others need a new one.
	let lastCredentials = untrack(() => credentials());
	function credentials() {
		return [op.issuer, op.clientId, op.clientSecret].join('|');
	}
	$effect(() => {
		const now = credentials();
		if (now === lastCredentials) return;
		lastCredentials = now;
		op.tested = false;
	});

	// Built when shown, so a change of language reaches every label.
	const linkOptions = $derived([
		{
			value: 'verified-email',
			label: t('sf.link.option.verified-email'),
			description: t('sf.link.option.verified-email.desc')
		},
		{
			value: 'manual',
			label: t('sf.link.option.manual'),
			description: t('sf.link.option.manual.desc')
		}
	]);

	const opOurs = $derived([
		{
			label: t('sf.ours.redirectUri'),
			value: 'https://acme.authrim.example/callback/acme-directory'
		},
		{ label: t('sf.ours.signOutRedirectUri'), value: 'https://acme.authrim.example/signed-out' }
	]);
	const idpOurs = $derived([
		{ label: t('sf.row.entityId'), value: 'https://acme.authrim.example/saml/sp' },
		{ label: t('sf.ours.acsUrl'), value: 'https://acme.authrim.example/saml/sp/acs' },
		{ label: t('sf.ours.metadataUrl'), value: 'https://acme.authrim.example/saml/sp/metadata' },
		{ label: t('sf.ours.signingCert'), value: 'SHA-256 B4:12:7E:90:3C:AA:51:0F …' }
	]);
	const attributeOptions = $derived([
		{ value: 'minimal', label: t('sf.in.attrs.minimal') },
		{ value: 'standard', label: t('sf.in.attrs.standard') },
		{ value: 'custom', label: t('sf.in.attrs.custom') }
	]);
</script>

{#snippet matching(value: LinkRule, change: (rule: LinkRule) => void)}
	<p class="lead">{t('sf.link.lead')}</p>
	<ChoiceCards
		label={t('sf.link.label')}
		columns={2}
		{value}
		onchange={(rule) => change(rule as LinkRule)}
		options={linkOptions}
	/>
{/snippet}

{#if step === 'op-details'}
	<TextRow
		label={t('sf.row.name')}
		required={live}
		hint={t('sf.in.nameHint')}
		placeholder="Acme Directory"
		bind:value={op.name}
	/>
	{#if op.protocol === 'oauth2'}
		<TextRow
			label={t('cs.row.authorizationEndpoint')}
			required
			dir="ltr"
			error={op.authorizationEndpoint ? httpsUrlProblem(op.authorizationEndpoint) : undefined}
			bind:value={op.authorizationEndpoint}
		/>
		<TextRow
			label={t('cs.row.tokenEndpoint')}
			required
			dir="ltr"
			error={op.tokenEndpoint ? httpsUrlProblem(op.tokenEndpoint) : undefined}
			bind:value={op.tokenEndpoint}
		/>
		<TextRow
			label={t('cs.row.userinfoEndpoint')}
			required
			dir="ltr"
			error={op.userinfoEndpoint ? httpsUrlProblem(op.userinfoEndpoint) : undefined}
			bind:value={op.userinfoEndpoint}
		/>
	{:else}
		<TextRow
			label={t('sf.in.issuer')}
			required={live}
			placeholder="https://login.provider.example"
			hint={t('sf.in.issuerHint')}
			error={op.issuer ? httpsUrlProblem(op.issuer) : undefined}
			bind:value={op.issuer}
		/>
		<div>
			<Button
				variant="secondary"
				disabled={discovering || !op.issuer || !!httpsUrlProblem(op.issuer)}
				loading={discovering}
				onclick={discover}>{t('sf.in.readConfig')}</Button
			>
		</div>
		{#if discoveryError}<Callout tone="danger" live>{discoveryError}</Callout>{/if}
		{#if op.discovered && (!live || op.discovery)}
			<Callout tone="info" title={t('sf.import.found')}>
				<DetailList columns={1} size="sm">
					<DetailItem label={t('sf.ours.authorizeUrl')}
						>{live ? op.discovery?.authorization_endpoint : `${op.issuer}/authorize`}</DetailItem
					>
					<DetailItem label={t('sf.ours.tokenUrl')}
						>{live ? op.discovery?.token_endpoint : `${op.issuer}/token`}</DetailItem
					>
					<DetailItem label={t('sf.ours.keys')}
						>{live ? op.discovery?.jwks_uri : `${op.issuer}/jwks`}</DetailItem
					>
				</DetailList>
			</Callout>
		{/if}
	{/if}
	<TextRow
		required={live}
		label={t('sf.row.clientId')}
		hint={t('sf.in.clientIdHint')}
		bind:value={op.clientId}
	/>
	{#if op.signingKey}
		<TextRow
			label={t('soc.f.teamId')}
			required
			dir="ltr"
			error={op.teamId && !isAppleId(op.teamId) ? t('soc.problem.appleId') : undefined}
			bind:value={op.teamId}
		/>
		<TextRow
			label={t('soc.f.keyId')}
			required
			dir="ltr"
			error={op.keyId && !isAppleId(op.keyId) ? t('soc.problem.appleId') : undefined}
			bind:value={op.keyId}
		/>
		<TextArea
			label={t('soc.f.privateKey')}
			required={op.signingKey === 'missing'}
			mono
			dir="ltr"
			rows={4}
			autocomplete="off"
			spellcheck={false}
			hint={op.signingKey === 'stored' ? t('soc.f.privateKey.stored') : undefined}
			bind:value={op.privateKey}
		/>
	{:else}
		<FieldRow label={t('sf.in.clientSecret')} plain>
			<SecretField
				label={t('sf.in.clientSecret')}
				mode="enter"
				stored={live && hasSecret}
				required={live && !hasSecret}
				hideLabel
				bind:value={op.clientSecret}
			/>
		</FieldRow>
	{/if}
	{#if live}
		<Disclosure title={t('sf.live.accountOptions')}>
			<TextRow label={t('sf.row.scopes')} required bind:value={op.scopes} />
			<SelectRow
				label={t('sf.link.label')}
				value={op.link}
				onchange={(value) => {
					if (value === 'manual' || value === 'verified-email') op.link = value;
				}}
				options={linkOptions}
			/>
			<ToggleRow label={t('sf.live.requireVerified')} bind:checked={op.requireEmailVerified} />
			<ToggleRow
				label={t('cs.row.trustEmail')}
				description={t('cs.desc.trustEmail')}
				bind:checked={op.trustEmail}
			/>
			{#if op.trustEmail}<Callout tone="warning">{t('sf.link.trustWarn')}</Callout>{/if}
			<ToggleRow
				label={t('cs.row.jit')}
				description={t('cs.desc.jit')}
				bind:checked={op.jitProvisioning}
			/>
		</Disclosure>
	{/if}
{:else if step === 'op-share'}
	<OurDetails items={opOurs} partner="provider" />
{:else if step === 'op-attrs'}
	<SelectRow
		label={t('sf.in.attrsLabel')}
		value={op.attributePreset}
		onchange={(value) => (op.attributePreset = value)}
		hint={t('sf.in.attrsHint.op')}
		options={attributeOptions}
	/>
{:else if step === 'op-link'}
	{@render matching(op.link, (rule) => (op.link = rule))}
	{#if op.link === 'verified-email' && opSettings}
		<!-- Whose word "verified" is: only here, where it decides which account someone reaches. -->
		<ToggleRow
			label={t('cs.row.trustEmail')}
			description={t('cs.desc.trustEmail')}
			bind:checked={opSettings.trustEmail}
		/>
		{#if opSettings.trustEmail}
			<Callout tone="warning" live>{t('sf.link.trustWarn')}</Callout>
		{/if}
	{/if}
{:else if step === 'op-test'}
	<ConnectionTest
		lead={t('sf.in.testLead')}
		checks={[t('sf.op.check.config'), t('sf.op.check.answered'), t('sf.op.check.token')]}
		{basis}
		bind:tested={op.tested}
	/>
{:else if step === 'idp-import' && live}
	<TextRow label={t('sf.row.name')} required bind:value={idp.name} />
	{#if editing}
		<TextRow
			label={t('sf.row.entityId')}
			error={idp.entityId ? entityIdProblem(idp.entityId) : undefined}
			bind:value={idp.entityId}
		/>
		<TextRow
			label={t('sf.ours.ssoUrl')}
			error={idp.acsUrl ? httpsUrlProblem(idp.acsUrl) : undefined}
			bind:value={idp.acsUrl}
		/>
	{:else}
		<MetadataImport bind:form={idp} partner="provider" live preview={previewMetadata} />
	{/if}
	{#if editing || idp.importMode === 'manual'}<TextArea
			label={t('sf.ours.signingCert')}
			required
			mono
			bind:value={idp.certificate}
		/>{/if}
{:else if step === 'idp-import'}
	<TextRow
		label={t('sf.row.name')}
		hint={t('sf.in.nameHint')}
		placeholder="Corporate sign-in"
		bind:value={idp.name}
	/>
	<MetadataImport bind:form={idp} partner="provider" />
{:else if step === 'idp-share'}
	<OurDetails items={idpOurs} partner="provider" download />
{:else if step === 'idp-attrs'}
	<SelectRow
		label={t('sf.in.attrsLabel')}
		value={idp.attributePreset}
		onchange={(value) => (idp.attributePreset = value)}
		hint={t('sf.in.attrsHint.idp')}
		options={attributeOptions}
	/>
{:else if step === 'idp-link'}
	{@render matching(idp.link, (rule) => (idp.link = rule))}
	{#if idp.link === 'verified-email'}
		<p class="lead">{t('sf.link.idpSource')}</p>
	{/if}
{:else if step === 'idp-test'}
	<ConnectionTest
		lead={t('sf.in.testLead')}
		checks={[t('sf.test.metadataRead'), t('sf.idp.check.response'), t('sf.idp.check.matched')]}
		note={t('sf.idp.certNote', { days: 12 })}
		{basis}
		bind:tested={idp.tested}
	/>
{/if}

<style>
	.lead {
		margin: 0;
		color: var(--text-secondary);
	}
</style>

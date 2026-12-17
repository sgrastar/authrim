<script module lang="ts">
	import type {
		ConsentInformationRelease as ReleaseData,
		ConsentInformationReleaseItem as ReleaseItem
	} from '#lib/api/client.js';

	import type { CredentialConsentData } from './credential-consent.js';

	export type {
		ConsentInformationRelease,
		ConsentInformationReleaseItem
	} from '#lib/api/client.js';

	export interface ConsentScopeInfo {
		name: string;
		title: string;
		description: string;
		required: boolean;
	}

	export interface ConsentClientInfo {
		client_id: string;
		client_name: string;
		logo_uri?: string;
		client_uri?: string;
		policy_uri?: string;
		tos_uri?: string;
		is_trusted?: boolean;
	}

	export interface ConsentUserInfo {
		id: string;
		email: string;
		name?: string;
		picture?: string;
	}

	export interface ConsentActingAsInfo {
		id: string;
		name?: string;
		email: string;
		relationship_type: string;
		permission_level: string;
	}

	export interface ConsentFeatureFlags {
		acting_as_enabled: boolean;
		show_roles: boolean;
	}

	export interface ConsentScreenItem {
		statement_id: string;
		slug: string;
		category: string;
		legal_basis: string;
		title: string;
		description: string;
		processing_purpose?: string;
		withdrawal_impact?: string;
		document_url?: string;
		inline_content?: string;
		version: string;
		version_id: string;
		content_hash?: string | null;
		is_required: boolean;
		enforcement: string;
		current_status?: string;
		current_version?: string;
		needs_version_upgrade: boolean;
		show_deletion_link: boolean;
		deletion_url?: string;
		checkbox_mode?: 'none' | 'required' | 'optional';
		checkbox_default_checked?: boolean;
		display_order: number;
	}

	export interface ConsentScreenData {
		challenge_id: string;
		client: ConsentClientInfo;
		scopes: ConsentScopeInfo[];
		user: ConsentUserInfo;
		roles: string[];
		acting_as: ConsentActingAsInfo | null;
		features: ConsentFeatureFlags;
		consent_items?: ConsentScreenItem[];
		consent_management_enabled?: boolean;
		consent_language?: string;
		/** The information the app would be given, for the user to approve (optional items). */
		information_release?: ReleaseData;
		/** A SAML SP's screen has no scopes; absent: OIDC. */
		protocol?: 'oidc' | 'saml' | 'credential';
		/** An identity credential's screen (`protocol: 'credential'`): see CredentialConsentView. */
		credential_consent?: CredentialConsentData;
	}
</script>

<script lang="ts">
	/**
	 * The consent page, as the user sees it. The route owns the state and the requests; this
	 * component only draws what it is given and reports what the user does.
	 */
	import { Button, Card, Spinner } from '#lib/components/index.js';
	import { LL } from '$i18n/i18n-svelte';
	import { isValidImageUrl, isValidLinkUrl } from '#lib/utils/url-validation.js';
	import SanitizedHtml from '#lib/components/SanitizedHtml.svelte';
	import { sanitizeRuntimeConsentHtml } from '#lib/consent/runtime-consent-html.js';
	import {
		formatReleaseValue,
		releaseItemLabel,
		releaseDefaultChecked
	} from '#lib/consent-release.js';

	type Props = {
		loading?: boolean;
		error?: string;
		consentData?: ConsentScreenData | null;
		consentItemDecisions?: Record<string, 'granted' | 'denied'>;
		/** Optional information items by claim name: true while kept checked (unset = its default). */
		releaseChoices?: Record<string, boolean>;
		allowLoading?: boolean;
		denyLoading?: boolean;
		onSwitchAccount?: () => void;
		onAllow?: () => void;
		onDeny?: () => void;
	};

	let {
		loading = false,
		error = '',
		consentData = null,
		consentItemDecisions = $bindable({}),
		releaseChoices = $bindable({}),
		allowLoading = false,
		denyLoading = false,
		onSwitchAccount,
		onAllow,
		onDeny
	}: Props = $props();

	const hasBlockingConsentItems = $derived(
		Boolean(
			consentData?.consent_management_enabled &&
			consentData.consent_items?.some(
				(item) =>
					item.is_required &&
					item.enforcement === 'block' &&
					consentItemDecisions[item.statement_id] !== 'granted'
			)
		)
	);

	function getScopeLabel(scope: string): string {
		const scopeLabels: Record<string, string> = {
			openid: $LL.consent_scope_openid(),
			profile: $LL.consent_scope_profile(),
			email: $LL.consent_scope_email(),
			phone: $LL.consent_scope_phone(),
			address: $LL.consent_scope_address(),
			offline_access: $LL.consent_scope_offline_access()
		};
		return scopeLabels[scope] || scope;
	}

	const release = $derived(consentData?.information_release);
	const requiredRelease = $derived(release?.items.filter((item) => item.required) ?? []);
	const optionalRelease = $derived(release?.items.filter((item) => !item.required) ?? []);

	function releaseValue(item: ReleaseItem): string | null {
		if (!release?.show_values) return null;
		if (item.deferred) return $LL.consent_release_deferred();
		return formatReleaseValue(item.value);
	}

	/** A click on the row's empty space (not on the box or the label, which the browser toggles itself) flips an optional item. */
	function toggleReleaseRow(event: MouseEvent, item: ReleaseItem): void {
		const target = event.target as HTMLElement | null;
		if (target?.closest('input, label')) return;
		releaseChoices[item.name] = !(releaseChoices[item.name] ?? releaseDefaultChecked(item));
	}

	function getActingAsDisplayName(actingAs: ConsentActingAsInfo): string {
		return actingAs.name || actingAs.email;
	}
</script>

{#if loading}
	<!-- Loading State -->
	<Card class="text-center py-12">
		<Spinner size="xl" color="primary" class="mb-4" />
		<p style="color: var(--text-secondary);">{$LL.common_loading()}</p>
	</Card>
{:else if consentData}
	<!-- Consent Screen -->
	<Card>
		<!-- Client Logo and Name -->
		<div class="text-center mb-6">
			{#if consentData.client.logo_uri && isValidImageUrl(consentData.client.logo_uri)}
				<img
					src={consentData.client.logo_uri}
					alt={consentData.client.client_name}
					class="h-16 w-16 mx-auto mb-4 rounded-lg"
				/>
			{/if}

			<h2 class="auth-section-title consent-heading" style="text-align: center;">
				{$LL.consent_title({ clientName: consentData.client.client_name })}
			</h2>

			<p class="auth-section-subtitle" style="text-align: center;">
				{$LL.consent_subtitle()}
			</p>

			<!-- A SAML SP is named by its metadata; its entityID (a URL) is what proves which one. -->
			{#if consentData.protocol === 'saml' && consentData.client.client_id !== consentData.client.client_name}
				<p class="consent-entity-id" data-testid="consent-entity-id">
					{consentData.client.client_id}
				</p>
			{/if}

			{#if consentData.client.is_trusted}
				<div class="mt-2">
					<span class="auth-badge--trusted">
						<span class="i-ph-shield-check h-3 w-3"></span>
						{$LL.consent_trustedClient()}
					</span>
				</div>
			{/if}

			{#if consentData.client.client_uri && isValidLinkUrl(consentData.client.client_uri)}
				<a
					href={consentData.client.client_uri}
					target="_blank"
					rel="noopener noreferrer"
					class="inline-flex items-center gap-1 text-sm mt-2"
					style="color: var(--primary);"
				>
					{consentData.client.client_uri}
					<span class="i-ph-arrow-square-out h-3 w-3"></span>
				</a>
			{/if}
		</div>

		<!-- Acting-As Warning Banner -->
		{#if consentData.acting_as && consentData.features.acting_as_enabled}
			<div class="auth-warning-banner mb-6">
				<div class="flex items-start gap-3">
					<div
						class="i-ph-warning h-5 w-5 flex-shrink-0 mt-0.5"
						style="color: var(--warning-fg, var(--warning));"
					></div>
					<div>
						<h3 class="auth-warning-banner__title">
							{$LL.consent_delegatedAccess()}
						</h3>
						<p class="auth-warning-banner__text">
							{$LL.consent_actingOnBehalfOf({
								name: getActingAsDisplayName(consentData.acting_as)
							})}
						</p>
						<p class="auth-warning-banner__text" style="margin-top: 8px; font-size: 0.75rem;">
							{$LL.consent_delegatedAccessWarning({
								name: getActingAsDisplayName(consentData.acting_as)
							})}
						</p>
					</div>
				</div>
			</div>
		{/if}

		<div style="border-top: 1px solid var(--border); padding-top: 24px; margin-bottom: 24px;">
			<!-- Roles Display -->
			{#if consentData.features.show_roles && consentData.roles.length > 0}
				<div class="mb-6">
					<p class="text-xs mb-2" style="color: var(--text-muted);">
						{$LL.consent_yourRoles()}
					</p>
					<div class="flex flex-wrap gap-2">
						{#each consentData.roles as role (role)}
							<span
								class="px-2 py-1 rounded-full text-xs"
								style="background: var(--primary-light); color: var(--primary);"
							>
								{role}
							</span>
						{/each}
					</div>
				</div>
			{/if}

			<!-- Consent Items (Required) -->
			{#if consentData.consent_management_enabled && consentData.consent_items?.some((i) => i.is_required)}
				<div class="mb-6">
					<h3 class="text-sm font-medium mb-3" style="color: var(--text-primary);">
						{$LL.consent_items_required_title()}
					</h3>
					{#each consentData.consent_items.filter((i) => i.is_required) as item (item.statement_id)}
						<div
							class="flex items-start gap-3 p-3 rounded-lg mb-2"
							style="background: var(--bg-subtle);"
						>
							{#if item.checkbox_mode !== 'none'}
								<input
									type="checkbox"
									aria-label={item.title}
									checked={consentItemDecisions[item.statement_id] === 'granted'}
									onchange={() => {
										consentItemDecisions[item.statement_id] =
											consentItemDecisions[item.statement_id] === 'granted' ? 'denied' : 'granted';
									}}
									class="release-row__check mt-1"
								/>
							{/if}
							<div class="flex-1 min-w-0">
								<div class="flex items-center gap-2 flex-wrap">
									<span class="text-sm font-medium" style="color: var(--text-primary);">
										{item.title}
									</span>
									<span
										class="px-1.5 py-0.5 rounded text-xs"
										style="background: var(--danger-light, #fef2f2); color: var(--danger-fg, var(--danger));"
									>
										{$LL.consent_item_required_badge()}
									</span>
									{#if item.needs_version_upgrade && item.current_version}
										<span
											class="px-1.5 py-0.5 rounded text-xs"
											style="background: var(--warning-light, #fffbeb); color: var(--warning-fg, var(--warning));"
										>
											{$LL.consent_item_version_updated({
												oldVersion: item.current_version,
												newVersion: item.version
											})}
										</span>
									{/if}
								</div>
								<SanitizedHtml
									tag="div"
									class="text-xs mt-1 consent-item-description"
									sanitizedHtml={sanitizeRuntimeConsentHtml(item.description)}
								/>
								{#if item.processing_purpose}
									<p class="text-xs mt-1" style="color: var(--text-secondary);">
										<strong>{$LL.consent_item_processing_purpose()}:</strong>
										{item.processing_purpose}
									</p>
								{/if}
								{#if item.withdrawal_impact}
									<p class="text-xs mt-1" style="color: var(--text-secondary);">
										<strong>{$LL.consent_item_withdrawal_impact()}:</strong>
										{item.withdrawal_impact}
									</p>
								{/if}
							</div>
						</div>
					{/each}
				</div>
			{/if}

			<!-- Consent Items (Optional) -->
			{#if consentData.consent_management_enabled && consentData.consent_items?.some((i) => !i.is_required)}
				<div class="mb-6">
					<h3 class="text-sm font-medium mb-3" style="color: var(--text-primary);">
						{$LL.consent_items_optional_title()}
					</h3>
					{#each consentData.consent_items.filter((i) => !i.is_required) as item (item.statement_id)}
						<div
							class="flex items-start gap-3 p-3 rounded-lg mb-2"
							style="background: var(--bg-subtle);"
						>
							{#if item.checkbox_mode !== 'none'}
								<input
									type="checkbox"
									aria-label={item.title}
									checked={consentItemDecisions[item.statement_id] === 'granted'}
									onchange={() => {
										consentItemDecisions[item.statement_id] =
											consentItemDecisions[item.statement_id] === 'granted' ? 'denied' : 'granted';
									}}
									class="release-row__check mt-1"
								/>
							{/if}
							<div class="flex-1 min-w-0">
								<div class="flex items-center gap-2 flex-wrap">
									<span class="text-sm font-medium" style="color: var(--text-primary);">
										{item.title}
									</span>
									<span
										class="px-1.5 py-0.5 rounded text-xs"
										style="background: var(--primary-light, #eff6ff); color: var(--primary);"
									>
										{$LL.consent_item_optional_badge()}
									</span>
									{#if item.needs_version_upgrade && item.current_version}
										<span
											class="px-1.5 py-0.5 rounded text-xs"
											style="background: var(--warning-light, #fffbeb); color: var(--warning-fg, var(--warning));"
										>
											{$LL.consent_item_version_updated({
												oldVersion: item.current_version,
												newVersion: item.version
											})}
										</span>
									{/if}
								</div>
								<SanitizedHtml
									tag="div"
									class="text-xs mt-1 consent-item-description"
									sanitizedHtml={sanitizeRuntimeConsentHtml(item.description)}
								/>
								{#if item.processing_purpose}
									<p class="text-xs mt-1" style="color: var(--text-secondary);">
										<strong>{$LL.consent_item_processing_purpose()}:</strong>
										{item.processing_purpose}
									</p>
								{/if}
								{#if item.withdrawal_impact}
									<p class="text-xs mt-1" style="color: var(--text-secondary);">
										<strong>{$LL.consent_item_withdrawal_impact()}:</strong>
										{item.withdrawal_impact}
									</p>
								{/if}
							</div>
						</div>
					{/each}
				</div>
			{/if}

			<!-- Information shared with the app (release consent) -->
			{#if release && release.items.length > 0}
				<div
					class="mb-6"
					role="group"
					aria-labelledby="release-title"
					data-testid="information-release"
				>
					<h3
						id="release-title"
						class="text-sm font-medium mb-1 consent-heading"
						style="color: var(--text-primary);"
					>
						{$LL.consent_release_title({ clientName: consentData.client.client_name })}
					</h3>
					<p class="text-xs mb-3" style="color: var(--text-secondary);">
						{$LL.consent_release_hint()}
					</p>
					{#if release.carried_over}
						<!-- Only the items not answered before are listed: the earlier answers stand. -->
						<p
							class="text-xs mb-3"
							style="color: var(--text-secondary);"
							data-testid="release-carried-over"
						>
							{$LL.consent_release_carried_hint({
								count: release.carried_over.approved + release.carried_over.declined
							})}
						</p>
					{/if}
					<!-- One line per item: the box, the label, the badge, then the value. A required item
					     is ticked and cannot be unticked: approving releases it. -->
					<ul class="release-list">
						{#each requiredRelease as item, index (item.name)}
							{@const checkId = `release-required-${index}`}
							<li class="release-row" data-release-item={item.name} data-required="true">
								<input
									id={checkId}
									type="checkbox"
									class="release-row__check"
									checked
									disabled
									aria-describedby={releaseValue(item) ? `${checkId}-value` : undefined}
								/>
								<label for={checkId} class="release-row__label">{releaseItemLabel($LL, item)}</label
								>
								<span class="release-row__badge release-row__badge--required">
									{$LL.consent_item_required_badge()}
								</span>
								{#if releaseValue(item)}
									<span
										id="{checkId}-value"
										class="release-row__value"
										class:release-row__value--deferred={item.deferred}>{releaseValue(item)}</span
									>
								{/if}
							</li>
						{/each}
						{#each optionalRelease as item, index (item.name)}
							{@const checkId = `release-optional-${index}`}
							<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
							<li
								class="release-row release-row--clickable"
								data-release-item={item.name}
								data-required="false"
								onclick={(event) => toggleReleaseRow(event, item)}
							>
								<input
									id={checkId}
									type="checkbox"
									class="release-row__check"
									checked={releaseChoices[item.name] ?? releaseDefaultChecked(item)}
									aria-describedby={releaseValue(item) ? `${checkId}-value` : undefined}
									onchange={(event) => {
										releaseChoices[item.name] = event.currentTarget.checked;
									}}
								/>
								<label for={checkId} class="release-row__label">{releaseItemLabel($LL, item)}</label
								>
								<span class="release-row__badge release-row__badge--optional">
									{$LL.consent_item_optional_badge()}
								</span>
								{#if releaseValue(item)}
									<span
										id="{checkId}-value"
										class="release-row__value"
										class:release-row__value--deferred={item.deferred}>{releaseValue(item)}</span
									>
								{/if}
							</li>
						{/each}
					</ul>
					{#if release.purpose}
						<div class="mt-3" data-testid="release-purpose">
							<p class="text-xs" style="color: var(--text-secondary);">
								<strong>{$LL.consent_release_purpose()}:</strong>
								{release.purpose.title}
							</p>
							{#if release.purpose.description}
								<SanitizedHtml
									tag="div"
									class="text-xs mt-1 consent-item-description"
									sanitizedHtml={sanitizeRuntimeConsentHtml(release.purpose.description)}
								/>
							{/if}
							{#if release.purpose.inline_content}
								<p
									class="text-xs mt-1"
									style="color: var(--text-secondary); white-space: pre-wrap;"
								>
									{release.purpose.inline_content}
								</p>
							{/if}
						</div>
					{/if}
				</div>
			{/if}

			<!-- Scopes (a SAML SP's screen has none) -->
			{#if consentData.scopes?.length}
				<h3 class="text-sm font-medium mb-4" style="color: var(--text-primary);">
					{$LL.consent_scopesTitle()}
				</h3>

				<ul class="auth-scopes-list mb-6">
					{#each consentData.scopes as scope (scope.name)}
						<li>
							<div class="i-ph-check-circle h-5 w-5 auth-scopes-list__icon"></div>
							<span>{getScopeLabel(scope.name)}</span>
						</li>
					{/each}
				</ul>
			{/if}

			<!-- User Info -->
			<div class="auth-info-box">
				<p class="auth-info-box__label mb-2">
					{$LL.consent_userInfo()}
				</p>

				<div class="auth-user-info">
					{#if consentData.user.picture && isValidImageUrl(consentData.user.picture)}
						<img
							src={consentData.user.picture}
							alt={consentData.user.name || consentData.user.email}
							class="auth-user-info__avatar"
						/>
					{:else}
						<div class="auth-user-info__avatar-placeholder">
							<div class="i-ph-user h-5 w-5" style="color: var(--primary);"></div>
						</div>
					{/if}

					<div>
						{#if consentData.user.name}
							<p class="auth-user-info__name">{consentData.user.name}</p>
						{/if}
						<p class="auth-user-info__email">{consentData.user.email}</p>
					</div>
				</div>

				<button
					type="button"
					onclick={onSwitchAccount}
					class="text-xs mt-2"
					style="color: var(--primary); background: none; border: none; cursor: pointer; padding: 0;"
				>
					{$LL.consent_notYou()}
				</button>
			</div>
		</div>

		<!-- Action Buttons -->
		<div class="auth-actions">
			<Button
				variant="secondary"
				class="flex-1"
				loading={denyLoading}
				disabled={allowLoading}
				onclick={onDeny}
			>
				{$LL.consent_denyButton()}
			</Button>

			<Button
				variant="primary"
				class="flex-1"
				loading={allowLoading}
				disabled={denyLoading || hasBlockingConsentItems}
				onclick={onAllow}
			>
				{$LL.consent_allowButton()}
			</Button>
		</div>

		<!-- Block Message and Deletion Link -->
		{#if consentData.consent_management_enabled}
			{#if hasBlockingConsentItems}
				<div
					class="mt-4 p-3 rounded-lg text-sm"
					style="background: var(--warning-light, #fffbeb); color: var(--warning-fg);"
				>
					<p>{$LL.consent_block_message()}</p>
				</div>
			{/if}
			{@const deletionItem = consentData.consent_items?.find(
				(i) => i.show_deletion_link && i.deletion_url && isValidLinkUrl(i.deletion_url)
			)}
			{#if deletionItem}
				<div class="mt-3 text-center">
					<a
						href={deletionItem.deletion_url}
						target="_blank"
						rel="noopener noreferrer"
						class="text-xs"
						style="color: var(--danger-fg, var(--danger));"
					>
						{$LL.consent_delete_account_link()}
					</a>
				</div>
			{/if}
		{/if}

		<!-- Privacy Policy and ToS Links -->
		{#if consentData.client.policy_uri || consentData.client.tos_uri}
			<div
				class="flex items-center justify-center gap-4 mt-4 text-xs"
				style="color: var(--text-muted);"
			>
				{#if consentData.client.policy_uri && isValidLinkUrl(consentData.client.policy_uri)}
					<a
						href={consentData.client.policy_uri}
						target="_blank"
						rel="noopener noreferrer"
						class="inline-flex items-center gap-1"
						style="color: var(--text-muted);"
					>
						{$LL.consent_privacyPolicy()}
						<span class="i-ph-arrow-square-out h-3 w-3"></span>
					</a>
				{/if}
				{#if consentData.client.tos_uri && isValidLinkUrl(consentData.client.tos_uri)}
					<a
						href={consentData.client.tos_uri}
						target="_blank"
						rel="noopener noreferrer"
						class="inline-flex items-center gap-1"
						style="color: var(--text-muted);"
					>
						{$LL.consent_termsOfService()}
						<span class="i-ph-arrow-square-out h-3 w-3"></span>
					</a>
				{/if}
			</div>
		{/if}
	</Card>
{:else}
	<!-- Error State -->
	<Card class="text-center py-12">
		<p style="color: var(--danger-fg, var(--danger));">{error || $LL.error_unknown()}</p>
	</Card>
{/if}

<style>
	/* A heading that carries the app's name: an entityID (a long URL) must break, not be cut. */
	.consent-heading {
		overflow-wrap: anywhere;
	}

	/* The SP's entityID under the title: small, muted, breaks anywhere (a long URL). */
	.consent-entity-id {
		margin: 4px 0 0;
		font-family: var(--font-mono, ui-monospace, monospace);
		font-size: 0.75rem;
		color: var(--text-muted);
		overflow-wrap: anywhere;
	}

	/* The information release: one compact line per item, the value after the badge. On a narrow
	   screen the value wraps under the label. */
	.release-list {
		margin: 0;
		padding: 0;
		list-style: none;
		display: grid;
		gap: 4px;
	}

	.release-row {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 4px 8px;
		padding: 6px 10px;
		border-radius: var(--radius-sm, 8px);
		background: var(--bg-subtle);
	}

	.release-row--clickable {
		cursor: pointer;
	}

	/* The box is drawn here, not by the browser: a native box tinted with the theme's accent
	   shows a pale tick on a pale fill on the dark palette, ticked and unticked looking alike.
	   Unticked is an empty outlined box; ticked is filled with a tick in the button's text colour. */
	.release-row__check {
		appearance: none;
		-webkit-appearance: none;
		display: inline-grid;
		place-content: center;
		flex-shrink: 0;
		width: 18px;
		height: 18px;
		margin: 0;
		border: 2px solid var(--text-secondary);
		border-radius: 4px;
		background: transparent;
		cursor: pointer;
	}

	.release-row__check.mt-1 {
		margin-top: 0.25rem;
	}

	.release-row__check::before {
		content: '';
		width: 10px;
		height: 10px;
		background: var(--button-primary-text, var(--text-inverse));
		clip-path: polygon(14% 44%, 0 65%, 50% 100%, 100% 16%, 80% 0%, 43% 62%);
		transform: scale(0);
	}

	.release-row__check:checked {
		border-color: var(--primary);
		background: var(--primary);
	}

	.release-row__check:checked::before {
		transform: scale(1);
	}

	.release-row__check:focus-visible {
		outline: 2px solid var(--primary);
		outline-offset: 2px;
	}

	/* A required item: ticked and fixed. It stays as clear as a ticked box, a little dimmed. */
	.release-row__check:disabled {
		cursor: not-allowed;
		opacity: 0.75;
	}

	@media (forced-colors: active) {
		.release-row__check {
			border-color: CanvasText;
		}

		.release-row__check:checked {
			border-color: Highlight;
			background: Highlight;
		}

		.release-row__check::before {
			background: HighlightText;
		}
	}

	.release-row__label {
		min-width: 0;
		font-size: 0.875rem;
		font-weight: 500;
		color: var(--login-text-color, var(--text-primary));
		overflow-wrap: anywhere;
	}

	.release-row__badge {
		padding: 1px 6px;
		border-radius: 4px;
		font-size: 0.75rem;
		line-height: 1.4;
	}

	.release-row__badge--required {
		background: var(--danger-light, #fef2f2);
		color: var(--danger-fg, var(--danger));
	}

	.release-row__badge--optional {
		background: var(--primary-light, #eff6ff);
		color: var(--primary);
	}

	.release-row__value {
		flex: 1 1 10rem;
		min-width: 0;
		font-size: 0.75rem;
		color: var(--text-secondary);
		overflow-wrap: anywhere;
		text-align: right;
	}

	.release-row__value--deferred {
		font-style: italic;
	}

	/* A statement's description is HTML (runtime-consent-html.ts): its links are the document's. */
	:global(.consent-item-description) {
		color: var(--text-secondary);
	}

	:global(.consent-item-description a) {
		color: var(--primary);
		text-decoration: underline;
	}

	:global(.consent-item-description p) {
		margin: 0;
	}
</style>

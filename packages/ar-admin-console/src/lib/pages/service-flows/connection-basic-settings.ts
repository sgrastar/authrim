import { normalizeWebAuthnRelatedOrigins } from '@authrim/ar-lib-core/utils/webauthn-related-origins';
import type { RpServiceFlowClient } from '#lib/api/rp-service-flow.js';
import { readAdvanced, RP_FIELDS, SP_FIELDS } from './advanced-settings';
import { publicKeyInput } from './public-client-keys';
import type { ClientDetail, ClientSettingsClient, ClientBasicUpdate } from '#lib/api/clients.js';
import type {
	SamlServiceProvider,
	SamlSettingsClient,
	SamlMetadataClient,
	SamlActivationClient
} from '#lib/api/saml-providers.js';
import {
	emptyAnswers,
	rpRelatedOriginsReady,
	sameScopes,
	scopeList,
	scopesProblem,
	scopesTypable,
	storedScopeList,
	tokenTargetProblem,
	type Answers
} from './connection-model';

export type ConnectionSettingsResources =
	| {
			kind: 'rp';
			detail: ClientDetail;
			client: ClientSettingsClient;
			/** The tenant's own issuer, when it could be read: suggested as the tokens' target. */
			issuer?: string | null;
			serviceFlow?: { client: RpServiceFlowClient; canRead: boolean; canEdit: boolean };
	  }
	| {
			kind: 'sp';
			detail: SamlServiceProvider;
			client: SamlSettingsClient & SamlActivationClient;
			metadata?: SamlMetadataClient;
			canPreviewMetadata?: boolean;
			canImportMetadata?: boolean;
	  };

export function basicSettingsAnswers(
	resources: ConnectionSettingsResources
): Answers & { advanced: Record<string, unknown> } {
	const answers = emptyAnswers(true);
	answers.kind = resources.kind;
	answers.direction = 'out';
	answers.rp.name = resources.detail.name;
	if (resources.kind === 'rp') {
		answers.active = resources.detail.enabled;
		answers.rp.redirectUris = [...resources.detail.redirectUris];
		// Left unset (and so never sent) when a stored scope could not be typed back as it is.
		if (scopesTypable(resources.detail.scope))
			answers.rp.scopeText = storedScopeList(resources.detail.scope).join(', ');
		answers.rp.tokenTarget = resources.detail.defaultResource ?? '';
		answers.rp.relatedOrigins = [...(resources.detail.relatedOrigins ?? [])];
		answers.rp.relatedOriginsEnabled = answers.rp.relatedOrigins.length > 0;
		answers.rp.authMethod = resources.detail.authMethod ?? '';
		answers.rp.appType =
			resources.detail.applicationType === 'spa'
				? 'spa'
				: resources.detail.applicationType === 'native'
					? 'native'
					: 'web';
		answers.rp.jwksUri = resources.detail.jwksUri ?? '';
		answers.rp.publicJwks = resources.detail.jwks
			? JSON.stringify(resources.detail.jwks, null, 2)
			: '';
		answers.rp.keySource = resources.detail.jwksUri
			? 'uri'
			: resources.detail.jwks
				? 'inline'
				: 'uri';
		// Null has its own read-only explanation; it is never sent as a default false.
		answers.rp.pkce = resources.detail.pkce === true;
	} else {
		answers.sp.entityId = resources.detail.entityId;
		answers.sp.acsUrl = resources.detail.acsUrl;
		answers.sp.importMode = 'manual';
		answers.active = resources.detail.enabled;
	}
	return Object.assign(answers, {
		advanced:
			resources.kind === 'rp'
				? readAdvanced(resources.detail.advanced, RP_FIELDS)
				: readAdvanced(resources.detail.config, SP_FIELDS)
	});
}

/** Whether these grant types include the authorization code grant (the default when none is set). */
export function signsPeopleIn(grants: unknown): boolean {
	return !Array.isArray(grants) || grants.length === 0 || grants.includes('authorization_code');
}

/** Whether an update would change anything: its version check alone is not a change. */
export function clientUpdateChanges(update: ClientBasicUpdate): boolean {
	return Object.entries(update).some(
		([key, value]) => key !== 'expected_updated_at' && value !== undefined
	);
}

/** A partial update contains intended edits and public keys only; secrets and mapping are never copied. */
/**
 * `grantTypes`: the grant types the client will have once this save is through (the draft's, when
 * the same form edits them); the stored ones otherwise. `defaultAudience`: likewise, the default
 * audience it will have.
 */
export function clientBasicUpdate(
	source: ClientDetail,
	answers: Answers,
	grantTypes: unknown = source.advanced?.grant_types,
	defaultAudience: unknown = source.advanced?.default_audience
): ClientBasicUpdate {
	const value = answers.rp;
	const update: ClientBasicUpdate = {};
	if (!rpRelatedOriginsReady(value)) throw new Error('Invalid related origins');
	const relatedOrigins = value.relatedOriginsEnabled
		? normalizeWebAuthnRelatedOrigins(value.relatedOrigins)
		: [];
	if (JSON.stringify(relatedOrigins) !== JSON.stringify(source.relatedOrigins ?? []))
		update.webauthn_related_origins = relatedOrigins;
	if (value.name.trim() !== source.name) update.client_name = value.name.trim();
	if (JSON.stringify(value.redirectUris) !== JSON.stringify(source.redirectUris))
		update.redirect_uris = [...value.redirectUris];
	// A form that never showed the field (no `scopeText`) leaves the stored scopes alone.
	if (value.scopeText !== undefined) {
		if (scopesProblem(value.scopeText, source.scope, signsPeopleIn(grantTypes)))
			throw new Error('Invalid scopes');
		const scopes = scopeList(value.scopeText);
		// Sent only when the set itself changed: retyping the separators or the order is not an edit.
		if (!sameScopes(scopes, storedScopeList(source.scope))) update.scope = scopes.join(' ');
	}
	// A form that never showed the field (no `tokenTarget`) leaves the stored target alone.
	if (value.tokenTarget !== undefined) {
		const target = value.tokenTarget.trim();
		if (
			tokenTargetProblem(
				target,
				source.defaultResource,
				source.allowedTokenTargets,
				defaultAudience
			)
		)
			throw new Error('Invalid token target');
		if (target !== (source.defaultResource ?? '')) update.default_resource = target || null;
	}
	if (value.authMethod !== (source.authMethod ?? '')) {
		if (
			(value.authMethod !== 'private_key_jwt' &&
				((source.authMethod !== 'client_secret_basic' &&
					source.authMethod !== 'client_secret_post') ||
					(value.authMethod !== 'client_secret_basic' &&
						value.authMethod !== 'client_secret_post'))) ||
			source.authMethod === 'none' ||
			(value.authMethod === 'private_key_jwt' &&
				(source.applicationType === 'spa' || source.applicationType === 'native'))
		)
			throw new Error('Unsupported credential transition');
		if (
			value.authMethod === 'client_secret_basic' ||
			value.authMethod === 'client_secret_post' ||
			value.authMethod === 'private_key_jwt'
		)
			update.token_endpoint_auth_method = value.authMethod;
	}
	if (source.pkce !== null && value.pkce !== source.pkce) {
		update.require_pkce = value.pkce;
	}
	if (value.authMethod === 'private_key_jwt') {
		const before = {
			keySource: source.jwksUri ? 'uri' : source.jwks ? 'inline' : 'uri',
			jwksUri: source.jwksUri ?? '',
			publicJwks: source.jwks ? JSON.stringify(source.jwks, null, 2) : ''
		};
		if (
			value.authMethod !== source.authMethod ||
			value.keySource !== before.keySource ||
			value.jwksUri !== before.jwksUri ||
			value.publicJwks !== before.publicJwks
		)
			Object.assign(update, publicKeyInput(value, true));
	}
	if (source.updatedAt !== undefined) update.expected_updated_at = source.updatedAt;
	return update;
}

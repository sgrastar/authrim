import { brandOf, isAppleId } from '#lib/pages/authentication/social/social-model.js';
import type { ExternalProvider, ExternalProviderUpdate } from '#lib/api/external-providers.js';
import type { OpForm } from './connection-model';

/**
 * What a provider that is not a plain OpenID Connect one needs in its service flow: an OAuth 2.0
 * provider (its own addresses, and which field of its answer is what) and Apple (a signing key in
 * the place of a client secret).
 */

/** The profile values an OAuth 2.0 provider can fill, after the user ID (`sub`). */
export const PROFILE_CLAIMS = [
	'email',
	'email_verified',
	'name',
	'given_name',
	'family_name',
	'preferred_username',
	'picture',
	'locale'
] as const;

const text = (value: unknown) => (typeof value === 'string' ? value : '');

/** The form of a saved provider. A stored secret or key is never in it, only that there is one. */
export function opFormOf(provider: ExternalProvider): Partial<OpForm> {
	return {
		name: provider.name,
		issuer: provider.issuer,
		clientId: provider.clientId,
		clientSecret: '',
		scopes: provider.scopes,
		link: provider.autoLinkEmail ? 'verified-email' : 'manual',
		requireEmailVerified: provider.requireEmailVerified,
		trustEmail: provider.trustEmail,
		jitProvisioning: provider.jitProvisioning,
		...(provider.providerType === 'oauth2'
			? {
					protocol: 'oauth2' as const,
					authorizationEndpoint: text(provider.advanced?.authorizationEndpoint),
					tokenEndpoint: text(provider.advanced?.tokenEndpoint),
					userinfoEndpoint: text(provider.advanced?.userinfoEndpoint),
					claims: claimsOf(provider.attributeMapping)
				}
			: {}),
		...(provider.providerType === 'oidc' && brandOf(provider) === 'apple'
			? {
					signingKey: provider.hasPrivateKey ? ('stored' as const) : ('missing' as const),
					teamId: text(provider.quirks.teamId),
					keyId: text(provider.quirks.keyId),
					privateKey: ''
				}
			: {})
	};
}

/** Every claim that can be set, with its field; a claim the provider sends as is has none. */
export function claimsOf(mapping: Record<string, string>): Record<string, string> {
	return {
		// Without a field of its own, the user ID is taken from `sub`.
		sub: 'sub',
		...Object.fromEntries(PROFILE_CLAIMS.map((claim) => [claim, ''])),
		...mapping
	};
}

const filled = (claims: Record<string, string>) =>
	Object.fromEntries(
		Object.entries(claims)
			.map(([claim, field]) => [claim, field.trim()] as const)
			.filter(([, field]) => field !== '')
	);

const sameClaims = (one: Record<string, string>, other: Record<string, string>) => {
	const claims = Object.keys(one);
	return (
		claims.length === Object.keys(other).length &&
		claims.every((claim) => one[claim] === other[claim])
	);
};

/** Nothing the provider needs is missing or was emptied. */
export function opEditReady(form: OpForm, provider: ExternalProvider): boolean {
	if (form.protocol === 'oauth2') {
		if (!form.claims?.sub?.trim()) return false;
		if (!form.userinfoEndpoint?.trim() && provider.advanced?.userinfoEndpoint) return false;
	}
	if (form.signingKey) {
		if (!isAppleId(form.teamId ?? '') || !isAppleId(form.keyId ?? '')) return false;
		if (form.signingKey === 'missing' && !form.privateKey?.trim()) return false;
	}
	return true;
}

/** The changes `opWriteInput` does not hold; empty when there are none. */
export function opOwnChanges(form: OpForm, provider: ExternalProvider): ExternalProviderUpdate {
	const changes: ExternalProviderUpdate = {};
	if (form.claims) {
		const claims = filled(form.claims);
		if (!sameClaims(claims, filled({ sub: 'sub', ...provider.attributeMapping })))
			changes.attribute_mapping = claims;
	}
	if (form.signingKey) {
		const own = {
			teamId: (form.teamId ?? '').trim(),
			keyId: (form.keyId ?? '').trim()
		};
		const privateKey = form.privateKey?.trim();
		if (
			privateKey ||
			own.teamId !== text(provider.quirks.teamId) ||
			own.keyId !== text(provider.quirks.keyId)
		)
			// The server replaces all of these settings, so the others go along. It keeps the stored
			// key only when the field is left out: an empty one would erase it.
			changes.provider_quirks = {
				...provider.quirks,
				...own,
				...(privateKey ? { privateKeyEncrypted: privateKey } : {})
			};
	}
	return changes;
}

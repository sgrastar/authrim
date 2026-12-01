import type { DestinationTemplate } from './types';

export const oidcDestinationTemplates: DestinationTemplate[] = [
	{
		id: 'template_destination_oidc_standard',
		destinationType: 'oidc',
		category: 'General settings',
		profileKey: 'standard_oidc_claims',
		displayName: 'Standard OIDC claims',
		version: 'v1',
		updatedAt: '2026-06-26',
		description: 'OpenID Connect Core and profile claims for ID Token and UserInfo output.',
		schema: {
			destinationType: 'oidc',
			subjectContract: {
				required: true,
				strategySource: 'tenant_default_with_client_override'
			},
			claims: [
				{
					claimName: 'sub',
					examples: ['248289761001'],
					label: 'Subject',
					valueType: 'string',
					required: true,
					classification: 'internal',
					surfaces: ['id_token', 'userinfo'],
					requiredScopes: []
				},
				{
					claimName: 'name',
					examples: ['John Doe'],
					label: 'Full name',
					valueType: 'string',
					classification: 'pii',
					surfaces: ['id_token', 'userinfo'],
					requiredScopes: ['profile']
				},
				{
					claimName: 'given_name',
					examples: ['John'],
					label: 'Given name',
					valueType: 'string',
					classification: 'pii',
					surfaces: ['id_token', 'userinfo'],
					requiredScopes: ['profile']
				},
				{
					claimName: 'family_name',
					examples: ['Doe'],
					label: 'Family name',
					valueType: 'string',
					classification: 'pii',
					surfaces: ['id_token', 'userinfo'],
					requiredScopes: ['profile']
				},
				{
					claimName: 'middle_name',
					examples: ['Quincy'],
					label: 'Middle name',
					valueType: 'string',
					classification: 'pii',
					surfaces: ['id_token', 'userinfo'],
					requiredScopes: ['profile']
				},
				{
					claimName: 'nickname',
					examples: ['Johnny'],
					label: 'Nickname',
					valueType: 'string',
					classification: 'pii',
					surfaces: ['id_token', 'userinfo'],
					requiredScopes: ['profile']
				},
				{
					claimName: 'preferred_username',
					examples: ['jdoe'],
					label: 'Preferred username',
					valueType: 'string',
					classification: 'pii',
					surfaces: ['id_token', 'userinfo'],
					requiredScopes: ['profile']
				},
				{
					claimName: 'profile',
					examples: ['https://example.com/users/jdoe'],
					label: 'Profile URL',
					valueType: 'string',
					classification: 'pii',
					surfaces: ['id_token', 'userinfo'],
					requiredScopes: ['profile']
				},
				{
					claimName: 'picture',
					examples: ['https://example.com/users/jdoe/photo.jpg'],
					label: 'Picture URL',
					valueType: 'string',
					classification: 'pii',
					surfaces: ['id_token', 'userinfo'],
					requiredScopes: ['profile']
				},
				{
					claimName: 'website',
					examples: ['https://example.com'],
					label: 'Website URL',
					valueType: 'string',
					classification: 'pii',
					surfaces: ['id_token', 'userinfo'],
					requiredScopes: ['profile']
				},
				{
					claimName: 'gender',
					examples: ['male'],
					label: 'Gender',
					valueType: 'string',
					classification: 'pii',
					surfaces: ['id_token', 'userinfo'],
					requiredScopes: ['profile']
				},
				{
					claimName: 'birthdate',
					examples: ['1970-01-01'],
					label: 'Birthdate',
					valueType: 'date',
					classification: 'pii',
					surfaces: ['id_token', 'userinfo'],
					requiredScopes: ['profile']
				},
				{
					claimName: 'zoneinfo',
					examples: ['America/New_York'],
					label: 'Time zone',
					valueType: 'string',
					classification: 'pii',
					surfaces: ['id_token', 'userinfo'],
					requiredScopes: ['profile']
				},
				{
					claimName: 'locale',
					examples: ['en-US'],
					label: 'Locale',
					valueType: 'string',
					classification: 'pii',
					surfaces: ['id_token', 'userinfo'],
					requiredScopes: ['profile']
				},
				{
					claimName: 'updated_at',
					examples: ['1772323200'],
					label: 'Profile updated at',
					valueType: 'number',
					classification: 'internal',
					surfaces: ['id_token', 'userinfo'],
					requiredScopes: ['profile']
				},
				{
					claimName: 'email',
					examples: ['john@example.com'],
					label: 'Email',
					valueType: 'email',
					classification: 'pii',
					surfaces: ['id_token', 'userinfo'],
					requiredScopes: ['email']
				},
				{
					claimName: 'email_verified',
					examples: ['true'],
					label: 'Email verified',
					valueType: 'boolean',
					classification: 'internal',
					surfaces: ['id_token', 'userinfo'],
					requiredScopes: ['email']
				},
				{
					claimName: 'phone_number',
					examples: ['+1-202-555-0100'],
					label: 'Phone number',
					valueType: 'phone',
					classification: 'pii',
					surfaces: ['id_token', 'userinfo'],
					requiredScopes: ['phone']
				},
				{
					claimName: 'phone_number_verified',
					examples: ['true'],
					label: 'Phone number verified',
					valueType: 'boolean',
					classification: 'internal',
					surfaces: ['id_token', 'userinfo'],
					requiredScopes: ['phone']
				},
				{
					claimName: 'address',
					examples: [
						'{"street_address":"123 Main Street","locality":"Springfield","region":"IL","postal_code":"62701","country":"US"}'
					],
					label: 'Address',
					valueType: 'json',
					classification: 'pii',
					surfaces: ['id_token', 'userinfo'],
					requiredScopes: ['address']
				}
			]
		}
	}
];

import type { jaAllSettings } from './ja';

export const enAllSettings: Record<keyof typeof jaAllSettings, string> = {
	'allset.search': 'Search settings',
	'allset.search.placeholder': 'Name, description or API key name',
	'allset.tenantOnly': 'Only settings overridden for this tenant',
	'allset.count': 'Settings: {n}',
	'allset.more': 'Show the other {n}',
	'allset.open': 'Open {page}',
	'allset.part.page': 'Changed on their own page',
	'allset.part.manual': 'Not changeable in this console yet',
	'allset.part.platform': 'Set for the whole platform',
	'allset.empty.title': 'No settings match',
	'allset.empty.body': 'Try other words, or clear the filters.',
	'allset.page.diagnostics': 'Diagnostic logs',
	'allset.page.destinations': 'Backup destination',

	'set.k.authentication-methods.cache_ttl': 'How long sign-in method information is cached',
	'set.k.authentication-methods.cache_ttl.desc':
		'How long the list of available sign-in methods given to the sign-in screens is kept.',
	'set.k.authentication-methods.invitation.email_verification': 'Verify the invited email address',
	'set.k.authentication-methods.invitation.email_verification.desc':
		'For an invitation that names an email address: whether the person signing up must prove that it is theirs.',
	'set.k.authentication-methods.invitation.email_verification.optional': 'Do not verify',
	'set.k.authentication-methods.invitation.email_verification.required': 'Verify',
	'set.k.authentication-methods.signup.flow_required': 'Accept sign-ups only within a sign-in flow',
	'set.k.authentication-methods.signup.flow_required.desc':
		'When on, sign-ups with a passkey, an email code or an authenticator app are accepted only from a sign-in flow in progress. Apps with their own sign-up form are refused. Sign-ups through an external IdP are not affected.',
	'set.k.authentication-methods.totp.requirement_policy':
		'Who must set up an authenticator app (TOTP)',
	'set.k.authentication-methods.totp.requirement_policy.desc':
		'A policy that makes setting up an authenticator app optional or required, by tenant, user or group.',
	'set.k.credentials.email_code_ttl': 'Email code lifetime',
	'set.k.credentials.email_code_ttl.desc':
		'How long a code emailed for sign-in, sign-up or re-authentication can be used.',
	'set.k.assurance.enabled': 'Apply assurance levels (AAL and FAL)',
	'set.k.assurance.enabled.desc':
		'Applies the assurance levels of NIST SP 800-63-4 to authorization, tokens and discovery. While off, most of the assurance settings have no effect.',
	'set.k.assurance.default_aal': 'Required authentication strength (AAL)',
	'set.k.assurance.default_aal.desc':
		'The AAL every sign-in must reach. With AAL2 or higher, a sign-in below it is asked to re-authenticate (guests excepted).',
	'set.k.assurance.default_aal.AAL1': 'AAL1',
	'set.k.assurance.default_aal.AAL2': 'AAL2',
	'set.k.assurance.default_aal.AAL3': 'AAL3',
	'set.k.assurance.default_fal': 'Required token protection (FAL)',
	'set.k.assurance.default_fal.desc':
		'FAL1 is an ordinary token, FAL2 a token bound to a DPoP key, and FAL3 also requires a signed PAR request.',
	'set.k.assurance.default_fal.FAL1': 'FAL1',
	'set.k.assurance.default_fal.FAL2': 'FAL2',
	'set.k.assurance.default_fal.FAL3': 'FAL3',
	'set.k.assurance.default_ial': 'Identity assurance (IAL) of accounts the organisation creates',
	'set.k.assurance.default_ial.desc':
		'The IAL recorded for accounts created by an administrator, SCIM or a CSV import. Applies to accounts created after the change. People who sign up themselves and guests never get it.',
	'set.k.assurance.default_ial.IAL1': 'IAL1',
	'set.k.assurance.default_ial.IAL2': 'IAL2',
	'set.k.assurance.default_ial.IAL3': 'IAL3',
	'set.k.assurance.scope_aal_requirements': 'AAL required by scope',
	'set.k.assurance.upstream_acr_mappings': 'AAL for each acr of an external IdP',
	'set.k.assurance.outbound_acr_mappings': 'AAL for each acr returned to apps',
	'set.k.assurance.scope_ial_requirements': 'IAL required by scope',
	'set.k.assurance.ial_assurance_values':
		'Assurance values released for each IAL (eduPersonAssurance)',
	'set.k.assurance.saml_authn_context_aal': 'AAL for each SAML AuthnContextClassRef',
	'set.k.assurance.ida_profile': 'Contents of verified identity data (verified_claims)',
	'set.k.assurance.include_in_id_token': 'Put the authentication strength (acr) in ID tokens',
	'set.k.assurance.include_in_access_token':
		'Put the authentication strength (acr) and time in access tokens',
	'set.k.assurance.fal2_requires_dpop': 'Require DPoP at FAL2 and above',
	'set.k.assurance.fal2_requires_dpop.desc':
		'At FAL2 and above, token requests without a DPoP proof are refused.',
	'set.k.assurance.fal3_requires_par': 'Require PAR at FAL3',
	'set.k.assurance.fal3_requires_par.desc':
		'At FAL3, only PAR requests signed by the app are accepted. Flows without PAR, such as the device flow and CIBA, are refused.',

	'set.k.authentication-methods.external_providers': 'Custom external sign-in providers',
	'set.k.authentication-methods.external_provider_usage': 'Where each external sign-in can be used',
	'set.k.tenant.saml_attribute_release_failure_message_mode':
		'Message when a required SAML attribute cannot be released',
	'set.k.tenant.saml_attribute_release_failure_message_mode.desc':
		'The default level of detail in the error returned to a service provider. A service provider’s own setting comes first.',
	'set.k.tenant.saml_attribute_release_failure_message_mode.generic': 'General message only',
	'set.k.tenant.saml_attribute_release_failure_message_mode.detailed': 'Include details',
	'set.k.federation.saml_artifact_ttl': 'SAML artifact lifetime',
	'set.k.federation.saml_artifact_resolution_timeout': 'Time to wait for SAML artifact resolution',

	'set.k.authentication-methods.human_verification.login_enabled': 'Bot protection: sign-in',
	'set.k.authentication-methods.human_verification.login_enabled.desc':
		'Checks that a person is acting before sign-in.',
	'set.k.authentication-methods.human_verification.signup_enabled': 'Bot protection: sign-up',
	'set.k.authentication-methods.human_verification.signup_enabled.desc':
		'Checks that a person is acting before sign-up.',
	'set.k.authentication-methods.human_verification.reauth_enabled':
		'Bot protection: re-authentication',
	'set.k.authentication-methods.human_verification.reauth_enabled.desc':
		'Checks that a person is acting before re-authentication.',
	'set.k.authentication-methods.human_verification.provider': 'Bot protection plugin',
	'set.k.authentication-methods.human_verification.provider.desc':
		'The ID of the plugin that does the check.',
	'set.k.authentication-methods.human_verification.pow_max_number':
		'Lite sign-in screens: puzzle difficulty',
	'set.k.authentication-methods.human_verification.pow_max_number.desc':
		'The largest number in the puzzle the browser solves; it tries about half of that on average. The larger it is, the longer slow devices take.',
	'set.k.authentication-methods.human_verification.pow_challenge_ttl':
		'Lite sign-in screens: puzzle lifetime (seconds)',
	'set.k.authentication-methods.human_verification.pow_issue_per_ip_per_minute':
		'Lite sign-in screens: puzzles per IP address per minute',
	'set.k.authentication-methods.human_verification.pow_issue_per_tenant_per_minute':
		'Lite sign-in screens: puzzles for the whole tenant per minute',
	'set.k.authentication-methods.human_verification.lite_txn_per_ip_per_minute':
		'Lite sign-in screens: sign-ins started per IP address per minute',
	'set.k.authentication-methods.human_verification.lite_txn_per_tenant_per_minute':
		'Lite sign-in screens: sign-ins started for the whole tenant per minute',
	'set.k.authentication-methods.human_verification.lite_txn_per_browser':
		'Lite sign-in screens: sign-ins in progress per browser',
	'set.k.rate_limit.strict': 'API rate limit: sensitive operations',
	'set.k.rate_limit.strict.desc':
		'How many requests for issuing tokens, registering apps and the like are accepted per window.',
	'set.k.rate_limit.strict_window_seconds':
		'API rate limit: sensitive operations, window (seconds)',
	'set.k.rate_limit.moderate': 'API rate limit: ordinary operations',
	'set.k.rate_limit.moderate_window_seconds':
		'API rate limit: ordinary operations, window (seconds)',
	'set.k.rate_limit.lenient': 'API rate limit: public information',
	'set.k.rate_limit.lenient.desc':
		'How many times discovery, public keys (JWKS) and the like can be read per window.',
	'set.k.rate_limit.lenient_window_seconds': 'API rate limit: public information, window (seconds)',
	'set.k.rate_limit.public_read': 'API rate limit: screen start-up data',
	'set.k.rate_limit.public_read_window_seconds':
		'API rate limit: screen start-up data, window (seconds)',
	'set.k.rate_limit.login_start': 'API rate limit: starting a sign-in',
	'set.k.rate_limit.login_start_window_seconds':
		'API rate limit: starting a sign-in, window (seconds)',
	'set.k.rate_limit.send_challenge': 'API rate limit: sending codes',
	'set.k.rate_limit.send_challenge_window_seconds':
		'API rate limit: sending codes, window (seconds)',
	'set.k.rate_limit.loadtest': 'API rate limit: load tests',
	'set.k.rate_limit.loadtest_window_seconds': 'API rate limit: load tests, window (seconds)',
	'set.k.rate_limit.admin_write': 'API rate limit: changes through the Admin API',
	'set.k.rate_limit.admin_write.desc':
		'How many changes each administrator, machine or agent can make through the Admin API per window.',
	'set.k.rate_limit.admin_write_window_seconds':
		'API rate limit: changes through the Admin API, window (seconds)',

	'set.k.session.backchannel_enabled': 'Use back-channel logout',
	'set.k.session.backchannel_enabled.desc':
		'Tells the apps a person was using, directly from the server, that they signed out.',
	'set.k.session.frontchannel_enabled': 'Use front-channel logout',
	'set.k.session.frontchannel_enabled.desc':
		'On sign-out, the browser loads the logout pages of the apps the person was using.',
	'set.k.session.session_management_enabled': 'Use OIDC Session Management',
	'set.k.session.session_management_enabled.desc':
		'With “Publish the session check iframe” also on, discovery lists the iframe’s address.',
	'set.k.session.check_session_iframe_enabled': 'Publish the session check iframe',
	'set.k.session.check_session_iframe_enabled.desc':
		'Lists in discovery the iframe apps use to notice a change in the sign-in state.',
	'set.k.session.logout_webhook_enabled': 'Send logout webhooks',
	'set.k.session.logout_webhook_enabled.desc':
		'Notifies apps that registered a logout webhook address.',
	'set.k.session.backchannel_include_sub': 'Put the user ID in back-channel logout notices',
	'set.k.session.backchannel_include_sid': 'Put the session ID in back-channel logout notices',
	'set.k.session.backchannel_include_sid.desc':
		'Apps that require the session ID get it even when this is off.',
	'set.k.session.logout_webhook_include_sub': 'Put the user ID in logout webhooks',
	'set.k.session.logout_webhook_include_sid': 'Put the session ID in logout webhooks',

	'set.k.oauth.response_types_supported': 'Accepted response types',
	'set.k.oauth.auth_code_ttl': 'Authorization code lifetime',
	'set.k.oauth.auth_code_ttl.desc':
		'How long an app has to exchange an authorization code for tokens. Shorter is safer.',
	'set.k.oauth.state_expiry': 'state lifetime',
	'set.k.oauth.nonce_expiry': 'nonce lifetime',
	'set.k.oauth.max_codes_per_user': 'Most authorization codes per user',
	'set.k.oauth.max_codes_per_user.desc':
		'How many authorization codes one user can hold at a time. Guards against attacks that request codes in bulk.',
	'set.k.oauth.par_default_ttl': 'PAR request_uri lifetime',
	'set.k.oauth.par_fapi_ttl': 'PAR request_uri lifetime (FAPI)',
	'set.k.oauth.par_fapi_ttl.desc':
		'The lifetime under FAPI (60 seconds at most). 0 uses the ordinary lifetime.',
	'set.k.oauth.https_request_uri_enabled': 'Accept an https request_uri',
	'set.k.oauth.https_request_uri_enabled.desc':
		'Lets Authrim fetch a request object that an app publishes.',
	'set.k.oauth.https_request_uri_allowed_domains': 'Domains allowed in request_uri',
	'set.k.oauth.https_request_uri_allowed_domains.desc':
		'Separated by commas. Left empty, any domain is accepted.',
	'set.k.oauth.https_request_uri_max_size': 'Largest request object fetched (bytes)',
	'set.k.oauth.https_request_uri_timeout_ms': 'Time to wait when fetching a request_uri',
	'set.k.security.dpop_nonce_resource_overrides': 'DPoP nonce by resource',
	'set.k.security.dpop_nonce_resource_overrides.desc':
		'true or false for each resource URI. For the resources listed here, this comes before the tenant’s own setting.',
	'set.k.security.fapi_client_assertion_audience': 'Audience accepted in client assertions',
	'set.k.security.fapi_client_assertion_audience.desc':
		'The audience of client assertions received at PAR. FAPI 2.0 accepts the issuer only.',
	'set.k.security.fapi_client_assertion_audience.endpoint_or_issuer': 'Endpoint or issuer',
	'set.k.security.fapi_client_assertion_audience.issuer': 'Issuer only',
	'set.k.security.fapi_message_signing_enabled': 'Apply FAPI 2.0 Message Signing',
	'set.k.security.fapi_message_signing_enabled.desc':
		'Requires signatures on request objects and authorization responses. Apps that do not support it stop working.',
	'set.k.security.request_object_signing_algs':
		'Message signing: algorithms accepted for request objects',
	'set.k.security.request_object_signing_algs.desc': 'Separated by commas.',
	'set.k.security.authorization_signing_algs':
		'Message signing: algorithms allowed for authorization responses',
	'set.k.security.authorization_signing_algs.desc':
		'Separated by commas. Left empty, any algorithm an app registered is allowed.',
	'set.k.security.default_authorization_signing_alg':
		'Default signing algorithm for authorization responses',
	'set.k.security.default_authorization_signing_alg.desc':
		'Used for signed authorization responses to apps that registered no algorithm.',
	'set.k.security.default_authorization_signing_alg.RS256': 'RS256',
	'set.k.security.default_authorization_signing_alg.ES256': 'ES256',
	'set.k.security.default_authorization_signing_alg.PS256': 'PS256',
	'set.k.security.request_object_max_age_seconds':
		'Message signing: oldest request object accepted (seconds)',
	'set.k.security.request_object_max_lifetime_seconds':
		'Message signing: longest request object lifetime (seconds)',
	'set.k.security.request_object_clock_skew_seconds':
		'Message signing: clock difference allowed (seconds)',
	'set.k.feature.enable_rar': 'Use rich authorization requests (RAR)',
	'set.k.feature.enable_rar.desc':
		'Lets apps ask for fine-grained permissions with authorization_details (RFC 9396).',
	'set.k.feature.enable_client_credentials': 'Use client credentials',
	'set.k.feature.enable_client_credentials.desc':
		'Lets apps get tokens for themselves, with no user involved.',
	'set.k.tokens.exchange_allowed_subject_token_types': 'Token exchange: accepted token types',
	'set.k.tokens.exchange_allowed_subject_token_types.desc':
		'access_token, jwt and id_token, separated by commas. Refresh tokens are never accepted.',
	'set.k.limits.token_exchange_max_resource_params': 'Token exchange: most resource parameters',
	'set.k.limits.token_exchange_max_audience_params': 'Token exchange: most audience parameters',
	'set.k.feature.enable_id_jag': 'Issue ID-JAGs',
	'set.k.feature.enable_id_jag.desc':
		'Lets token exchange issue Identity Assertion Authorization Grants (ID-JAG).',
	'set.k.tokens.id_jag_allowed_issuers': 'ID-JAG: trusted issuers',
	'set.k.tokens.id_jag_max_token_lifetime': 'ID-JAG: longest lifetime (seconds)',
	'set.k.tokens.id_jag_include_tenant_claim': 'ID-JAG: include the tenant claim',
	'set.k.tokens.id_jag_require_confidential_client': 'ID-JAG: issue only to confidential apps',
	'set.k.oauth.userinfo_require_openid': 'Require the openid scope for UserInfo',
	'set.k.oauth.userinfo_require_openid.desc':
		'Turning this off departs from the OpenID Connect specification.',
	'set.k.tenant.browser_public_client_mode': 'How browser apps handle tokens',
	'set.k.tenant.browser_public_client_mode.desc':
		'The default for the screens Authrim provides. Custom browser apps are strict unless set otherwise.',
	'set.k.tenant.browser_public_client_mode.strict': 'Strict (does not rely on cookies)',
	'set.k.tenant.browser_public_client_mode.cookie_fallback': 'Use cookies when needed',
	'set.k.tokens.introspection_strict_validation': 'Validate tokens strictly in introspection',
	'set.k.tokens.introspection_expected_audience': 'Audience (aud) expected in introspection',
	'set.k.tokens.introspection_expected_audience.desc':
		'Tokens whose audience does not include this value are reported as inactive. Left empty, the audience is not checked.',
	'set.k.oauth.error_response_format': 'Error response format',
	'set.k.oauth.error_response_format.oauth': 'Standard OAuth format',
	'set.k.oauth.error_response_format.problem_details': 'Problem Details (RFC 7807)',
	'set.k.oauth.error_id_mode': 'When errors carry an ID',
	'set.k.oauth.error_id_mode.desc': 'An ID for finding the error in the logs when someone asks.',
	'set.k.oauth.error_id_mode.all': 'All errors',
	'set.k.oauth.error_id_mode.5xx': 'Server errors (5xx) only',
	'set.k.oauth.error_id_mode.security_only': 'Security errors only',
	'set.k.oauth.error_id_mode.none': 'Never',
	'set.k.oauth.error_locale': 'Language of error descriptions',
	'set.k.oauth.error_locale.en': 'English',
	'set.k.oauth.error_locale.ja': 'Japanese',
	'set.k.device_flow.expires_in': 'Device flow: code lifetime',
	'set.k.device_flow.expires_in.desc':
		'How long a code shown on a device such as a TV can be used. Applies to codes issued after the change.',
	'set.k.device_flow.user_code_charset': 'Device flow: characters in the code',
	'set.k.device_flow.user_code_charset.desc':
		'The fewer characters to choose from, the longer the code must be: at least 7 with letters and digits, 8 with consonants, 11 with digits.',
	'set.k.device_flow.user_code_charset.BASE31': 'Letters and digits (without look-alikes)',
	'set.k.device_flow.user_code_charset.BASE20': 'Consonants only',
	'set.k.device_flow.user_code_charset.NUMERIC': 'Digits only',
	'set.k.device_flow.user_code_length': 'Device flow: code length (characters)',
	'set.k.device_flow.poll_interval': 'Device flow: time between checks by the device',
	'set.k.device_flow.max_poll_count': 'Device flow: most checks by the device',
	'set.k.device_flow.max_poll_count.desc':
		'Past this number the code stops working. If a device that keeps to the interval needs more, that number applies.',
	'set.k.device_flow.slow_down_increment': 'Device flow: time added after each early check',
	'set.k.device_flow.slow_down_increment.desc':
		'At least 5 seconds (RFC 8628). Standard devices add 5 seconds each time, so keep 5 unless you have a reason not to.',
	'set.k.device_flow.min_expires_in': 'Device flow: shortest code lifetime',
	'set.k.device_flow.max_expires_in': 'Device flow: longest code lifetime',
	'set.k.device_flow.min_interval': 'Device flow: shortest time between checks',
	'set.k.device_flow.max_interval': 'Device flow: longest time between checks',
	'set.k.ciba.expires_in': 'CIBA: request lifetime',
	'set.k.ciba.expires_in.desc':
		'How long to wait for approval on another device, when the app does not ask for a time.',
	'set.k.ciba.binding_message_required': 'CIBA: require a binding message',
	'set.k.ciba.binding_message_required.desc':
		'Refuses requests without a message to show the person approving.',
	'set.k.ciba.user_code_enabled': 'CIBA: accept a user code',
	'set.k.ciba.user_code_enabled.desc':
		'The code is shown to the person approving, but Authrim does not verify it. While off, requests with a code are refused.',
	'set.k.ciba.poll_interval': 'CIBA: time between checks by the app',
	'set.k.ciba.max_poll_count': 'CIBA: most checks by the app',
	'set.k.ciba.max_poll_count.desc':
		'Past this number the request stops working. If an app that keeps to the interval needs more, that number applies.',
	'set.k.ciba.slow_down_increment': 'CIBA: time added after each early check',
	'set.k.ciba.slow_down_increment.desc':
		'At least 5 seconds. Standard apps add 5 seconds each time, so keep 5 unless you have a reason not to.',
	'set.k.ciba.min_expires_in': 'CIBA: shortest request lifetime',
	'set.k.ciba.max_expires_in': 'CIBA: longest request lifetime',
	'set.k.ciba.min_interval': 'CIBA: shortest time between checks',
	'set.k.ciba.max_interval': 'CIBA: longest time between checks',
	'set.k.ciba.max_binding_message_length': 'CIBA: longest binding message (characters)',
	'set.k.ciba.ping_notification_timeout_ms': 'CIBA: time to wait for an answer to a ping',
	'set.k.ciba.ping_notification_timeout_ms.desc':
		'The person approving waits on screen until the answer comes, so do not make it too long.',
	'set.k.ciba.push_notification_timeout_ms': 'CIBA: time to wait for an answer to a push',
	'set.k.dcr.enabled': 'Accept dynamic client registration (DCR)',
	'set.k.dcr.enabled.desc':
		'Lets apps register themselves at /register. While off, every request is refused.',
	'set.k.dcr.require_initial_access_token': 'Dynamic registration: require an initial access token',
	'set.k.dcr.require_initial_access_token.desc': 'When off, anyone can register an app.',
	'set.k.dcr.scope_restriction_enabled':
		'Dynamic registration: limit apps to the scopes they registered',
	'set.k.dcr.allow_duplicate_software_id': 'Dynamic registration: allow repeated software_id',
	'set.k.dcr.default_audience': 'Dynamic registration: default audience',
	'set.k.dcr.default_audience.desc':
		'Given to client credentials and CIBA apps that register without a target. Apps already registered do not change. Left empty, none is given.',
	'set.k.dcr.default_resource': 'Dynamic registration: default resource',
	'set.k.dcr.default_resource.desc':
		'An https URI given to client credentials and CIBA apps that register without a target. Apps already registered do not change. Left empty, none is given.',
	'set.k.discovery.claims_supported': 'Claims listed in discovery',
	'set.k.discovery.claims_supported.desc':
		'Separated by commas. Left empty, the claims Authrim can issue are listed.',
	'set.k.discovery.acr_values_supported': 'acr values listed in discovery',
	'set.k.discovery.acr_values_supported.desc': 'Separated by commas.',
	'set.k.oauth.token_endpoint_auth_methods_supported':
		'Client authentication methods listed in discovery',
	'set.k.feature.enable_ai_scopes': 'List the AI scopes in discovery',
	'set.k.feature.enable_ai_scopes.desc': 'Lists ai:read, ai:write, ai:execute and ai:admin.',

	'set.k.feature.enable_sd_jwt': 'Issue SD-JWT ID tokens',
	'set.k.feature.enable_sd_jwt.desc':
		'Gives apps that ask for it an ID token whose items can be disclosed selectively (RFC 9901).',
	'set.k.feature.enable_policy_logging': 'Log permission decisions',
	'set.k.feature.enable_policy_logging.desc':
		'Records whose permission was checked, which one, and the rule that decided.',
	'set.k.feature.enable_policy_embedding': 'Put permissions in access tokens',
	'set.k.limits.max_embedded_permissions': 'Most permissions in an access token',
	'set.k.limits.max_resource_permissions': 'Most resource permissions per user',
	'set.k.limits.check_api_batch_size': 'Most checks in one Check API request',
	'set.k.feature.enable_ai_ephemeral_auth': 'Allow the temporary tenant profile for AI',
	'set.k.feature.enable_custom_claim_schemas': 'Give custom claims to apps',
	'set.k.feature.enable_custom_claim_schemas.desc':
		'Puts the claims defined in the schema in ID tokens, UserInfo and verifiable credentials.',
	'set.k.feature.enable_custom_claim_schemas_introspection':
		'Return custom claims in introspection too',
	'set.k.feature.enable_custom_claims': 'Apply token claim rules',
	'set.k.feature.enable_custom_claims.desc': 'Puts the claims the rules make in access tokens.',
	'set.k.limits.custom_claim_schemas_max_per_target': 'Most custom claims given at once',
	'set.k.limits.max_custom_claims': 'Most custom claims in an ID token',

	'set.k.account-lifecycle.guest.deletion_enabled': 'Delete guest accounts automatically',
	'set.k.account-lifecycle.guest.deletion_enabled.desc':
		'Covers guests created after this is turned on. Existing accounts are not deleted.',
	'set.k.account-lifecycle.guest.deletion_after_days': 'Days until a guest is deleted',
	'set.k.account-lifecycle.guest.deletion_after_days.desc':
		'Counted from the day the account was created, not last used.',
	'set.k.account-lifecycle.guest.upgrade_enabled': 'Let guests become full accounts',
	'set.k.account-lifecycle.guest.upgrade_enabled.desc':
		'Lets a guest add a sign-in method and keep the same account.',
	'set.k.account-lifecycle.guest.upgrade_hold_minutes':
		'How long deletion waits while a guest is upgrading (minutes)',
	'set.k.account-lifecycle.registration.cleanup_enabled': 'Delete unfinished sign-ups',
	'set.k.account-lifecycle.registration.cleanup_enabled.desc':
		'Deletes the accounts of abandoned sign-ups once their time is up (every 6 hours).',
	'set.k.account-lifecycle.registration.pending_ttl_hours':
		'Hours until an unfinished sign-up is deleted',
	'set.k.account-lifecycle.registration.pending_ttl_hours.desc':
		'Once deleted, the same email address can sign up again.',
	'set.k.account-lifecycle.registration.cleanup_max_per_run':
		'Most unfinished sign-ups deleted per run',
	'set.k.account-lifecycle.registration.cleanup_time_budget_seconds':
		'Time spent deleting unfinished sign-ups per run (seconds)',
	'set.k.account-lifecycle.deletion.tombstone_retention_days':
		'Days the record of a deleted account is kept',
	'set.k.account-lifecycle.deletion.tombstone_retention_days.desc':
		'The record says when, by whom and why. Applies to accounts deleted after the change.',
	'set.k.account-lifecycle.deletion.block_reregistration':
		'Refuse new accounts for deleted email addresses',
	'set.k.account-lifecycle.deletion.block_reregistration.desc':
		'While the deletion record is kept, neither the person nor an administrator can create an account with the same address. The refusal does not say that the account was deleted.',
	'set.k.credential-enrolment.link_ttl_seconds': 'Passkey registration link lifetime (seconds)',
	'set.k.credential-enrolment.link_ttl_seconds.desc':
		'How long a link issued by an administrator can be used. Shorter is safer.',
	'set.k.credential-enrolment.min_issued_at_ms':
		'Refuse passkey registration links issued before this time (milliseconds)',
	'set.k.credential-enrolment.min_issued_at_ms.desc':
		'In milliseconds since 1 January 1970 (UTC). For stopping earlier links after a move to another data centre. 0 refuses none.',
	'set.k.support_ops.allow_self_approval': 'Support operations: allow approving one’s own request',
	'set.k.support_ops.allow_self_approval.desc': 'Keep this off where two people must be involved.',
	'set.k.support_ops.duty_separation': 'Support operations: separation of duties',
	'set.k.support_ops.duty_separation.requester_approver': 'Separate request and approval',
	'set.k.support_ops.duty_separation.requester_approver_executor':
		'Separate request, approval and execution',

	'set.k.tenant.logo_uri': 'Tenant logo address',
	'set.k.login-ui.brand_name': 'Brand name',
	'set.k.login-ui.header_name': 'Name in the header',
	'set.k.login-ui.logo_url': 'Sign-in screen logo address',
	'set.k.login-ui.logo_display': 'Logo display',
	'set.k.login-ui.logo_display.auto': 'Image if there is one, otherwise text',
	'set.k.login-ui.logo_display.image': 'Image',
	'set.k.login-ui.logo_display.text': 'Text',
	'set.k.login-ui.logo_display.hidden': 'Hidden',
	'set.k.login-ui.favicon_url': 'Favicon address',
	'set.k.login-ui.brand_panel_title': 'Brand panel heading',
	'set.k.login-ui.brand_panel_text': 'Brand panel text',
	'set.k.login-ui.supported_locales': 'Languages offered on the sign-in screens',
	'set.k.login-ui.default_locale': 'Default language of the sign-in screens',
	'set.k.login-ui.primary_locales': 'Languages listed first',
	'set.k.login-ui.show_english_language_names': 'Add English to language names',
	'set.k.login-ui.custom_blocks': 'Custom content',
	'set.k.login-ui.lite_mode': 'Lite sign-in screens',
	'set.k.login-ui.lite_mode.off': 'Not used',
	'set.k.login-ui.lite_mode.always': 'Always used',
	'set.k.login-ui.lite_logo': 'Lite sign-in screens: logo',
	'set.k.feature.enable_flow_engine': 'Use the flow engine',
	'set.k.feature.enable_flow_engine.desc':
		'The server puts together the steps of the sign-in screens. While off, the standard OIDC flow is used.',
	'set.k.tenant.ui_base_url': 'Sign-in screens address',
	'set.k.tenant.ui_base_url.desc':
		'For running the sign-in screens somewhere else. Only the issuer’s origin or an allowed origin can be used. An app’s own address comes first.',
	'set.k.tenant.ui_login_path': 'Sign-in page path',
	'set.k.tenant.ui_consent_path': 'Consent page path',
	'set.k.tenant.ui_reauth_path': 'Re-authentication page path',
	'set.k.tenant.ui_error_path': 'Error page path',
	'set.k.tenant.ui_device_path': 'Device code page path',
	'set.k.tenant.ui_device_authorize_path': 'Device approval page path',
	'set.k.tenant.ui_logout_complete_path': 'Logout completion page path',
	'set.k.tenant.ui_logged_out_path': 'Signed-out page path',
	'set.k.tenant.ui_register_path': 'Sign-up page path',
	'set.k.self-service.account_page_enabled': 'Use the account page',
	'set.k.self-service.account_page_enabled.desc':
		'Publishes the page where people manage their own profile and sign-in methods.',
	'set.k.self-service.account_page_path': 'Account page path',
	'set.k.self-service.reauth_ttl_seconds':
		'Time to change sign-in methods without re-authenticating (seconds)',
	'set.k.self-service.reauth_ttl_seconds.desc':
		'Once this time has passed since signing in, registering a passkey or changing the email address asks for re-authentication. Shorter is safer.',
	'set.k.login-entry.post_login_behavior': 'Page opened after sign-in',
	'set.k.login-entry.post_login_behavior.desc':
		'Where people go after signing in on the sign-in screens directly, not through an app. Sign-ins from an app return to the app as before.',
	'set.k.login-entry.post_login_behavior.home': 'Home',
	'set.k.login-entry.post_login_behavior.account': 'Account page',
	'set.k.login-entry.post_login_behavior.custom_url': 'A given address',
	'set.k.login-entry.post_login_behavior.app_login': 'An OIDC app',
	'set.k.login-entry.post_login_behavior.saml_login': 'A SAML service provider',
	'set.k.login-entry.post_login_redirect_url': 'After sign-in: address to open',
	'set.k.login-entry.post_login_redirect_url.desc':
		'Used when the page opened is “A given address”. A path, or an https address on a trusted origin.',
	'set.k.login-entry.app_login_client_id': 'After sign-in: client ID of the app',
	'set.k.login-entry.app_login_redirect_uri': 'After sign-in: redirect_uri of the app',
	'set.k.login-entry.app_login_redirect_uri.desc': 'One of the app’s registered redirect URIs.',
	'set.k.login-entry.app_login_final_return_to': 'After sign-in: place to open in the app',
	'set.k.login-entry.app_login_final_return_to.desc':
		'A path or address passed to the app in state. It can be left empty.',
	'set.k.login-entry.app_login_scope': 'After sign-in: scopes for the app',
	'set.k.login-entry.saml_login_sp_entity_id': 'After sign-in: entity ID of the service provider',
	'set.k.login-entry.saml_login_relay_state': 'After sign-in: RelayState for the service provider',
	'set.k.login-entry.saml_login_relay_state.desc':
		'Such as the page to open, in at most 80 bytes. It can be left empty.',
	'set.k.security.trusted_redirect_origins': 'Origins trusted as destinations after sign-in',
	'set.k.security.trusted_redirect_origins.desc': 'https origins, separated by commas.',

	'set.k.diagnostic-logging.enabled': 'Record diagnostic logs',
	'set.k.diagnostic-logging.enabled.desc':
		'Keeps detailed logs for investigating problems and for conformance testing.',
	'set.k.diagnostic-logging.log_level': 'Log level recorded',
	'set.k.diagnostic-logging.log_level.desc': 'Logs at this level and above are recorded.',
	'set.k.diagnostic-logging.log_level.debug': 'Debug',
	'set.k.diagnostic-logging.log_level.info': 'Information',
	'set.k.diagnostic-logging.log_level.warn': 'Warning',
	'set.k.diagnostic-logging.log_level.error': 'Error',
	'set.k.diagnostic-logging.http_request_enabled': 'Record HTTP requests',
	'set.k.diagnostic-logging.http_response_enabled': 'Record HTTP responses',
	'set.k.diagnostic-logging.token_validation_enabled': 'Record the steps of ID token validation',
	'set.k.diagnostic-logging.auth_decision_enabled': 'Record authentication results and reasons',
	'set.k.diagnostic-logging.filter_pii': 'Hide personal data in diagnostic logs',
	'set.k.diagnostic-logging.filter_pii.desc':
		'Hides email addresses, phone numbers, names and IP addresses in logs kept with “Everything”. Turn it off only when an investigation needs it.',
	'set.k.diagnostic-logging.storage_mode.default': 'What diagnostic logs keep',
	'set.k.diagnostic-logging.storage_mode.default.full': 'Everything',
	'set.k.diagnostic-logging.storage_mode.default.masked': 'Personal data hidden',
	'set.k.diagnostic-logging.storage_mode.default.minimal': 'The minimum',
	'set.k.diagnostic-logging.storage_mode.by_client': 'What diagnostic logs keep, by app',
	'set.k.diagnostic-logging.retention_days': 'Days diagnostic logs are kept',
	'set.k.diagnostic-logging.sdk_ingest_enabled': 'Accept diagnostic logs from app SDKs',
	'set.k.diagnostic-logging.merged_output_enabled':
		'Export server and SDK diagnostic logs together',
	'set.k.diagnostic-logging.merged_output_enabled.desc':
		'Puts the logs of a session in order of time and shows which side wrote each.',
	'set.k.diagnostic-logging.output_format': 'Diagnostic log format',
	'set.k.diagnostic-logging.output_format.json': 'JSON',
	'set.k.diagnostic-logging.output_format.jsonl': 'JSON Lines',
	'set.k.diagnostic-logging.output_format.text': 'Text',
	'set.k.diagnostic-logging.token_hash_prefix_length':
		'Length of token hashes in diagnostic logs (characters)',
	'set.k.diagnostic-logging.http_safe_headers': 'HTTP headers kept in diagnostic logs',
	'set.k.diagnostic-logging.http_safe_headers.desc':
		'Separated by commas. Authorization and Cookie are never kept.',
	'set.k.diagnostic-logging.http_body_schema_aware':
		'Keep only known fields of bodies in diagnostic logs',
	'set.k.dr-backup.storage_destination_id': 'Backup destination ID',
	'set.k.plugin.enabled': 'Allow external plugins to run',
	'set.k.plugin.enabled.desc':
		'Lets the code of plugins you added run for this tenant. The built-in email, CAPTCHA and authenticator app providers are not affected.',
	'set.k.tenant.audit_profile_id': 'Audit profile ID',
	'set.k.tenant.audit_profile_id.desc': 'Left empty, the environment’s default profile is used.',
	'set.k.tenant.residency_profile_id': 'Data residency profile ID',
	'set.k.tenant.residency_profile_id.desc': 'Left empty, the environment’s default profile is used.'
};

import type { jaAllSettings } from './ja';

export const deAllSettings: Record<keyof typeof jaAllSettings, string> = {
	'allset.search': 'Einstellungen suchen',
	'allset.search.placeholder': 'Name, Beschreibung oder API-Schlüsselname',
	'allset.tenantOnly': 'Nur für diesen Mandanten überschriebene Einstellungen',
	'allset.count': 'Einstellungen: {n}',
	'allset.more': 'Die übrigen {n} anzeigen',
	'allset.open': '{page} öffnen',
	'allset.part.page': 'Auf der eigenen Seite zu ändern',
	'allset.part.manual': 'In dieser Konsole noch nicht änderbar',
	'allset.part.platform': 'Für die ganze Plattform festgelegt',
	'allset.empty.title': 'Keine passenden Einstellungen',
	'allset.empty.body': 'Versuchen Sie andere Suchwörter oder heben Sie die Filter auf.',
	'allset.page.diagnostics': 'Diagnoseprotokolle',
	'allset.page.destinations': 'Speicherort für Sicherungen',

	'set.k.authentication-methods.cache_ttl': 'Zwischenspeicherzeit der Angaben zu Anmeldeverfahren',
	'set.k.authentication-methods.cache_ttl.desc':
		'Wie lange die Liste der verfügbaren Anmeldeverfahren für die Anmeldeoberfläche aufbewahrt wird.',
	'set.k.authentication-methods.invitation.email_verification':
		'Eingeladene E-Mail-Adresse bestätigen',
	'set.k.authentication-methods.invitation.email_verification.desc':
		'Bei Einladungen an eine bestimmte E-Mail-Adresse: ob die Person bei der Registrierung nachweisen muss, dass die Adresse ihr gehört.',
	'set.k.authentication-methods.invitation.email_verification.optional': 'Nicht bestätigen',
	'set.k.authentication-methods.invitation.email_verification.required': 'Bestätigen',
	'set.k.authentication-methods.signup.flow_required':
		'Registrierung nur innerhalb eines Anmeldeablaufs annehmen',
	'set.k.authentication-methods.signup.flow_required.desc':
		'Wenn eingeschaltet, werden Registrierungen mit Passkey, E-Mail-Code oder Authenticator-App nur aus einem laufenden Anmeldeablauf angenommen. Apps mit eigenem Registrierungsformular werden abgewiesen. Registrierungen über einen externen IdP sind nicht betroffen.',
	'set.k.authentication-methods.totp.requirement_policy':
		'Wer eine Authenticator-App (TOTP) einrichten muss',
	'set.k.authentication-methods.totp.requirement_policy.desc':
		'Eine Richtlinie, die das Einrichten einer Authenticator-App je Mandant, Benutzer oder Gruppe freistellt oder vorschreibt.',
	'set.k.credentials.email_code_ttl': 'Gültigkeit des E-Mail-Codes',
	'set.k.credentials.email_code_ttl.desc':
		'Wie lange ein per E-Mail gesendeter Code für Anmeldung, Registrierung oder erneute Authentifizierung gilt.',
	'set.k.assurance.enabled': 'Vertrauensniveaus (AAL und FAL) anwenden',
	'set.k.assurance.enabled.desc':
		'Wendet die Vertrauensniveaus aus NIST SP 800-63-4 auf Autorisierung, Token und Discovery an. Solange dies ausgeschaltet ist, sind die meisten Einstellungen dazu wirkungslos.',
	'set.k.assurance.default_aal': 'Verlangte Stärke der Authentifizierung (AAL)',
	'set.k.assurance.default_aal.desc':
		'Das AAL, das jede Anmeldung erreichen muss. Ab AAL2 wird bei einer schwächeren Anmeldung eine erneute Authentifizierung verlangt (außer bei Gästen).',
	'set.k.assurance.default_aal.AAL1': 'AAL1',
	'set.k.assurance.default_aal.AAL2': 'AAL2',
	'set.k.assurance.default_aal.AAL3': 'AAL3',
	'set.k.assurance.default_fal': 'Verlangter Schutz der Token (FAL)',
	'set.k.assurance.default_fal.desc':
		'FAL1 ist ein gewöhnliches Token, FAL2 ein an einen DPoP-Schlüssel gebundenes Token. FAL3 verlangt zusätzlich eine signierte PAR-Anfrage.',
	'set.k.assurance.default_fal.FAL1': 'FAL1',
	'set.k.assurance.default_fal.FAL2': 'FAL2',
	'set.k.assurance.default_fal.FAL3': 'FAL3',
	'set.k.assurance.default_ial':
		'Identitätsniveau (IAL) der von der Organisation angelegten Konten',
	'set.k.assurance.default_ial.desc':
		'Das IAL, das bei Konten vermerkt wird, die Administratoren, SCIM oder ein CSV-Import anlegen. Gilt für danach angelegte Konten. Wer sich selbst registriert, und Gäste erhalten es nie.',
	'set.k.assurance.default_ial.IAL1': 'IAL1',
	'set.k.assurance.default_ial.IAL2': 'IAL2',
	'set.k.assurance.default_ial.IAL3': 'IAL3',
	'set.k.assurance.scope_aal_requirements': 'Verlangtes AAL je Scope',
	'set.k.assurance.upstream_acr_mappings': 'AAL je acr eines externen IdP',
	'set.k.assurance.outbound_acr_mappings': 'AAL je an Apps gemeldetem acr',
	'set.k.assurance.scope_ial_requirements': 'Verlangtes IAL je Scope',
	'set.k.assurance.ial_assurance_values':
		'Je IAL weitergegebene Nachweiswerte (eduPersonAssurance)',
	'set.k.assurance.saml_authn_context_aal': 'AAL je SAML-AuthnContextClassRef',
	'set.k.assurance.ida_profile': 'Inhalt der geprüften Identitätsdaten (verified_claims)',
	'set.k.assurance.include_in_id_token': 'Stärke der Authentifizierung (acr) in ID-Token aufnehmen',
	'set.k.assurance.include_in_access_token':
		'Stärke der Authentifizierung (acr) und Zeitpunkt in Access-Token aufnehmen',
	'set.k.assurance.fal2_requires_dpop': 'DPoP ab FAL2 verlangen',
	'set.k.assurance.fal2_requires_dpop.desc':
		'Ab FAL2 werden Token-Anfragen ohne DPoP-Nachweis abgewiesen.',
	'set.k.assurance.fal3_requires_par': 'PAR bei FAL3 verlangen',
	'set.k.assurance.fal3_requires_par.desc':
		'Bei FAL3 werden nur von der App signierte PAR-Anfragen angenommen. Abläufe ohne PAR, etwa der Geräteablauf und CIBA, werden abgewiesen.',

	'set.k.authentication-methods.external_providers': 'Eigene externe Anmeldeanbieter',
	'set.k.authentication-methods.external_provider_usage':
		'Wo die externen Anmeldungen verwendet werden können',
	'set.k.tenant.saml_attribute_release_failure_message_mode':
		'Meldung, wenn ein SAML-Pflichtattribut nicht weitergegeben werden kann',
	'set.k.tenant.saml_attribute_release_failure_message_mode.desc':
		'Wie ausführlich der Fehler an den Service Provider standardmäßig ist. Die Einstellung eines Service Providers hat Vorrang.',
	'set.k.tenant.saml_attribute_release_failure_message_mode.generic': 'Nur allgemeine Meldung',
	'set.k.tenant.saml_attribute_release_failure_message_mode.detailed': 'Mit Einzelheiten',
	'set.k.federation.saml_artifact_ttl': 'Gültigkeit des SAML-Artefakts',
	'set.k.federation.saml_artifact_resolution_timeout':
		'Wartezeit bei der Auflösung von SAML-Artefakten',

	'set.k.authentication-methods.human_verification.login_enabled': 'Bot-Schutz: Anmeldung',
	'set.k.authentication-methods.human_verification.login_enabled.desc':
		'Prüft vor der Anmeldung, ob ein Mensch handelt.',
	'set.k.authentication-methods.human_verification.signup_enabled': 'Bot-Schutz: Registrierung',
	'set.k.authentication-methods.human_verification.signup_enabled.desc':
		'Prüft vor der Registrierung, ob ein Mensch handelt.',
	'set.k.authentication-methods.human_verification.reauth_enabled':
		'Bot-Schutz: erneute Authentifizierung',
	'set.k.authentication-methods.human_verification.reauth_enabled.desc':
		'Prüft vor der erneuten Authentifizierung, ob ein Mensch handelt.',
	'set.k.authentication-methods.human_verification.provider': 'Plugin für den Bot-Schutz',
	'set.k.authentication-methods.human_verification.provider.desc':
		'Die ID des Plugins, das die Prüfung vornimmt.',
	'set.k.authentication-methods.human_verification.pow_max_number':
		'Lite-Anmeldeoberfläche: Schwierigkeit der Rechenaufgabe',
	'set.k.authentication-methods.human_verification.pow_max_number.desc':
		'Die größte Zahl in der Aufgabe, die der Browser löst; im Schnitt probiert er etwa die Hälfte. Je größer sie ist, desto länger brauchen langsame Geräte.',
	'set.k.authentication-methods.human_verification.pow_challenge_ttl':
		'Lite-Anmeldeoberfläche: Gültigkeit der Rechenaufgabe (Sekunden)',
	'set.k.authentication-methods.human_verification.pow_issue_per_ip_per_minute':
		'Lite-Anmeldeoberfläche: Rechenaufgaben je IP-Adresse und Minute',
	'set.k.authentication-methods.human_verification.pow_issue_per_tenant_per_minute':
		'Lite-Anmeldeoberfläche: Rechenaufgaben im ganzen Mandanten je Minute',
	'set.k.authentication-methods.human_verification.lite_txn_per_ip_per_minute':
		'Lite-Anmeldeoberfläche: begonnene Anmeldungen je IP-Adresse und Minute',
	'set.k.authentication-methods.human_verification.lite_txn_per_tenant_per_minute':
		'Lite-Anmeldeoberfläche: begonnene Anmeldungen im ganzen Mandanten je Minute',
	'set.k.authentication-methods.human_verification.lite_txn_per_browser':
		'Lite-Anmeldeoberfläche: gleichzeitige Anmeldungen je Browser',
	'set.k.rate_limit.strict': 'API-Ratenbegrenzung: sensible Vorgänge',
	'set.k.rate_limit.strict.desc':
		'Wie viele Anfragen etwa zum Ausstellen von Token oder Registrieren von Apps je Zeitraum angenommen werden.',
	'set.k.rate_limit.strict_window_seconds':
		'API-Ratenbegrenzung: sensible Vorgänge, Zeitraum (Sekunden)',
	'set.k.rate_limit.moderate': 'API-Ratenbegrenzung: gewöhnliche Vorgänge',
	'set.k.rate_limit.moderate_window_seconds':
		'API-Ratenbegrenzung: gewöhnliche Vorgänge, Zeitraum (Sekunden)',
	'set.k.rate_limit.lenient': 'API-Ratenbegrenzung: öffentliche Informationen',
	'set.k.rate_limit.lenient.desc':
		'Wie oft etwa Discovery und öffentliche Schlüssel (JWKS) je Zeitraum gelesen werden können.',
	'set.k.rate_limit.lenient_window_seconds':
		'API-Ratenbegrenzung: öffentliche Informationen, Zeitraum (Sekunden)',
	'set.k.rate_limit.public_read': 'API-Ratenbegrenzung: Startdaten der Oberfläche',
	'set.k.rate_limit.public_read_window_seconds':
		'API-Ratenbegrenzung: Startdaten der Oberfläche, Zeitraum (Sekunden)',
	'set.k.rate_limit.login_start': 'API-Ratenbegrenzung: Beginn einer Anmeldung',
	'set.k.rate_limit.login_start_window_seconds':
		'API-Ratenbegrenzung: Beginn einer Anmeldung, Zeitraum (Sekunden)',
	'set.k.rate_limit.send_challenge': 'API-Ratenbegrenzung: Versand von Codes',
	'set.k.rate_limit.send_challenge_window_seconds':
		'API-Ratenbegrenzung: Versand von Codes, Zeitraum (Sekunden)',
	'set.k.rate_limit.loadtest': 'API-Ratenbegrenzung: Lasttests',
	'set.k.rate_limit.loadtest_window_seconds': 'API-Ratenbegrenzung: Lasttests, Zeitraum (Sekunden)',
	'set.k.rate_limit.admin_write': 'API-Ratenbegrenzung: Änderungen über die Admin-API',
	'set.k.rate_limit.admin_write.desc':
		'Wie viele Änderungen jeder Administrator, jede Maschine und jeder Agent je Zeitraum über die Admin-API vornehmen kann.',
	'set.k.rate_limit.admin_write_window_seconds':
		'API-Ratenbegrenzung: Änderungen über die Admin-API, Zeitraum (Sekunden)',

	'set.k.session.backchannel_enabled': 'Back-Channel-Logout verwenden',
	'set.k.session.backchannel_enabled.desc':
		'Teilt den verwendeten Apps direkt vom Server aus mit, dass sich die Person abgemeldet hat.',
	'set.k.session.frontchannel_enabled': 'Front-Channel-Logout verwenden',
	'set.k.session.frontchannel_enabled.desc':
		'Beim Abmelden lädt der Browser die Abmeldeseiten der verwendeten Apps.',
	'set.k.session.session_management_enabled': 'OIDC Session Management verwenden',
	'set.k.session.session_management_enabled.desc':
		'Ist auch „Iframe zur Sitzungsprüfung veröffentlichen“ eingeschaltet, nennt Discovery die Adresse des Iframes.',
	'set.k.session.check_session_iframe_enabled': 'Iframe zur Sitzungsprüfung veröffentlichen',
	'set.k.session.check_session_iframe_enabled.desc':
		'Nennt in Discovery das Iframe, mit dem Apps Änderungen des Anmeldestatus bemerken.',
	'set.k.session.logout_webhook_enabled': 'Webhooks bei Abmeldung senden',
	'set.k.session.logout_webhook_enabled.desc':
		'Benachrichtigt Apps, die eine Webhook-Adresse für Abmeldungen registriert haben.',
	'set.k.session.backchannel_include_sub':
		'Benutzer-ID in Back-Channel-Benachrichtigungen aufnehmen',
	'set.k.session.backchannel_include_sid':
		'Sitzungs-ID in Back-Channel-Benachrichtigungen aufnehmen',
	'set.k.session.backchannel_include_sid.desc':
		'Apps, die die Sitzungs-ID verlangen, erhalten sie auch, wenn dies ausgeschaltet ist.',
	'set.k.session.logout_webhook_include_sub': 'Benutzer-ID in Abmelde-Webhooks aufnehmen',
	'set.k.session.logout_webhook_include_sid': 'Sitzungs-ID in Abmelde-Webhooks aufnehmen',

	'set.k.oauth.response_types_supported': 'Angenommene Response Types',
	'set.k.oauth.auth_code_ttl': 'Gültigkeit des Autorisierungscodes',
	'set.k.oauth.auth_code_ttl.desc':
		'Wie lange eine App den Autorisierungscode gegen Token eintauschen kann. Kürzer ist sicherer.',
	'set.k.oauth.state_expiry': 'Gültigkeit von state',
	'set.k.oauth.nonce_expiry': 'Gültigkeit von nonce',
	'set.k.oauth.max_codes_per_user': 'Höchstzahl der Autorisierungscodes je Benutzer',
	'set.k.oauth.max_codes_per_user.desc':
		'Wie viele Autorisierungscodes ein Benutzer gleichzeitig haben kann. Schützt vor Angriffen mit massenhaft angeforderten Codes.',
	'set.k.oauth.par_default_ttl': 'Gültigkeit der PAR-request_uri',
	'set.k.oauth.par_fapi_ttl': 'Gültigkeit der PAR-request_uri (FAPI)',
	'set.k.oauth.par_fapi_ttl.desc':
		'Die Gültigkeit unter FAPI (höchstens 60 Sekunden). Bei 0 gilt die gewöhnliche Gültigkeit.',
	'set.k.oauth.https_request_uri_enabled': 'https-request_uri annehmen',
	'set.k.oauth.https_request_uri_enabled.desc':
		'Authrim darf ein Request Object abrufen, das eine App veröffentlicht.',
	'set.k.oauth.https_request_uri_allowed_domains': 'Zugelassene Domains für request_uri',
	'set.k.oauth.https_request_uri_allowed_domains.desc':
		'Durch Kommas getrennt. Bleibt das Feld leer, wird jede Domain angenommen.',
	'set.k.oauth.https_request_uri_max_size': 'Höchstgröße eines abgerufenen Request Objects (Byte)',
	'set.k.oauth.https_request_uri_timeout_ms': 'Wartezeit beim Abruf einer request_uri',
	'set.k.security.dpop_nonce_resource_overrides': 'DPoP-Nonce je Ressource',
	'set.k.security.dpop_nonce_resource_overrides.desc':
		'true oder false je Ressourcen-URI. Für die hier genannten Ressourcen hat dies Vorrang vor der Einstellung des Mandanten.',
	'set.k.security.fapi_client_assertion_audience':
		'Zugelassene Zielgruppe (aud) in Client Assertions',
	'set.k.security.fapi_client_assertion_audience.desc':
		'Die Zielgruppe der bei PAR empfangenen Client Assertions. FAPI 2.0 lässt nur den Aussteller zu.',
	'set.k.security.fapi_client_assertion_audience.endpoint_or_issuer': 'Endpunkt oder Aussteller',
	'set.k.security.fapi_client_assertion_audience.issuer': 'Nur Aussteller',
	'set.k.security.fapi_message_signing_enabled': 'FAPI 2.0 Message Signing anwenden',
	'set.k.security.fapi_message_signing_enabled.desc':
		'Verlangt Signaturen für Request Objects und Autorisierungsantworten. Apps, die das nicht unterstützen, funktionieren dann nicht mehr.',
	'set.k.security.request_object_signing_algs':
		'Nachrichtensignatur: zugelassene Algorithmen für Request Objects',
	'set.k.security.request_object_signing_algs.desc': 'Durch Kommas getrennt.',
	'set.k.security.authorization_signing_algs':
		'Nachrichtensignatur: zugelassene Algorithmen für Autorisierungsantworten',
	'set.k.security.authorization_signing_algs.desc':
		'Durch Kommas getrennt. Bleibt das Feld leer, ist jeder von einer App registrierte Algorithmus zugelassen.',
	'set.k.security.default_authorization_signing_alg':
		'Standardalgorithmus für signierte Autorisierungsantworten',
	'set.k.security.default_authorization_signing_alg.desc':
		'Für signierte Autorisierungsantworten an Apps, die keinen Algorithmus registriert haben.',
	'set.k.security.default_authorization_signing_alg.RS256': 'RS256',
	'set.k.security.default_authorization_signing_alg.ES256': 'ES256',
	'set.k.security.default_authorization_signing_alg.PS256': 'PS256',
	'set.k.security.request_object_max_age_seconds':
		'Nachrichtensignatur: Höchstalter eines Request Objects (Sekunden)',
	'set.k.security.request_object_max_lifetime_seconds':
		'Nachrichtensignatur: längste Gültigkeit eines Request Objects (Sekunden)',
	'set.k.security.request_object_clock_skew_seconds':
		'Nachrichtensignatur: zulässige Uhrabweichung (Sekunden)',
	'set.k.feature.enable_rar': 'Rich Authorization Requests (RAR) verwenden',
	'set.k.feature.enable_rar.desc':
		'Apps können mit authorization_details (RFC 9396) fein abgestufte Berechtigungen anfordern.',
	'set.k.feature.enable_client_credentials': 'Client Credentials verwenden',
	'set.k.feature.enable_client_credentials.desc':
		'Apps können Token für sich selbst erhalten, ohne dass ein Benutzer beteiligt ist.',
	'set.k.tokens.exchange_allowed_subject_token_types': 'Token-Austausch: angenommene Token-Arten',
	'set.k.tokens.exchange_allowed_subject_token_types.desc':
		'access_token, jwt und id_token, durch Kommas getrennt. Refresh-Token werden nie angenommen.',
	'set.k.limits.token_exchange_max_resource_params':
		'Token-Austausch: Höchstzahl der resource-Parameter',
	'set.k.limits.token_exchange_max_audience_params':
		'Token-Austausch: Höchstzahl der audience-Parameter',
	'set.k.feature.enable_id_jag': 'ID-JAG ausstellen',
	'set.k.feature.enable_id_jag.desc':
		'Beim Token-Austausch können Identity Assertion Authorization Grants (ID-JAG) ausgestellt werden.',
	'set.k.tokens.id_jag_allowed_issuers': 'ID-JAG: vertrauenswürdige Aussteller',
	'set.k.tokens.id_jag_max_token_lifetime': 'ID-JAG: längste Gültigkeit (Sekunden)',
	'set.k.tokens.id_jag_include_tenant_claim': 'ID-JAG: Mandanten-Claim aufnehmen',
	'set.k.tokens.id_jag_require_confidential_client': 'ID-JAG: nur an vertrauliche Apps ausstellen',
	'set.k.oauth.userinfo_require_openid': 'Scope openid für UserInfo verlangen',
	'set.k.oauth.userinfo_require_openid.desc':
		'Ausgeschaltet weicht das Verhalten von der OpenID-Connect-Spezifikation ab.',
	'set.k.tenant.browser_public_client_mode': 'Umgang von Browser-Apps mit Token',
	'set.k.tenant.browser_public_client_mode.desc':
		'Der Standard für die Oberflächen von Authrim. Eigene Browser-Apps sind streng, sofern nichts anderes festgelegt ist.',
	'set.k.tenant.browser_public_client_mode.strict': 'Streng (ohne Rückgriff auf Cookies)',
	'set.k.tenant.browser_public_client_mode.cookie_fallback': 'Bei Bedarf Cookies verwenden',
	'set.k.tokens.introspection_strict_validation': 'Token bei der Introspection streng prüfen',
	'set.k.tokens.introspection_expected_audience':
		'Bei der Introspection erwartete Zielgruppe (aud)',
	'set.k.tokens.introspection_expected_audience.desc':
		'Token, deren Zielgruppe diesen Wert nicht enthält, werden als inaktiv gemeldet. Bleibt das Feld leer, wird nicht geprüft.',
	'set.k.oauth.error_response_format': 'Format der Fehlerantworten',
	'set.k.oauth.error_response_format.oauth': 'OAuth-Standardformat',
	'set.k.oauth.error_response_format.problem_details': 'Problem Details (RFC 7807)',
	'set.k.oauth.error_id_mode': 'Wann Fehler eine ID erhalten',
	'set.k.oauth.error_id_mode.desc':
		'Mit der ID lässt sich der Fehler bei Rückfragen in den Protokollen finden.',
	'set.k.oauth.error_id_mode.all': 'Alle Fehler',
	'set.k.oauth.error_id_mode.5xx': 'Nur Serverfehler (5xx)',
	'set.k.oauth.error_id_mode.security_only': 'Nur Sicherheitsfehler',
	'set.k.oauth.error_id_mode.none': 'Nie',
	'set.k.oauth.error_locale': 'Sprache der Fehlerbeschreibungen',
	'set.k.oauth.error_locale.en': 'Englisch',
	'set.k.oauth.error_locale.ja': 'Japanisch',
	'set.k.device_flow.expires_in': 'Geräteablauf: Gültigkeit des Codes',
	'set.k.device_flow.expires_in.desc':
		'Wie lange ein auf einem Gerät wie einem Fernseher angezeigter Code gilt. Gilt für danach ausgestellte Codes.',
	'set.k.device_flow.user_code_charset': 'Geräteablauf: Zeichen im Code',
	'set.k.device_flow.user_code_charset.desc':
		'Je weniger Zeichen zur Wahl stehen, desto länger muss der Code sein: mindestens 7 bei Buchstaben und Ziffern, 8 bei Konsonanten, 11 bei Ziffern.',
	'set.k.device_flow.user_code_charset.BASE31':
		'Buchstaben und Ziffern (ohne verwechselbare Zeichen)',
	'set.k.device_flow.user_code_charset.BASE20': 'Nur Konsonanten',
	'set.k.device_flow.user_code_charset.NUMERIC': 'Nur Ziffern',
	'set.k.device_flow.user_code_length': 'Geräteablauf: Länge des Codes (Zeichen)',
	'set.k.device_flow.poll_interval': 'Geräteablauf: Abstand zwischen Abfragen des Geräts',
	'set.k.device_flow.max_poll_count': 'Geräteablauf: Höchstzahl der Abfragen des Geräts',
	'set.k.device_flow.max_poll_count.desc':
		'Darüber hinaus wird der Code ungültig. Braucht ein Gerät, das den Abstand einhält, mehr Abfragen, gilt diese Zahl.',
	'set.k.device_flow.slow_down_increment':
		'Geräteablauf: Verlängerung des Abstands nach zu früher Abfrage',
	'set.k.device_flow.slow_down_increment.desc':
		'Mindestens 5 Sekunden (RFC 8628). Übliche Geräte verlängern jeweils um 5 Sekunden; belassen Sie es ohne besonderen Grund dabei.',
	'set.k.device_flow.min_expires_in': 'Geräteablauf: kürzeste Gültigkeit',
	'set.k.device_flow.max_expires_in': 'Geräteablauf: längste Gültigkeit',
	'set.k.device_flow.min_interval': 'Geräteablauf: kürzester Abstand zwischen Abfragen',
	'set.k.device_flow.max_interval': 'Geräteablauf: längster Abstand zwischen Abfragen',
	'set.k.ciba.expires_in': 'CIBA: Gültigkeit der Anfrage',
	'set.k.ciba.expires_in.desc':
		'Wie lange auf die Freigabe an einem anderen Gerät gewartet wird, wenn die App keine Zeit angibt.',
	'set.k.ciba.binding_message_required': 'CIBA: Bestätigungstext (binding_message) verlangen',
	'set.k.ciba.binding_message_required.desc':
		'Weist Anfragen ohne Text für die freigebende Person ab.',
	'set.k.ciba.user_code_enabled': 'CIBA: Benutzercode annehmen',
	'set.k.ciba.user_code_enabled.desc':
		'Der Code wird der freigebenden Person angezeigt, von Authrim aber nicht geprüft. Ausgeschaltet werden Anfragen mit Code abgewiesen.',
	'set.k.ciba.poll_interval': 'CIBA: Abstand zwischen Abfragen der App',
	'set.k.ciba.max_poll_count': 'CIBA: Höchstzahl der Abfragen der App',
	'set.k.ciba.max_poll_count.desc':
		'Darüber hinaus wird die Anfrage ungültig. Braucht eine App, die den Abstand einhält, mehr Abfragen, gilt diese Zahl.',
	'set.k.ciba.slow_down_increment': 'CIBA: Verlängerung des Abstands nach zu früher Abfrage',
	'set.k.ciba.slow_down_increment.desc':
		'Mindestens 5 Sekunden. Übliche Apps verlängern jeweils um 5 Sekunden; belassen Sie es ohne besonderen Grund dabei.',
	'set.k.ciba.min_expires_in': 'CIBA: kürzeste Gültigkeit',
	'set.k.ciba.max_expires_in': 'CIBA: längste Gültigkeit',
	'set.k.ciba.min_interval': 'CIBA: kürzester Abstand zwischen Abfragen',
	'set.k.ciba.max_interval': 'CIBA: längster Abstand zwischen Abfragen',
	'set.k.ciba.max_binding_message_length': 'CIBA: Höchstlänge des Bestätigungstexts (Zeichen)',
	'set.k.ciba.ping_notification_timeout_ms': 'CIBA: Wartezeit auf die Antwort auf einen Ping',
	'set.k.ciba.ping_notification_timeout_ms.desc':
		'Die freigebende Person wartet am Bildschirm auf diese Antwort. Wählen Sie die Zeit nicht zu lang.',
	'set.k.ciba.push_notification_timeout_ms': 'CIBA: Wartezeit auf die Antwort auf einen Push',
	'set.k.dcr.enabled': 'Dynamische Registrierung von Apps (DCR) annehmen',
	'set.k.dcr.enabled.desc':
		'Apps können sich unter /register selbst registrieren. Ausgeschaltet wird jede Anfrage abgewiesen.',
	'set.k.dcr.require_initial_access_token':
		'Dynamische Registrierung: Initial Access Token verlangen',
	'set.k.dcr.require_initial_access_token.desc': 'Ausgeschaltet kann jeder eine App registrieren.',
	'set.k.dcr.scope_restriction_enabled':
		'Dynamische Registrierung: Apps auf ihre registrierten Scopes beschränken',
	'set.k.dcr.allow_duplicate_software_id':
		'Dynamische Registrierung: mehrfache software_id zulassen',
	'set.k.dcr.default_audience': 'Dynamische Registrierung: Standard-Audience',
	'set.k.dcr.default_audience.desc':
		'Erhalten Client-Credentials- und CIBA-Apps, die sich ohne Ziel registrieren. Bereits registrierte Apps ändern sich nicht. Bleibt das Feld leer, wird nichts gesetzt.',
	'set.k.dcr.default_resource': 'Dynamische Registrierung: Standard-Resource',
	'set.k.dcr.default_resource.desc':
		'Eine https-URI für Client-Credentials- und CIBA-Apps, die sich ohne Ziel registrieren. Bereits registrierte Apps ändern sich nicht. Bleibt das Feld leer, wird nichts gesetzt.',
	'set.k.discovery.claims_supported': 'In Discovery genannte Claims',
	'set.k.discovery.claims_supported.desc':
		'Durch Kommas getrennt. Bleibt das Feld leer, werden die Claims genannt, die Authrim ausstellen kann.',
	'set.k.discovery.acr_values_supported': 'In Discovery genannte acr-Werte',
	'set.k.discovery.acr_values_supported.desc': 'Durch Kommas getrennt.',
	'set.k.oauth.token_endpoint_auth_methods_supported':
		'In Discovery genannte Verfahren der Client-Authentifizierung',
	'set.k.feature.enable_ai_scopes': 'KI-Scopes in Discovery nennen',
	'set.k.feature.enable_ai_scopes.desc': 'Nennt ai:read, ai:write, ai:execute und ai:admin.',

	'set.k.feature.enable_sd_jwt': 'SD-JWT-ID-Token ausstellen',
	'set.k.feature.enable_sd_jwt.desc':
		'Apps erhalten auf Anforderung ein ID-Token, dessen Angaben einzeln offengelegt werden können (RFC 9901).',
	'set.k.feature.enable_policy_logging': 'Berechtigungsentscheidungen protokollieren',
	'set.k.feature.enable_policy_logging.desc':
		'Hält fest, wessen Berechtigung geprüft wurde, welche es war und welche Regel entschieden hat.',
	'set.k.feature.enable_policy_embedding': 'Berechtigungen in Access-Token aufnehmen',
	'set.k.limits.max_embedded_permissions': 'Höchstzahl der Berechtigungen im Access-Token',
	'set.k.limits.max_resource_permissions': 'Höchstzahl der Ressourcenberechtigungen je Benutzer',
	'set.k.limits.check_api_batch_size': 'Höchstzahl der Prüfungen je Check-API-Anfrage',
	'set.k.feature.enable_ai_ephemeral_auth': 'Temporäres Mandantenprofil für KI zulassen',
	'set.k.feature.enable_custom_claim_schemas': 'Eigene Claims an Apps weitergeben',
	'set.k.feature.enable_custom_claim_schemas.desc':
		'Nimmt die im Schema definierten Claims in ID-Token, UserInfo und digitale Nachweise auf.',
	'set.k.feature.enable_custom_claim_schemas_introspection':
		'Eigene Claims auch bei der Introspection zurückgeben',
	'set.k.feature.enable_custom_claims': 'Regeln für Token-Claims anwenden',
	'set.k.feature.enable_custom_claims.desc':
		'Nimmt die von den Regeln erzeugten Claims in Access-Token auf.',
	'set.k.limits.custom_claim_schemas_max_per_target':
		'Höchstzahl der auf einmal weitergegebenen eigenen Claims',
	'set.k.limits.max_custom_claims': 'Höchstzahl der eigenen Claims im ID-Token',

	'set.k.account-lifecycle.guest.deletion_enabled': 'Gastkonten automatisch löschen',
	'set.k.account-lifecycle.guest.deletion_enabled.desc':
		'Gilt für Gäste, die nach dem Einschalten angelegt werden. Bestehende Konten werden nicht gelöscht.',
	'set.k.account-lifecycle.guest.deletion_after_days': 'Tage bis zum Löschen eines Gasts',
	'set.k.account-lifecycle.guest.deletion_after_days.desc':
		'Gezählt ab dem Anlegen des Kontos, nicht ab der letzten Verwendung.',
	'set.k.account-lifecycle.guest.upgrade_enabled': 'Gästen ein vollwertiges Konto ermöglichen',
	'set.k.account-lifecycle.guest.upgrade_enabled.desc':
		'Ein Gast kann ein Anmeldeverfahren hinzufügen und dasselbe Konto behalten.',
	'set.k.account-lifecycle.guest.upgrade_hold_minutes':
		'Wartezeit der Löschung, während ein Gast umgewandelt wird (Minuten)',
	'set.k.account-lifecycle.registration.cleanup_enabled':
		'Nicht abgeschlossene Registrierungen löschen',
	'set.k.account-lifecycle.registration.cleanup_enabled.desc':
		'Löscht die Konten abgebrochener Registrierungen nach Ablauf der Frist (alle 6 Stunden).',
	'set.k.account-lifecycle.registration.pending_ttl_hours':
		'Stunden bis zum Löschen einer nicht abgeschlossenen Registrierung',
	'set.k.account-lifecycle.registration.pending_ttl_hours.desc':
		'Danach ist eine neue Registrierung mit derselben E-Mail-Adresse möglich.',
	'set.k.account-lifecycle.registration.cleanup_max_per_run':
		'Höchstzahl gelöschter Registrierungen je Durchlauf',
	'set.k.account-lifecycle.registration.cleanup_time_budget_seconds':
		'Zeit für das Löschen nicht abgeschlossener Registrierungen je Durchlauf (Sekunden)',
	'set.k.account-lifecycle.deletion.tombstone_retention_days':
		'Aufbewahrung des Löschvermerks eines Kontos (Tage)',
	'set.k.account-lifecycle.deletion.tombstone_retention_days.desc':
		'Der Vermerk nennt Zeitpunkt, Urheber und Grund. Gilt für danach gelöschte Konten.',
	'set.k.account-lifecycle.deletion.block_reregistration':
		'Neue Konten für gelöschte E-Mail-Adressen abweisen',
	'set.k.account-lifecycle.deletion.block_reregistration.desc':
		'Solange der Löschvermerk besteht, können weder die Person selbst noch Administratoren ein Konto mit derselben Adresse anlegen. Die Ablehnung verrät nicht, dass das Konto gelöscht wurde.',
	'set.k.credential-enrolment.link_ttl_seconds':
		'Gültigkeit des Links zur Passkey-Registrierung (Sekunden)',
	'set.k.credential-enrolment.link_ttl_seconds.desc':
		'Wie lange ein von Administratoren ausgestellter Link gilt. Kürzer ist sicherer.',
	'set.k.credential-enrolment.min_issued_at_ms':
		'Vor diesem Zeitpunkt ausgestellte Links zur Passkey-Registrierung abweisen (Millisekunden)',
	'set.k.credential-enrolment.min_issued_at_ms.desc':
		'In Millisekunden seit dem 1. Januar 1970 (UTC). Macht frühere Links nach einem Umzug in ein anderes Rechenzentrum ungültig. Bei 0 wird keiner abgewiesen.',
	'set.k.support_ops.allow_self_approval':
		'Support-Vorgänge: Freigabe der eigenen Anfrage zulassen',
	'set.k.support_ops.allow_self_approval.desc':
		'Lassen Sie dies ausgeschaltet, wenn das Vier-Augen-Prinzip gilt.',
	'set.k.support_ops.duty_separation': 'Support-Vorgänge: Aufgabentrennung',
	'set.k.support_ops.duty_separation.requester_approver': 'Anfrage und Freigabe trennen',
	'set.k.support_ops.duty_separation.requester_approver_executor':
		'Anfrage, Freigabe und Ausführung trennen',

	'set.k.tenant.logo_uri': 'Adresse des Mandantenlogos',
	'set.k.login-ui.brand_name': 'Markenname',
	'set.k.login-ui.header_name': 'Name in der Kopfzeile',
	'set.k.login-ui.logo_url': 'Adresse des Logos der Anmeldeoberfläche',
	'set.k.login-ui.logo_display': 'Anzeige des Logos',
	'set.k.login-ui.logo_display.auto': 'Bild, falls vorhanden, sonst Text',
	'set.k.login-ui.logo_display.image': 'Bild',
	'set.k.login-ui.logo_display.text': 'Text',
	'set.k.login-ui.logo_display.hidden': 'Ausgeblendet',
	'set.k.login-ui.favicon_url': 'Adresse des Favicons',
	'set.k.login-ui.brand_panel_title': 'Überschrift des Markenbereichs',
	'set.k.login-ui.brand_panel_text': 'Text des Markenbereichs',
	'set.k.login-ui.supported_locales': 'Wählbare Sprachen der Anmeldeoberfläche',
	'set.k.login-ui.default_locale': 'Standardsprache der Anmeldeoberfläche',
	'set.k.login-ui.primary_locales': 'Zuerst aufgeführte Sprachen',
	'set.k.login-ui.show_english_language_names': 'Sprachnamen auf Englisch ergänzen',
	'set.k.login-ui.custom_blocks': 'Eigene Inhalte',
	'set.k.login-ui.lite_mode': 'Lite-Anmeldeoberfläche',
	'set.k.login-ui.lite_mode.off': 'Nicht verwenden',
	'set.k.login-ui.lite_mode.always': 'Immer verwenden',
	'set.k.login-ui.lite_logo': 'Lite-Anmeldeoberfläche: Logo',
	'set.k.feature.enable_flow_engine': 'Ablaufsteuerung verwenden',
	'set.k.feature.enable_flow_engine.desc':
		'Der Server stellt die Schritte der Anmeldeoberfläche zusammen. Ausgeschaltet gilt der gewöhnliche OIDC-Ablauf.',
	'set.k.tenant.ui_base_url': 'Adresse der Anmeldeoberfläche',
	'set.k.tenant.ui_base_url.desc':
		'Für den Betrieb der Anmeldeoberfläche an einem anderen Ort. Zulässig sind nur der Origin des Ausstellers und zugelassene Origins. Die eigene Adresse einer App hat Vorrang.',
	'set.k.tenant.ui_login_path': 'Pfad der Anmeldeseite',
	'set.k.tenant.ui_consent_path': 'Pfad der Einwilligungsseite',
	'set.k.tenant.ui_reauth_path': 'Pfad der Seite zur erneuten Authentifizierung',
	'set.k.tenant.ui_error_path': 'Pfad der Fehlerseite',
	'set.k.tenant.ui_device_path': 'Pfad der Seite für den Gerätecode',
	'set.k.tenant.ui_device_authorize_path': 'Pfad der Seite zur Gerätefreigabe',
	'set.k.tenant.ui_logout_complete_path': 'Pfad der Seite zum Abschluss der Abmeldung',
	'set.k.tenant.ui_logged_out_path': 'Pfad der Seite nach der Abmeldung',
	'set.k.tenant.ui_register_path': 'Pfad der Registrierungsseite',
	'set.k.self-service.account_page_enabled': 'Kontoseite verwenden',
	'set.k.self-service.account_page_enabled.desc':
		'Veröffentlicht die Seite, auf der Benutzer ihr Profil und ihre Anmeldeverfahren verwalten.',
	'set.k.self-service.account_page_path': 'Pfad der Kontoseite',
	'set.k.self-service.reauth_ttl_seconds':
		'Zeit zum Ändern der Anmeldeverfahren ohne erneute Authentifizierung (Sekunden)',
	'set.k.self-service.reauth_ttl_seconds.desc':
		'Ist diese Zeit seit der Anmeldung vergangen, wird vor dem Registrieren eines Passkeys oder Ändern der E-Mail-Adresse eine erneute Authentifizierung verlangt. Kürzer ist sicherer.',
	'set.k.login-entry.post_login_behavior': 'Nach der Anmeldung geöffnete Seite',
	'set.k.login-entry.post_login_behavior.desc':
		'Wohin es nach einer direkten Anmeldung an der Anmeldeoberfläche geht. Anmeldungen aus einer App führen wie bisher zur App zurück.',
	'set.k.login-entry.post_login_behavior.home': 'Startseite',
	'set.k.login-entry.post_login_behavior.account': 'Kontoseite',
	'set.k.login-entry.post_login_behavior.custom_url': 'Angegebene Adresse',
	'set.k.login-entry.post_login_behavior.app_login': 'OIDC-App',
	'set.k.login-entry.post_login_behavior.saml_login': 'SAML-Service-Provider',
	'set.k.login-entry.post_login_redirect_url': 'Nach der Anmeldung: Adresse',
	'set.k.login-entry.post_login_redirect_url.desc':
		'Gilt, wenn als Ziel „Angegebene Adresse“ gewählt ist. Ein Pfad oder eine https-Adresse auf einem vertrauenswürdigen Origin.',
	'set.k.login-entry.app_login_client_id': 'Nach der Anmeldung: Client-ID der App',
	'set.k.login-entry.app_login_redirect_uri': 'Nach der Anmeldung: redirect_uri der App',
	'set.k.login-entry.app_login_redirect_uri.desc':
		'Eine der für die App registrierten Redirect-URIs.',
	'set.k.login-entry.app_login_final_return_to': 'Nach der Anmeldung: Ziel in der App',
	'set.k.login-entry.app_login_final_return_to.desc':
		'Ein Pfad oder eine Adresse, die der App in state übergeben wird. Das Feld kann leer bleiben.',
	'set.k.login-entry.app_login_scope': 'Nach der Anmeldung: Scopes für die App',
	'set.k.login-entry.saml_login_sp_entity_id':
		'Nach der Anmeldung: Entity-ID des Service Providers',
	'set.k.login-entry.saml_login_relay_state':
		'Nach der Anmeldung: RelayState für den Service Provider',
	'set.k.login-entry.saml_login_relay_state.desc':
		'Etwa die zu öffnende Seite, höchstens 80 Byte. Das Feld kann leer bleiben.',
	'set.k.security.trusted_redirect_origins':
		'Vertrauenswürdige Origins als Ziel nach der Anmeldung',
	'set.k.security.trusted_redirect_origins.desc': 'https-Origins, durch Kommas getrennt.',

	'set.k.diagnostic-logging.enabled': 'Diagnoseprotokolle aufzeichnen',
	'set.k.diagnostic-logging.enabled.desc':
		'Hält ausführliche Protokolle für die Fehlersuche und für Konformitätstests fest.',
	'set.k.diagnostic-logging.log_level': 'Aufgezeichnete Protokollstufe',
	'set.k.diagnostic-logging.log_level.desc':
		'Aufgezeichnet werden Einträge ab der gewählten Stufe.',
	'set.k.diagnostic-logging.log_level.debug': 'Debug',
	'set.k.diagnostic-logging.log_level.info': 'Information',
	'set.k.diagnostic-logging.log_level.warn': 'Warnung',
	'set.k.diagnostic-logging.log_level.error': 'Fehler',
	'set.k.diagnostic-logging.http_request_enabled': 'HTTP-Anfragen aufzeichnen',
	'set.k.diagnostic-logging.http_response_enabled': 'HTTP-Antworten aufzeichnen',
	'set.k.diagnostic-logging.token_validation_enabled': 'Schritte der ID-Token-Prüfung aufzeichnen',
	'set.k.diagnostic-logging.auth_decision_enabled':
		'Ergebnis und Grund der Authentifizierung aufzeichnen',
	'set.k.diagnostic-logging.filter_pii':
		'Personenbezogene Daten in Diagnoseprotokollen unkenntlich machen',
	'set.k.diagnostic-logging.filter_pii.desc':
		'Macht E-Mail-Adressen, Telefonnummern, Namen und IP-Adressen in Protokollen unkenntlich, die mit „Alles“ gespeichert werden. Nur ausschalten, wenn eine Untersuchung es erfordert.',
	'set.k.diagnostic-logging.storage_mode.default': 'Inhalt der Diagnoseprotokolle',
	'set.k.diagnostic-logging.storage_mode.default.full': 'Alles',
	'set.k.diagnostic-logging.storage_mode.default.masked':
		'Personenbezogene Daten unkenntlich gemacht',
	'set.k.diagnostic-logging.storage_mode.default.minimal': 'Nur das Nötigste',
	'set.k.diagnostic-logging.storage_mode.by_client': 'Inhalt der Diagnoseprotokolle je App',
	'set.k.diagnostic-logging.retention_days': 'Aufbewahrung der Diagnoseprotokolle (Tage)',
	'set.k.diagnostic-logging.sdk_ingest_enabled':
		'Diagnoseprotokolle von den SDKs der Apps annehmen',
	'set.k.diagnostic-logging.merged_output_enabled':
		'Diagnoseprotokolle von Server und SDK gemeinsam ausgeben',
	'set.k.diagnostic-logging.merged_output_enabled.desc':
		'Ordnet die Einträge einer Sitzung zeitlich und zeigt, welche Seite sie geschrieben hat.',
	'set.k.diagnostic-logging.output_format': 'Format der Diagnoseprotokolle',
	'set.k.diagnostic-logging.output_format.json': 'JSON',
	'set.k.diagnostic-logging.output_format.jsonl': 'JSON Lines',
	'set.k.diagnostic-logging.output_format.text': 'Text',
	'set.k.diagnostic-logging.token_hash_prefix_length':
		'Länge der Token-Hashes in Diagnoseprotokollen (Zeichen)',
	'set.k.diagnostic-logging.http_safe_headers': 'In Diagnoseprotokollen gespeicherte HTTP-Header',
	'set.k.diagnostic-logging.http_safe_headers.desc':
		'Durch Kommas getrennt. Authorization und Cookie werden nie gespeichert.',
	'set.k.diagnostic-logging.http_body_schema_aware':
		'Von Inhalten nur bekannte Felder in Diagnoseprotokollen speichern',
	'set.k.dr-backup.storage_destination_id': 'ID des Speicherorts für Sicherungen',
	'set.k.plugin.enabled': 'Externe Plugins ausführen lassen',
	'set.k.plugin.enabled.desc':
		'Der Code selbst hinzugefügter Plugins darf für diesen Mandanten laufen. Die eingebauten Anbieter für E-Mail, CAPTCHA und Authenticator-App sind nicht betroffen.',
	'set.k.tenant.audit_profile_id': 'ID des Audit-Profils',
	'set.k.tenant.audit_profile_id.desc':
		'Bleibt das Feld leer, gilt das Standardprofil der Umgebung.',
	'set.k.tenant.residency_profile_id': 'ID des Profils zum Datenstandort',
	'set.k.tenant.residency_profile_id.desc':
		'Bleibt das Feld leer, gilt das Standardprofil der Umgebung.'
};

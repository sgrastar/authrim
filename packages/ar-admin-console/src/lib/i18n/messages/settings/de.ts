import type { jaSettings } from './ja';

export const deSettings: Record<keyof typeof jaSettings, string> = {
	'set.page.team': 'Administratoren',
	'set.page.general': 'Allgemein',
	'set.section.environmentBanner': 'Umgebungshinweis',
	'set.section.environmentBanner.desc':
		'Ein Hinweis zu dieser Umgebung oben auf den Anmeldeseiten und in dieser Konsole. Er gilt für alle Mandanten und kann nur von Plattformadministratoren geändert werden.',
	'set.k.environment_banner.enabled': 'Umgebungshinweis anzeigen',
	'set.k.environment_banner.enabled.desc':
		'Zeigt oben auf den Anmeldeseiten und in der Admin-Konsole einen Hinweis zu dieser Umgebung an.',
	'set.k.environment_banner.text': 'Text des Hinweises',
	'set.k.environment_banner.text.desc':
		'Der Satz, den der Hinweis zeigt: reiner Text mit bis zu 200 Zeichen, ohne HTML (zum Beispiel: Dies ist die Staging-Umgebung.). Wird in jeder Sprache ohne eigenen Text angezeigt.',
	'set.k.environment_banner.text_localizations': 'Text je Sprache',
	'set.k.environment_banner.text_localizations.desc':
		'Der Text in jeder Sprache als JSON-Text (zum Beispiel {"ja": "ステージング環境です。", "en": "This is the staging environment."}). Bis zu 16 Sprachen mit je bis zu 200 Zeichen; keine Sprache ist Pflicht.',
	'set.k.environment_banner.noindex': 'Anmeldeseiten aus Suchmaschinen heraushalten',
	'set.k.environment_banner.noindex.desc':
		'An: bittet Suchmaschinen, die Anmeldeseiten nicht zu indexieren. Wirkt unabhängig davon, ob der Hinweis angezeigt wird.',
	'set.section.loginEntryPlatform': 'Aufruf der Adresse eines Mandanten',
	'set.section.loginEntryPlatform.desc':
		'Ob jemand, der die Adresse eines Mandanten aufruft, zuerst den Mandanten suchen muss. Gilt für alle Mandanten; nur Plattform-Administratoren können es ändern.',
	'set.k.login-entry.mode': 'Einstieg in die Anmeldeseite',
	'set.k.login-entry.mode.desc':
		'„Nur Mandantenadresse“ schaltet die Mandantensuche ab: Jede Mandantenadresse, auch die später angelegter Mandanten, zeigt direkt die eigene Anmeldeseite. Die gemeinsame Anmeldeadresse behält ihre Mandantensuche. Eine Änderung erreicht die Anmeldeseiten innerhalb weniger Minuten.',
	'set.k.login-entry.mode.tenant_only': 'Nur Mandantenadresse',
	'set.k.login-entry.mode.discovery_optional': 'Mandantensuche optional',
	'set.k.login-entry.mode.discovery_required': 'Mandantensuche erforderlich',
	'set.k.login-entry.require_common_discovery_before_login': 'Zuerst den Mandanten suchen lassen',
	'set.k.login-entry.require_common_discovery_before_login.desc':
		'An: Wer die Anmeldeseite eines Mandanten öffnet, wird zuerst zur gemeinsamen Mandantensuche geschickt. Ohne Wirkung bei „Nur Mandantenadresse“.',
	'set.k.login-entry.redirect_tenant_discover_to_common_entry':
		'Mandantensuche auf die gemeinsame Seite umleiten',
	'set.k.login-entry.redirect_tenant_discover_to_common_entry.desc':
		'An: Die auf der Adresse eines Mandanten geöffnete Mandantensuche wechselt zur gemeinsamen Anmeldeadresse. Ohne Wirkung bei „Nur Mandantenadresse“.',
	'set.section.tenantFinding': 'Den Mandanten finden',
	'set.section.tenantFinding.desc':
		'Wie jemand am gemeinsamen Einstieg seinen Mandanten findet, und was bei einem oder mehreren Kandidaten geschieht. Gilt für alle Mandanten; nur Plattform-Administratoren können es ändern.',
	'set.section.tenantFinding.advanced':
		'Die gemeinsame Anmeldeadresse, Überspringen der Suche bei einem Mandanten, Abgleich der E-Mail',
	'set.section.discoveryScreen': 'Die Mandantensuch-Seite',
	'set.section.discoveryScreen.desc':
		'Was die Mandantensuch-Seite des gemeinsamen Einstiegs sagt und wie sie aussieht. Leere Felder übernehmen die Werte der Anmeldeseite oder den eingebauten Text.',
	'set.section.discoveryScreen.advanced':
		'Die Zeile über der Überschrift, der Titel des Browser-Tabs',
	'set.k.login-entry.discovery_methods': 'Wege, den Mandanten zu finden',
	'set.k.login-entry.discovery_methods.desc':
		'Was die Mandantensuch-Seite anbietet. Mindestens einer ist nötig.',
	'set.k.login-entry.selection_policy': 'Wenn Kandidaten gefunden werden',
	'set.k.login-entry.selection_policy.desc':
		'Ob nach dem Finden von Kandidaten (etwa über die E-Mail-Adresse) sofort weitergegangen wird oder die Person wählt.',
	'set.k.login-entry.selection_policy.auto_if_single': 'Weiter, wenn es einen gibt',
	'set.k.login-entry.selection_policy.always_select': 'Immer wählen lassen',
	'set.k.login-entry.selection_policy.select_if_multiple': 'Nur bei mehreren wählen lassen',
	'set.k.login-entry.selection_policy.manual_only':
		'Nie automatisch entscheiden (eingeben oder wählen)',
	'set.k.login-entry.allow_manual_tenant_entry': 'Mandanten eingeben lassen',
	'set.k.login-entry.allow_manual_tenant_entry.desc':
		'Eingeschaltet kann jemand, dessen Mandant nicht automatisch gefunden wurde, ihn eingeben und weitergehen.',
	'set.k.login-entry.remember_last_tenant': 'Letzten Mandanten merken',
	'set.k.login-entry.remember_last_tenant.desc':
		'Eingeschaltet wird der zuletzt in einem Browser ermittelte Mandant gemerkt und beim nächsten Mal zuerst angeboten.',
	'set.k.login-entry.redirect_default_login_to_discovery':
		'Gemeinsame Anmeldeadresse zur Mandantensuche schicken',
	'set.k.login-entry.redirect_default_login_to_discovery.desc':
		'Eingeschaltet wird, wer /login des gemeinsamen Einstiegs öffnet, zur Mandantensuche geschickt. Ausgeschaltet wird das gemeinsame /login so angezeigt.',
	'set.k.login-entry.skip_discovery_if_only_one_tenant': 'Suche bei einem Mandanten überspringen',
	'set.k.login-entry.skip_discovery_if_only_one_tenant.desc':
		'Eingeschaltet wird bei genau einem aktiven Mandanten die gemeinsame Mandantensuche übersprungen und dessen Anmeldeseite geöffnet.',
	'set.k.login-entry.email_resolution_policy': 'Abgleich der E-Mail',
	'set.k.login-entry.email_resolution_policy.desc':
		'Wie ein Mandant aus einer E-Mail-Adresse gefunden wird. Gilt nur, solange der E-Mail-Weg eingeschaltet ist.',
	'set.k.login-entry.email_resolution_policy.exact_email_only': 'Nur die genaue E-Mail-Adresse',
	'set.k.login-entry.email_resolution_policy.disabled': 'Nicht verwendet',
	'set.k.login-entry.override_enabled': 'Mandanten-Überschreibung ein',
	'set.k.login-entry.override_enabled.desc':
		'Bei einem Mandanten gesetzt nutzt seine eigene Adresse die Werte des Mandanten statt des Verhaltens des gemeinsamen Einstiegs. Auf der Plattform ohne Bedeutung.',
	'set.k.tenant-discovery-ui.override_enabled': 'Überschreibung der Mandantenseite ein',
	'set.k.tenant-discovery-ui.override_enabled.desc':
		'Bei einem Mandanten gesetzt nutzt die für ihn gezeigte Mandantensuch-Seite seinen eigenen Text und sein Aussehen. Auf der Plattform ohne Bedeutung.',
	'set.k.tenant-discovery-ui.inherit_from_login_ui': 'Aussehen der Anmeldeseite übernehmen',
	'set.k.tenant-discovery-ui.inherit_from_login_ui.desc':
		'Eingeschaltet füllt die an der eigenen Adresse eines Mandanten geöffnete Mandantensuche leere Felder aus dessen Anmeldeseite (Thema, Markenname, Logo). Der gemeinsame Eingang hat keine Anmeldeseiten-Einstellungen; leere Felder erhalten dort das eingebaute Aussehen.',
	'set.k.tenant-discovery-ui.theme': 'Thema',
	'set.k.tenant-discovery-ui.theme.desc':
		'Die Farben der Mandantensuch-Seite. Leer: übernommen oder Standard.',
	'set.k.tenant-discovery-ui.theme.': 'Übernehmen / Standard',
	'set.k.tenant-discovery-ui.theme.light': 'Hell',
	'set.k.tenant-discovery-ui.theme.dark': 'Dunkel',
	'set.k.tenant-discovery-ui.theme.auto': 'Dem Gerät folgen',
	'set.k.tenant-discovery-ui.brand_name': 'Markenname',
	'set.k.tenant-discovery-ui.brand_name.desc':
		'Der auf der Seite gezeigte Dienst- oder Markenname.',
	'set.k.tenant-discovery-ui.logo_url': 'Logo-URL',
	'set.k.tenant-discovery-ui.logo_url.desc':
		'Die Adresse des auf der Seite gezeigten Logos (https).',
	'set.k.tenant-discovery-ui.page_title': 'Titel des Browser-Tabs',
	'set.k.tenant-discovery-ui.page_title.desc': 'Der Titel im Browser-Tab und im Verlauf.',
	'set.k.tenant-discovery-ui.kicker_text': 'Zeile über der Überschrift',
	'set.k.tenant-discovery-ui.kicker_text.desc':
		'Eine kurze Zeile in kleiner Schrift über der Überschrift.',
	'set.k.tenant-discovery-ui.title_text': 'Überschrift',
	'set.k.tenant-discovery-ui.title_text.desc': 'Die Hauptüberschrift der Mandantensuch-Seite.',
	'set.k.tenant-discovery-ui.subtitle_text': 'Erläuterung',
	'set.k.tenant-discovery-ui.subtitle_text.desc': 'Die Erklärung unter der Überschrift.',
	'settings.notice.discoveryManualOnly.title':
		'Kein Weg, einen Mandanten einzugeben oder zu wählen',
	'settings.notice.discoveryManualOnly.body':
		'„Nie automatisch entscheiden“ wählt keinen Mandanten aus der E-Mail-Adresse. Schalten Sie Mandantencode, Mandanten-Slug oder die Liste ein, sonst erreicht niemand seinen Mandanten.',
	'set.section.adminSignIn': 'Anmeldung der Administratoren',
	'set.section.adminSignIn.desc':
		'Wie lange die Administratoren dieses Mandanten angemeldet bleiben und welche Prüfungen vor einem Vorgang verlangt werden.',
	'set.section.adminSecondFactorPlatform': 'Zweite Faktoren für Administratoren in allen Tenants',
	'set.section.adminSignInPlatform': 'Anmeldung der Administratoren für alle Mandanten',
	'set.section.adminSignInPlatform.desc':
		'Gilt für die Administratoren aller Mandanten. Nur Plattform-Administratoren können es ändern.',
	'set.section.adminInvitationsPlatform': 'Einladungscodes für Administratoren',
	'set.section.adminInvitationsPlatform.desc':
		'Ob der Code einer Administratoreinladung an eine Maschine übergeben statt per E-Mail gesendet wird. Gilt für alle Mandanten. Nur Plattformadministratoren können das ändern.',
	'set.k.admin_invitations.code_handoff_enabled':
		'Einladungscode an eine vertrauenswürdige Maschine übergeben',
	'set.k.admin_invitations.code_handoff_enabled.desc':
		'Eingeschaltet kann eine Maschinenidentität mit der dafür vorgesehenen Berechtigung eine Administratoreinladung erstellen und ihren Code in der API-Antwort statt per E-Mail erhalten. Die E-Mail-Adresse der eingeladenen Person gilt dann nicht als bestätigt. Einladungen aus dieser Konsole werden weiterhin per E-Mail gesendet. Das Einschalten verlangt eine zusätzliche Identitätsprüfung (Step-up), das Ausschalten nicht.',
	'set.section.machineAccessPlatform': 'Maschinenzugriff auf geschützte Mandanten',
	'set.section.machineAccessPlatform.desc':
		'Mandanten, die eine Maschinenidentität mit Zugriff auf alle Mandanten nicht von sich aus erreicht. Gilt für alle Mandanten. Nur Plattformadministratoren können das ändern.',
	'set.k.machine_access.all_scope_excluded_tenants':
		'Mandanten, die eine Maschinenidentität für alle Mandanten nicht erreicht',
	'set.k.machine_access.all_scope_excluded_tenants.desc':
		'Mandanten-IDs, durch Kommas getrennt, zum Beispiel der Hauptmandant: default. Eine Maschinenidentität, die alle Mandanten erreicht, wird für diese Mandanten abgewiesen, es sei denn, die Identität nennt den Mandanten selbst ausdrücklich. Das Anlegen oder Löschen anderer Mandanten, das Setup-Werkzeug, diese Konsole und angemeldete Administratoren sind nicht betroffen. Leer (Standard) ändert nichts. Das Entfernen eines Mandanten aus der Liste verlangt eine zusätzliche Identitätsprüfung (Step-up), das Hinzufügen nicht. Sobald ein Mandant aufgeführt ist, wird auch die Verwaltung des Maschinenzugriffs strenger (Plattform-Prinzipale sind für solche Maschinen nicht mehr erreichbar).',
	'settings.notice.codeHandoff.title': 'Codes werden ohne E-Mail übergeben',
	'settings.notice.codeHandoff.body':
		'Eine Maschine mit der Berechtigung erhält den Registrierungscode direkt. Schalten Sie das aus, wenn keine Automatisierung es braucht.',
	'settings.stepUpCancelled':
		'Die Identitätsprüfung wurde abgebrochen. Einige Änderungen sind noch nicht gespeichert.',
	'set.k.session.ttl.admin_passkey': 'Anmeldedauer für Administratoren mit Passkey',
	'set.k.session.ttl.admin_passkey.desc':
		'Wie lange nach der Anmeldung mit einem Passkey ein Administrator erneut zur Anmeldung aufgefordert wird.',
	'set.k.security.admin_step_up_overrides': 'Erhöhte Prüfungen je Vorgang',
	'set.k.security.admin_step_up_overrides.desc':
		'Vorgänge, die eine stärkere Prüfung als eingebaut verlangen, und welche. Eine Stufe kann nicht unter die eingebaute fallen. Die Zwei-Personen-Freigabe ist die starke Identitätsprüfung plus die Freigabe durch eine andere Person.',
	'set.k.security.admin_second_factor_allowed_kinds': 'Verwendbare zweite Faktoren',
	'set.k.security.admin_second_factor_allowed_kinds.desc':
		'Welche zweiten Faktoren Admins zur Bestätigung sensibler Vorgänge (L2) verwenden können. Sicherheitsschlüssel und Keyring sind immer erlaubt. Erlauben Sie Authenticator-Apps, können auch Admins ohne Schlüssel L2 erfüllen; die Sicherheit sinkt jedoch, weil man dazu gebracht werden kann, den Code einzugeben. Eine Erweiterung erfordert eine zusätzliche Bestätigung.',
	'set.kind.hardware': 'Sicherheitsschlüssel oder Keyring',
	'set.kind.hardware.desc': 'Ein an ein Gerät gebundener Schlüssel. Immer erlaubt.',
	'set.kind.totp': 'Authenticator-App',
	'set.kind.totp.desc':
		'Ein 6-stelliger Code. Er ist anfällig für Phishing: Erlauben Sie ihn nur für Admins, die keinen Schlüssel haben können.',
	'set.section.adminSignInMethods': 'Anmeldeverfahren für Administratoren',
	'set.section.adminSignInMethods.desc':
		'Die Verfahren, die die Anmeldeseite der Konsole anbietet. Gilt für alle Mandanten. Nur Plattform-Administratoren können es ändern.',
	'set.k.security.admin_sign_in_methods': 'Anmeldeverfahren',
	'set.k.security.admin_sign_in_methods.desc':
		'Ein Passkey ist immer verfügbar. Mit VC (Wallet) erscheint auf der Anmeldeseite „Wallet auf diesem Gerät öffnen“, sodass sich Administratoren durch Vorlegen ihres Admin-Nachweises anmelden können. Solange es aus ist, bleibt die Schaltfläche verborgen und die API lehnt Wallet-Anmeldungen ebenfalls ab.',
	'set.method.passkey': 'Passkey',
	'set.method.passkey.desc': 'Prüft die Person mit einem registrierten Passkey. Immer verfügbar.',
	'set.method.vc': 'VC (Wallet)',
	'set.method.vc.desc':
		'Anmeldung durch Vorlegen des Admin-Nachweises aus einer Wallet. Standardmäßig aus, solange die Funktion im Aufbau ist.',
	'set.k.security.admin_step_up_enforced':
		'Zusätzliche Prüfungen vor Verwaltungsvorgängen verlangen',
	'set.k.security.admin_step_up_enforced.desc':
		'Aus entfallen die Prüfungen mit Passkey und zweitem Faktor vor sensiblen Verwaltungsvorgängen. Schalten Sie es nur während einer Migration aus; das Ausschalten selbst verlangt eine L2-Prüfung.',
	'set.k.security.admin_keyring_dc_api': 'Keyring über den Browser vorlegen',
	'set.k.security.admin_keyring_dc_api.desc':
		'Wo der Browser es unterstützt, legen Administratoren ihren Keyring-Nachweis über die Digital Credentials API statt per QR-Code vor.',
	'set.k.security.admin_last_resort_reenroll_window_seconds':
		'Zeitraum für die Neuregistrierung nach der Notfallwiederherstellung',
	'set.k.security.admin_last_resort_reenroll_window_seconds.desc':
		'Wie lange ein Administrator nach der Notfallwiederherstellung, die seine zweiten Faktoren widerrufen hat, allein mit einem Passkey wieder einen ersten registrieren darf.',
	'settings.json.object': 'Geben Sie ein JSON-Objekt ein (in geschweiften Klammern { }).',
	'set.page.sessionProfiles': 'Sitzungsprofile',
	'set.page.logout': 'Abmeldung',
	'set.page.signingKeys': 'Signaturschlüssel',
	'set.section.idTokenSigning': 'Signatur von ID-Tokens',
	'set.section.idTokenSigning.desc':
		'Der Algorithmus, mit dem ID-Tokens signiert werden, und ob Apps ihren eigenen wählen dürfen.',

	'set.section.signIn': 'Dauer der Anmeldung',
	'set.section.signIn.desc': 'Wie lange eine Person bei Authrim angemeldet bleibt.',
	'set.section.signIn.advanced': 'Dauer je Anmeldemethode und erlaubter Bereich',
	'set.section.appTokens': 'Tokens für Apps',
	'set.section.appTokens.desc':
		'Wie lange die Tokens gültig sind, mit denen Apps eine Anmeldung weiter nutzen.',
	'set.section.appTokens.advanced': 'ID-Tokens und wie Refresh-Tokens erneuert werden',
	'set.section.logout': 'Abmeldebenachrichtigungen',
	'set.section.logout.desc':
		'Was passiert, wenn Authrim Apps mitteilt, dass sich eine Person abgemeldet hat (Back-Channel-Logout).',
	'set.section.logout.advanced': 'Wenn eine Benachrichtigung nicht ankommt, und Wiederholungen',

	'set.k.session.default_ttl': 'Angemeldet halten für',
	'set.k.session.default_ttl.desc':
		'Zeit, bis sich die Person erneut anmelden muss, für Anmeldungen ohne eigene Zeit, etwa über einen externen IdP oder SAML. Passkeys, E-Mail-Codes und die anderen Methoden unter „Erweitert“ festlegen.',
	'set.k.session.refresh_default': 'Anmeldung verlängern, solange sie genutzt wird',
	'set.k.session.refresh_default.desc':
		'Wenn eine App die Verlängerung anfordert (/api/sessions/refresh), beginnt die Zeit ab dann neu. Aus: keine Verlängerung. Eine Verlängerung überschreitet nie die längste Zeit zum Angemeldetbleiben.',
	'set.k.oauth.sso_enabled': 'Anmeldung zwischen Apps teilen (Single Sign-on)',
	'set.k.oauth.sso_enabled.desc':
		'Einmal angemeldet, öffnet eine Person die anderen Apps des Mandanten ohne erneute Anmeldung. Aus: Jede App verlangt eine Anmeldung.',
	'set.k.session.ttl.passkey': 'Nach Anmeldung mit Passkey',
	'set.k.session.ttl.email_code': 'Nach Anmeldung mit E-Mail-Code',
	'set.k.session.ttl.directory_password': 'Nach Anmeldung mit Verzeichnispasswort',
	'set.k.session.ttl.direct_auth': 'Nach Anmeldung mit Direct Auth',
	'set.k.session.ttl.did': 'Nach Anmeldung mit einer DID',
	'set.k.session.ttl.guest': 'Nach Anmeldung als Gast',
	'set.k.session.ttl.passkey_registration': 'Direkt nach dem Registrieren eines Passkeys',
	'set.k.session.max_ttl': 'Längste erlaubte Anmeldung',
	'set.k.session.max_ttl.desc':
		'Die längste Dauer einer Anmeldung, Verlängerungen eingeschlossen. Eine längere Zeit einer Anmeldemethode wird darauf gekürzt.',

	'set.k.oauth.access_token_expiry': 'Gültigkeit des Access-Tokens',
	'set.k.oauth.access_token_expiry.desc':
		'Das Token, mit dem eine App APIs aufruft. Je kürzer, desto weniger kann ein kompromittiertes Token anrichten.',
	'set.k.oauth.refresh_token_expiry': 'Gültigkeit des Refresh-Tokens',
	'set.k.oauth.refresh_token_expiry.desc':
		'Wie lange eine App neue Access-Tokens erhält, ohne dass sich die Person erneut anmeldet.',
	'set.k.oauth.id_token_expiry': 'Gültigkeit des ID-Tokens',
	'set.k.oauth.id_token_expiry.desc': 'Das Token, das einer App mitteilt, wer sich angemeldet hat.',
	'set.k.oauth.refresh_token_rotation': 'Refresh-Token bei jeder Nutzung ersetzen',
	'set.k.oauth.id_token_signing_alg': 'Signaturalgorithmus für ID-Tokens',
	'set.k.oauth.id_token_signing_alg.desc':
		'Signiert die ID-Tokens von Apps, die keinen eigenen Algorithmus wählen.',
	'set.k.oauth.id_token_signing_alg_client_override': 'Apps dürfen ihren Algorithmus wählen',
	'set.k.oauth.id_token_signing_alg_client_override.desc':
		'Aus: Jedes ID-Token wird mit dem Algorithmus des Mandanten signiert, und Apps mit einem anderen werden abgelehnt.',
	'set.k.security.fapi_enabled': 'FAPI 2.0 anwenden',
	'set.k.security.fapi_enabled.desc':
		'Das FAPI-2.0-Sicherheitsprofil auf alle Apps des Mandanten anwenden.',
	'set.page.tokens': 'Token und Protokolle',
	'set.section.authRequests': 'Autorisierungsanfragen',
	'set.section.authRequests.desc': 'Was die Anmeldeanfrage einer App enthalten muss.',
	'set.section.authRequests.advanced': 'Signierte und verschlüsselte Request Objects',
	'set.section.redirectUris': 'Weiterleitungs-URIs',
	'set.section.redirectUris.desc': 'Wohin die Anmeldung zu einer App zurückkehren darf.',
	'set.section.senderConstrained': 'Absendergebundene Tokens',
	'set.section.senderConstrained.desc': 'An den Schlüssel der empfangenden App gebundene Tokens.',
	'set.section.senderConstrained.advanced': 'DPoP unter FAPI und Nonces',
	'set.section.fapi': 'FAPI',
	'set.section.fapi.desc': 'Das Sicherheitsprofil für Finanzanwendungen (FAPI 2.0).',
	'set.section.fapi.advanced': 'Einzelne FAPI-Anforderungen',
	'set.section.tokenExchange': 'Token-Austausch',
	'set.section.tokenExchange.desc': 'Der Austausch eines Tokens einer App gegen ein anderes.',
	'set.section.tokenExchange.advanced': 'Delegation und Identitätsübernahme',
	'set.k.security.pkce_required': 'PKCE verlangen',
	'set.k.security.pkce_required.desc':
		'Jede Anfrage mit Autorisierungscode muss PKCE (S256) enthalten. Eine App kann es ebenfalls verlangen, die Anforderung des Mandanten aber nicht aufheben.',
	'set.k.security.par_required': 'PAR verlangen',
	'set.k.security.par_required.desc':
		'Autorisierungsanfragen müssen zuerst serverseitig übermittelt werden (Pushed Authorization Request).',
	'set.k.oauth.state_required': 'state-Parameter verlangen',
	'set.k.oauth.state_required.desc': 'Autorisierungsanfragen ohne state ablehnen (CSRF-Schutz).',
	'set.k.oauth.prompt_create_enabled': 'Registrierungsseite bei prompt=create öffnen',
	'set.k.oauth.prompt_create_enabled.desc':
		'Eine App, die eine Registrierung anfordert (prompt=create), landet auf der Registrierungsseite statt auf der Anmeldeseite. Setzt eine aktive Registrierungsmethode voraus (Passkey, E-Mail-Code oder Authenticator-App); sonst läuft die Anmeldung wie gewohnt. Discovery führt create dann unter den prompt-Werten auf.',
	'set.k.security.require_signed_request_object': 'Signierte Request Objects verlangen',
	'set.k.security.require_signed_request_object.desc':
		'Autorisierungsanfragen müssen in einem von der App signierten Request Object kommen.',
	'set.k.security.require_encrypted_request_object': 'Verschlüsselte Request Objects verlangen',
	'set.k.security.require_encrypted_request_object.desc':
		'Autorisierungsanfragen müssen in einem Request Object kommen, das mit dem Verschlüsselungsschlüssel des Mandanten (use enc im JWKS) verschlüsselt ist. Apps müssen das unterstützen.',
	'set.k.security.allow_unsigned_request_object':
		'Unsignierte Request Objects zulassen (Entwicklung)',
	'set.k.security.allow_unsigned_request_object.desc':
		'In der Produktion nie zugelassen, unabhängig von dieser Einstellung.',
	'set.k.security.https_redirect_only': 'Nur HTTPS-Weiterleitungs-URIs zulassen',
	'set.k.security.https_redirect_only.desc':
		'Der Loopback einer nativen App (localhost u. Ä.) darf http verwenden. Aus: Auch eine Web-App darf auf einem Loopback-Host http verwenden (Entwicklung).',
	'set.k.security.dpop_bound_access_tokens': 'Zugriffstokens an DPoP binden',
	'set.k.security.dpop_bound_access_tokens.desc':
		'Zum Erhalt von Tokens ist ein DPoP-Nachweis erforderlich, damit ein abgeflossenes Token von niemand anderem verwendet werden kann. Apps müssen das unterstützen.',
	'set.k.security.dpop_required': 'DPoP unter FAPI',
	'set.k.security.dpop_required.desc': 'Ob DPoP verlangt wird, solange FAPI gilt.',
	'set.k.security.dpop_required.with_fapi': 'Mit FAPI verlangt',
	'set.k.security.dpop_required.always': 'Immer verlangt',
	'set.k.security.dpop_required.never': 'Nie verlangt',
	'set.k.security.dpop_nonce_enabled': 'DPoP-Server-Nonces verwenden',
	'set.k.security.dpop_nonce_enabled.desc':
		'DPoP-Nachweise müssen eine vom Server ausgegebene Nonce enthalten, was ihre Wiederverwendung verhindert.',
	'set.k.security.fapi_strict_dpop': 'DPoP streng prüfen',
	'set.k.security.fapi_strict_dpop.desc':
		'Eine Autorisierungsanfrage mit ungültigem DPoP-Nachweis ablehnen.',
	'set.k.security.fapi_allow_public_clients': 'Öffentliche Clients zulassen',
	'set.k.security.fapi_allow_public_clients.desc':
		'Apps ohne Geheimnis (Browser- und Mobil-Apps) zulassen, solange FAPI gilt.',
	'set.k.security.fapi_require_private_key_jwt': 'private_key_jwt verlangen',
	'set.k.security.fapi_require_private_key_jwt.desc':
		'Apps authentifizieren sich nur mit private_key_jwt.',
	'set.k.security.require_jarm': 'Signierte Autorisierungsantworten (JARM) verlangen',
	'set.k.tokens.exchange_enabled': 'Token-Austausch aktivieren',
	'set.k.tokens.exchange_enabled.desc':
		'Apps können ein Token gegen ein anderes austauschen (RFC 8693).',
	'set.k.tokens.exchange_delegation_enabled': 'Delegation zulassen',
	'set.k.tokens.exchange_delegation_enabled.desc':
		'Eine App kann im Namen einer Person ein Token für einen anderen Dienst erhalten. Solange dies aus ist, wird Apps im Delegationsmodus (Standard) der Token-Austausch verweigert. Der Delegationsmodus der einzelnen App kann es weiter einschränken.',
	'set.k.tokens.exchange_impersonation_enabled': 'Identitätsübernahme zulassen',
	'set.k.tokens.exchange_impersonation_enabled.desc':
		'Eine App kann ein Token erhalten, das als die Person selbst handelt. Solange dies aus ist, wird Apps im Modus Identitätsübernahme der Token-Austausch verweigert. Es hat große Sicherheitsauswirkungen: nur bei Bedarf einschalten.',
	'set.page.protection': 'Angriffsschutz',
	'set.section.emailSending': 'Sendelimit für E-Mails',
	'set.section.emailSending.desc':
		'Begrenzt, wie oft E-Mails wie Anmeldecodes hintereinander an denselben Empfänger gesendet werden können, damit sie nicht für Spam missbraucht werden.',
	'set.k.rate_limit.email_max_requests': 'Erlaubte Sendungen pro Zeitraum',
	'set.k.rate_limit.email_max_requests.desc':
		'Wie viele Codes für Anmeldung, Registrierung, erneute Authentifizierung und Verzeichnismigration an dieselbe E-Mail-Adresse (oder denselben Benutzer) gesendet werden können. Codes für die Kontosuche haben ein eigenes Limit.',
	'set.k.rate_limit.email_window': 'Zeitraum, in dem gezählt wird',
	'set.k.rate_limit.email_window.desc':
		'Der Zeitraum, in dem die Zahl oben gezählt wird (5 bis 60 Minuten). Danach darf wieder gesendet werden.',
	'set.section.failedSignIns': 'Fehlgeschlagene Anmeldungen',
	'set.section.failedSignIns.desc':
		'Sperrt ein Konto eine Zeit lang, wenn sein Passwort zu oft hintereinander falsch eingegeben wird, damit es nicht erraten werden kann.',
	'set.k.rate_limit.auth_max_failed_attempts': 'Fehlversuche bis zur Sperre',
	'set.k.rate_limit.auth_max_failed_attempts.desc':
		'Falsche Passwörter (Verzeichnis-Anmeldung) innerhalb von 15 Minuten, nach denen das Konto für den Rest dieser 15 Minuten gesperrt wird (3 bis 20).',
	'set.section.totpAttempts': 'Versuche mit der Authenticator-App',
	'set.section.totpAttempts.desc':
		'Begrenzt, wie oft eine Anmeldung mit einer Authenticator-App begonnen werden kann, damit die Codes nicht durch viele Versuche erraten werden.',
	'set.k.rate_limit.totp_max_requests': 'Erlaubte Versuche pro Zeitraum',
	'set.k.rate_limit.totp_max_requests.desc':
		'Wie viele Anmeldungen (und erneute Authentifizierungen) mit der Authenticator-App für denselben Kontonamen von derselben Netzwerkadresse begonnen werden können und wie viele Codes eine Registrierung von dort prüfen kann. Jeder Start erlaubt eine Code-Eingabe.',
	'set.k.rate_limit.totp_window': 'Zeitraum, in dem gezählt wird',
	'set.k.rate_limit.totp_window.desc':
		'Der Zeitraum, in dem die Zahl oben gezählt wird (1 bis 60 Minuten). Danach sind wieder Versuche erlaubt.',
	'set.k.rate_limit.email_tenant_hourly_max': 'E-Mails pro Mandant und Stunde',
	'set.k.rate_limit.email_tenant_hourly_max.desc':
		'Wie viele E-Mails ein Mandant pro Stunde versenden lassen kann, einschließlich Sicherheitshinweisen und Einladungen. Darüber werden die E-Mails dieses Mandanten bis zur nächsten Stunde abgelehnt. 0 schaltet die Grenze ab. Plattform-Einstellung; Standard ist 2000.',
	'set.k.rate_limit.email_deployment_hourly_max': 'E-Mails der gesamten Umgebung pro Stunde',
	'set.k.rate_limit.email_deployment_hourly_max.desc':
		'Wie viele E-Mails die gesamte Umgebung pro Stunde versenden kann, einschließlich der E-Mails der Plattform selbst. Darüber werden E-Mails bis zur nächsten Stunde abgelehnt. 0 schaltet die Grenze ab. Plattform-Einstellung; Standard ist 20000.',
	'set.section.introspection': 'Token-Introspektion',
	'set.section.introspection.desc':
		'Die Antwort, die ein Resource Server erhält, wenn er fragt, ob ein Token gültig ist.',
	'set.k.tokens.introspection_extended_claims': 'Zusätzliche Claims je Resource Server zurückgeben',
	'set.k.tokens.introspection_extended_claims.desc':
		'Aus: Die Antwort enthält nur die Basis-Claims (active, scope, client_id, sub, exp usw.); Profil und Identity-Mapping des Resource Servers werden nicht verwendet. Ein: Die Claims, die sein Profil erlaubt, werden ergänzt.',
	'set.section.scim': 'SCIM-Provisionierung',
	'set.section.scim.desc':
		'Die Token, mit denen externe Systeme Benutzer über SCIM synchronisieren.',
	'set.section.scim.advanced': 'Die längste erlaubte Gültigkeit',
	'set.k.federation.scim_token_default_expiry': 'Standardgültigkeit von SCIM-Token',
	'set.k.federation.scim_token_default_expiry.desc':
		'Wie lange ein SCIM-Token gilt, wenn es ohne Gültigkeitsdauer erstellt wird. Nie länger als das Maximum. Bereits ausgestellte Token ändern sich nicht.',
	'set.k.federation.scim_token_max_expiry': 'Längste Gültigkeit von SCIM-Token',
	'set.k.federation.scim_token_max_expiry.desc':
		'Ein SCIM-Token kann nicht mit längerer Gültigkeit erstellt werden (höchstens ein Jahr). Bereits ausgestellte Token ändern sich nicht.',
	'set.k.assurance.scim_max_ial': 'Höchste Identitätsvertrauensstufe (IAL), die SCIM angeben darf',
	'set.k.assurance.scim_max_ial.desc':
		'Wie hoch ein externes System über SCIM die Identitätsvertrauensstufe einer Person angeben darf: 1 ist IAL1 (keine Identitätsprüfung), 2 ist IAL2, 3 ist IAL3. Eine Anfrage mit höherer Stufe wird abgelehnt und ändert nichts. Der Wert beginnt bei 1; SCIM kann IAL2 oder IAL3 erst angeben, wenn Sie ihn erhöhen. Bereits erfasste Stufen werden beim Senken nicht entfernt. Nicht begrenzt sind die Angaben von Administratoren, die Stufe für von der Organisation angelegte Konten und CSV-Importe.',
	'set.page.enterprise': 'SAML',
	'set.saml.tab.general': 'SAML allgemein',
	'set.saml.tab.tenant': 'SAML dieses Mandanten',
	'set.section.samlService': 'SAML-Dienst',
	'set.section.samlService.desc':
		'Wenn ausgeschaltet, weist dieser Mandant jede SAML-Anfrage ab und veröffentlicht seine SAML-Metadaten nicht. Registrierte Anbieter bleiben erhalten.',
	'set.k.federation.saml_enabled': 'SAML verwenden',
	'set.k.federation.saml_enabled.desc':
		'Solange ausgeschaltet, antworten die SAML-IdP- und -SP-Endpunkte und die Metadaten mit 403 (Health-Check und Verwaltungs-API funktionieren weiter). Nach dem Einschalten funktionieren die registrierten Anbieter wie zuvor. Eine Änderung kann etwa eine Minute brauchen, bis sie wirkt.',
	'set.section.samlLifetimes': 'Gültigkeitsdauern',
	'set.section.samlLifetimes.desc': 'Wie lange SAML-Assertions und -Anfragen gültig bleiben.',
	'set.section.samlLifetimes.advanced': 'Gültigkeit der Anfragen',
	'set.k.federation.saml_assertion_ttl': 'Gültigkeit der Assertion',
	'set.k.federation.saml_assertion_ttl.desc':
		'Wie lange eine von Authrim ausgestellte SAML-Assertion gültig ist (60 bis 600 Sekunden). Ein Service Provider mit eigener Gültigkeitsdauer behält sie. Eine Änderung gilt für Assertions, die danach ausgestellt werden.',
	'set.k.federation.saml_request_ttl': 'Gültigkeit der Anfragen',
	'set.k.federation.saml_request_ttl.desc':
		'Wie lange eine SAML-Anmelde- oder -Abmeldeanfrage gültig bleibt (60 bis 600 Sekunden): die älteste Anfrage, die Authrim annimmt, und wie lange gesendete Anfragen aufbewahrt werden, um sie den Antworten zuzuordnen. Eine Änderung gilt für die Aufbewahrung von Anfragen, die danach gestellt werden. Das Alter einer Anfrage wird auch beim Fortsetzen einer laufenden Anmeldung gegen den aktuellen Wert geprüft; ein kürzerer Wert kann daher bereits begonnene Anmeldungen abweisen.',
	'set.section.samlProviderDefaults': 'Standards für neue Anbieter',
	'set.section.samlProviderDefaults.desc':
		'Was ein SAML-Anbieter erhält, wenn er hinzugefügt oder seine Metadaten importiert werden und nichts anderes vorgibt. Bestehende Anbieter ändern sich nicht.',
	'set.section.samlProviderDefaults.advanced': 'Bindungen',
	'set.k.federation.saml_nameid_format': 'NameID-Format',
	'set.k.federation.saml_nameid_format.desc':
		'Das NameID-Format, das ein Anbieter erhält, wenn seine Metadaten keines nennen. Ein Anbieterprofil mit eigenem Format (etwa strict) behält es. Persistent gibt jedem Dienst eine eigene Kennung und schützt so die Privatsphäre.',
	'set.k.federation.saml_nameid_format.emailAddress': 'E-Mail-Adresse',
	'set.k.federation.saml_nameid_format.persistent': 'Dauerhafte Kennung',
	'set.k.federation.saml_nameid_format.transient': 'Flüchtige Kennung',
	'set.k.federation.saml_nameid_format.unspecified': 'Nicht festgelegt',
	'set.k.federation.saml_sso_binding': 'Binding der Anmeldung',
	'set.k.federation.saml_sso_binding.desc':
		'Das Binding, über das ein neuer externer Identitätsanbieter angemeldet wird, wenn seine Metadaten beide anbieten oder keines nennen. HTTP-Redirect sendet eine signierte Anfrage, HTTP-POST eine unsignierte.',
	'set.k.federation.saml_sso_binding.HTTP-POST': 'HTTP-POST',
	'set.k.federation.saml_sso_binding.HTTP-Redirect': 'HTTP-Weiterleitung',
	'set.k.federation.saml_slo_binding': 'Binding der Abmeldung',
	'set.k.federation.saml_slo_binding.desc':
		'Das Standard-Binding für Abmeldeanfragen, verwendet, wenn die Metadaten beide anbieten oder keines nennen. Ein Anbieterprofil mit eigenem Binding (das Profil legacy) behält es.',
	'set.k.federation.saml_slo_binding.HTTP-POST': 'HTTP-POST',
	'set.k.federation.saml_slo_binding.HTTP-Redirect': 'HTTP-Weiterleitung',
	'set.section.samlInstitution': 'Einrichtung',
	'set.section.samlInstitution.desc':
		'Die Einrichtung, für die dieser Mandant steht: die Domains, unter denen seine Kennungen ausgestellt werden, und ihr Name. Nur die Plattform kann sie ändern; Administratoren des Mandanten können sie lesen. Solange nichts gesetzt ist, ändern sich SAML-Assertions und Metadaten nicht.',
	'set.k.institution.scopes': 'Bereiche',
	'set.k.institution.scopes.desc':
		'Domainnamen, durch Kommas getrennt; der erste ist der Standard (zum Beispiel example.ac.jp,med.example.ac.jp). Kleingeschrieben, ohne Platzhalter, höchstens 20. Sobald gesetzt, enthalten SAML-Assertions eduPersonScopedAffiliation und eduPersonPrincipalName nur unter diesen Domains: Ein Wert unter einer anderen Domain wird weggelassen und im Auditlog festgehalten, ein Wert ohne Domain erhält den Standard. Die Metadaten führen sie auf (shibmd:Scope), und einem Dienstanbieter kann der Standard als schacHomeOrganization mitgegeben werden. Ändern Sie sie nicht, solange Dienstanbieter sich auf die alten verlassen: Sie behalten die Metadaten bis zu einen Tag. OIDC ist nicht betroffen.',
	'set.k.institution.display_names': 'Namen',
	'set.k.institution.display_names.desc':
		'Der Name der Einrichtung in jeder Sprache, als JSON-Text mit mindestens ja und en (zum Beispiel {"ja": "例大学", "en": "Example University"}). Sobald gesetzt, benennen die SAML-Metadaten die Einrichtung damit, und einem Dienstanbieter kann der englische Name als Organisationsname (o) mitgegeben werden. OIDC ist nicht betroffen.',
	'set.k.oauth.id_token_signing_alg.RS256': 'RS256',
	'set.k.oauth.id_token_signing_alg.ES256': 'ES256',
	'set.k.oauth.id_token_signing_alg.PS256': 'PS256',
	'set.k.oauth.refresh_token_rotation.desc':
		'Ein benutztes Token wird ungültig, ein kompromittiertes kann also nicht erneut verwendet werden. Empfohlen: eingeschaltet lassen.',
	'set.k.oauth.refresh_token_sliding_window_enabled': 'Gültigkeit bei jeder Nutzung verlängern',
	'set.k.oauth.refresh_token_sliding_window_enabled.desc':
		'Jede Nutzung des Refresh-Tokens startet seine Gültigkeit neu.',
	'set.k.oauth.refresh_token_absolute_expiry_enabled':
		'Obergrenze festlegen, die Verlängern nicht überschreitet',
	'set.k.oauth.refresh_token_absolute_expiry_enabled.desc':
		'Begrenzt die Zeit seit dem ersten Token. Danach meldet sich die Person erneut an.',
	'set.k.oauth.refresh_token_absolute_expiry': 'Obergrenze (ab dem ersten Token)',
	'set.k.oauth.offline_access_required': 'Nur an Apps ausstellen, die offline_access anfordern',
	'set.k.oauth.offline_access_required.desc':
		'Aus: Refresh-Tokens werden unabhängig von den angeforderten Scopes ausgestellt.',
	'set.k.oauth.refresh_id_token_reissue': 'Beim Erneuern auch ein neues ID-Token ausstellen',

	'set.k.session.backchannel_on_failure': 'Wenn eine Benachrichtigung nicht ankommt',
	'set.k.session.backchannel_on_failure.desc':
		'Was geschieht, wenn auch Wiederholungen die Benachrichtigung nicht zustellen.',
	'set.k.session.backchannel_on_failure.ignore': 'Nichts',
	'set.k.session.backchannel_on_failure.log': 'Ins Protokoll schreiben',
	'set.k.session.backchannel_on_failure.error': 'Als Fehler behandeln',
	'set.k.session.backchannel_retry_max_attempts': 'Wiederholungen',
	'set.k.session.backchannel_logout_token_exp': 'Gültigkeit des Logout-Tokens',
	'set.k.session.backchannel_request_timeout_ms': 'Auf die Antwort der App warten',
	'set.k.session.backchannel_retry_initial_delay_ms': 'Zeit bis zur ersten Wiederholung',
	'set.k.session.backchannel_retry_max_delay_ms': 'Längste Zeit zwischen Wiederholungen',
	'set.k.session.backchannel_retry_backoff_multiplier':
		'Faktor, um den die Zeit zwischen Wiederholungen wächst',

	'set.k.identity_mapping.oidc_default_set_id': 'Standard-Mapping (OIDC)',
	'set.k.identity_mapping.oidc_default_set_id.desc':
		'Die ID des Mappings für Apps dieses Bereichs, die kein eigenes gewählt haben. Nicht gesetzt bedeutet: kein Standard, es wird kein Mapping angewendet. Ein Tenant kann none eintragen, um auch den Standard der Plattform nicht zu verwenden. Es kann nur ein aktives Mapping angegeben werden. Apps ohne eigenes Mapping verwenden ihn für ID-Token, UserInfo und Zustimmungsbildschirm; eine App kann mit ihrem eigenen none aussteigen. Ist das genannte Mapping nicht nutzbar (gelöscht, inaktiv, ungültig), können sich diese Apps nicht anmelden, bis es korrigiert oder der Wert gelöscht wird.',

	'set.k.bulk_apply.max_tenants_per_request': 'Sammelanwendung: Tenants pro Anfrage',
	'set.k.bulk_apply.max_tenants_per_request.desc':
		'Die höchste Zahl an Tenants, die eine Sammelanwendung nennen darf; ein doppelt genannter Tenant zählt einmal. Jeder Tenant kostet mehrere Subrequests und etwas Laufzeit, daher passt nur eine begrenzte Zahl in eine Anfrage; größere Aufgaben werden auf mehrere Anfragen verteilt. Wird auf 1 bis 100 begrenzt. Plattformeinstellung; Standard 25.',

	'set.k.bulk_apply.max_keys_per_request': 'Sammelanwendung: Einstellungen pro Anfrage',
	'set.k.bulk_apply.max_keys_per_request.desc':
		'Die höchste Zahl an Einstellungen (gesetzte oder gelöschte Schlüssel, über alle Kategorien), die eine Sammelanwendung enthalten darf. Wird auf 1 bis 100 begrenzt. Plattformeinstellung; Standard 20.',

	'set.k.tenant_backup.boundary_deadline': 'Zeitfenster des Backup-Snapshots',
	'set.k.tenant_backup.boundary_deadline.desc':
		'Die längste Zeit, die ein Tenant-Backup die Schreibvorgänge des Tenants anhalten darf, während es seinen Snapshot erstellt. Schreibvorgänge werden nur abgelehnt, bis der Snapshot steht, meist wenige Sekunden; das Zeitfenster zählt, wenn ein Backup mittendrin abbricht, denn dann bleiben Schreibvorgänge bis zu seinem Ende abgelehnt. Wählen Sie ein längeres Fenster, wenn Backups mit backup_boundary_not_held fehlschlagen. Plattformeinstellung; Standard 5 Sekunden.',
	'set.k.tenant_backup.boundary_deadline.5s': '5 Sekunden',
	'set.k.tenant_backup.boundary_deadline.15s': '15 Sekunden',
	'set.k.tenant_backup.boundary_deadline.60s': '60 Sekunden',
	'set.k.tenant_backup.export_notice_ttl': 'Backup-Ankündigung an Hintergrundarbeit',
	'set.k.tenant_backup.export_notice_ttl.desc':
		'Bevor ein Tenant-Backup seinen Snapshot erstellt, bittet es die Hintergrundarbeit (geplante Protokollwartung und andere geplante Aufgaben), ihre Schreibvorgänge auszusetzen, damit der Snapshot nicht auf sie warten muss. Anfragen von Benutzern werden nie angehalten. So lange gilt die Ankündigung, wenn das Backup sie nicht mehr erneuert; die Hintergrundarbeit des Tenants und die der ganzen Umgebung wartet höchstens so lange. Aus sendet keine Ankündigung. Plattformeinstellung; Standard 2 Minuten.',
	'set.k.tenant_backup.export_notice_ttl.off': 'Aus',
	'set.k.tenant_backup.export_notice_ttl.1m': '1 Minute',
	'set.k.tenant_backup.export_notice_ttl.2m': '2 Minuten',
	'set.k.tenant_backup.export_notice_ttl.5m': '5 Minuten',
	'set.k.tenant_backup.export_notice_ttl.10m': '10 Minuten',
	'set.k.tenant_backup.export_notice_max_wait': 'Backup-Wartezeit auf Hintergrundarbeit',
	'set.k.tenant_backup.export_notice_max_wait.desc':
		'Wie lange ein Tenant-Backup nach seiner Ankündigung darauf wartet, dass bereits begonnene Schreibvorgänge der Hintergrundarbeit enden. Danach erstellt es seinen Snapshot wie ohne Ankündigung. Plattformeinstellung; Standard 2 Minuten.',
	'set.k.tenant_backup.export_notice_max_wait.30s': '30 Sekunden',
	'set.k.tenant_backup.export_notice_max_wait.1m': '1 Minute',
	'set.k.tenant_backup.export_notice_max_wait.2m': '2 Minuten',
	'set.k.tenant_backup.export_notice_max_wait.5m': '5 Minuten',

	'set.k.tenant_capabilities.webhooks': 'Tenants dürfen Webhooks nutzen',
	'set.k.tenant_capabilities.webhooks.desc':
		'Aus: Tenants können Webhooks nicht über die Admin-API verwalten, und für Tenants wird kein Webhook zugestellt. Ereignisse, die in dieser Zeit auftreten, werden verworfen und nicht nachgeliefert. Fällige Konto-Webhook-Ereignisse in der Warteschlange werden bei der Verarbeitung verworfen und im Systemprotokoll festgehalten (webhook.outbox.dropped); Ereignisse, die beim Wiedereinschalten noch warten, werden zugestellt. Plattformadministratoren sind an der Admin-API ausgenommen. Eine Änderung wirkt nach etwa einer Minute. Standardmäßig an.',

	'set.k.tenant_capabilities.dynamic_client_registration':
		'Tenants dürfen die dynamische Client-Registrierung nutzen',
	'set.k.tenant_capabilities.dynamic_client_registration.desc':
		'Aus: Die öffentliche Registrierung (POST /register), die Client-Konfigurationsendpunkte und Initial Access Tokens werden abgelehnt, und die Discovery veröffentlicht den Registrierungsendpunkt nicht mehr. Tenants können auch ihre Einstellungen zur dynamischen Client-Registrierung nicht ändern. Standardmäßig an.',

	'set.k.tenant_capabilities.external_plugins': 'Tenants dürfen externe Plugins nutzen',
	'set.k.tenant_capabilities.external_plugins.desc':
		'Aus: Für Tenants wird nichts aus externen Plugins ausgeführt, und niemand kann ein externes Plugin aktivieren (auch Plattformadministratoren nicht). Tenants können Zugangsdaten und Plugin-Einstellungen nicht ändern; Plattformadministratoren können Zugangsdaten und Einstellungen weiter verwalten, aber für Tenants läuft nichts. Eingebaute Plugins (E-Mail-Benachrichtiger, CAPTCHA, TOTP) sind nicht betroffen. Das Stoppen übernimmt ein periodischer Job Tenant für Tenant und kann bei vielen Tenants mehrere Minuten oder länger dauern. Eine Wiederherstellung aus einem Tenant-Backup stellt externe Plugin-Installationen nicht wieder her. Standardmäßig an.',

	'set.k.tenant_capabilities.bulk_jobs': 'Tenants dürfen Massenjobs ausführen',
	'set.k.tenant_capabilities.bulk_jobs.desc':
		'Aus: Weder Tenants noch Plattformadministratoren können Massenjobs anlegen (Benutzerimport, Massenänderung, Berichtserstellung, Massenmitglieder einer Organisation). Wartende Jobs starten nicht, sondern enden als blockiert und müssen nach dem Wiedereinschalten neu angelegt werden. Vorhandene Jobs und ihre Ergebnisse bleiben lesbar. Standardmäßig an.',

	'set.k.tenant_capabilities.admin_sent_email':
		'Tenant-Administratoren dürfen E-Mail versenden lassen',
	'set.k.tenant_capabilities.admin_sent_email.desc':
		'Aus: Ein Administrator eines Tenants kann den Dienst nicht mehr auffordern, E-Mail zu senden: die Aktion „E-Mail senden“ für einen Benutzer, Registrierungseinladungen an eine E-Mail-Adresse, per E-Mail zugestellte Admin-Einladungen (Anlegen und erneut Senden) und die Test-E-Mail eines E-Mail-Provider-Plugins. Admin-Einladungen, deren Code in der API-Antwort übergeben wird (code_delivery response), senden keine E-Mail und sind nicht betroffen; ebenso wenig E-Mails aus Endnutzer-Abläufen (Anmeldecodes, Bestätigung). Plattformadministratoren sind an der Admin-API ausgenommen. Standardmäßig an.',

	'set.k.tenant_capabilities.machine_credentials':
		'Tenant-Administratoren dürfen Maschinenzugangsdaten ausstellen',
	'set.k.tenant_capabilities.machine_credentials.desc':
		'Aus: Tenant-Administratoren können keine neuen langlebigen Maschinenzugangsdaten ausstellen: Anlegen, Rotieren oder Wiederaktivieren von Maschinenzugangs-Principals und -Zugangsdaten (einschließlich Änderungen von Berechtigungen, Tenants oder Gültigkeit), Anlegen von SCIM-Tokens sowie Anlegen oder Rotieren von Check-API-Schlüsseln. Auflisten, Widerrufen, Deaktivieren und Löschen bleiben möglich. Bereits ausgestellte Zugangsdaten gelten weiter, bis sie widerrufen werden oder ablaufen. Plattformadministratoren sind an der Admin-API ausgenommen. Standardmäßig an.',

	'set.k.tenant_capabilities.email_provider_config':
		'Tenant-Administratoren dürfen den E-Mail-Provider ändern',
	'set.k.tenant_capabilities.email_provider_config.desc':
		'Aus: Tenant-Administratoren können nicht ändern, über welchen Provider oder Absender die E-Mail des Tenants läuft: die E-Mail-Einstellungen des Tenants (Provider-Reihenfolge) sowie Konfiguration, Zurücksetzen und Aktivieren der integrierten E-Mail-Notifier-Plugins. Lesen und das Deaktivieren eines Notifier-Plugins bleiben möglich. Plattformadministratoren sind an der Admin-API ausgenommen. Standardmäßig an.',

	'set.k.tenant_capabilities.directory_connectors':
		'Tenant-Administratoren dürfen Verzeichnis-Connectors konfigurieren',
	'set.k.tenant_capabilities.directory_connectors.desc':
		'Aus: Tenant-Administratoren können nicht veranlassen, dass die Plattform einen von ihnen gewählten Verzeichnis-Connector-Endpunkt aufruft: Speichern der Connector-Einstellungen (außer einem Speichern, das nur Connectors entfernt, die Verzeichnis-Anmeldung ausschaltet oder die gespeicherten Connectors unverändert lässt), Ausstellen und Rotieren von Connector-Secrets und die Integritätsprüfung des Connectors. Lesen bleibt möglich. Bereits konfigurierte Connectors funktionieren weiter. Plattformadministratoren sind an der Admin-API ausgenommen. Eine Wiederherstellung aus einem Tenant-Backup stellt die Connector-Einstellungen nicht wieder her, solange die Option aus ist, außer ein Plattformadministrator hat sie angefordert. Standardmäßig an.',

	'set.k.tenant_capabilities.external_identity_providers':
		'Tenant-Administratoren dürfen externe Identitätsanbieter konfigurieren',
	'set.k.tenant_capabilities.external_identity_providers.desc':
		'Aus: Tenant-Administratoren können externe Identitätsanbieter nicht hinzufügen oder ändern (Erstellen, Aktualisieren, OIDC-Discovery und dynamische Client-Registrierung beim Anbieter). Lesen und Löschen bleiben möglich. Bereits konfigurierte Anbieter funktionieren weiter. Plattformadministratoren sind an der Admin-API ausgenommen. Eine Wiederherstellung aus einem Tenant-Backup stellt externe Identitätsanbieter nicht wieder her, solange die Option aus ist, außer ein Plattformadministrator hat sie angefordert. Standardmäßig an.',

	'set.k.tenant_capabilities.saml_metadata_url':
		'Tenant-Administratoren dürfen SAML-Metadaten von einer URL abrufen',
	'set.k.tenant_capabilities.saml_metadata_url.desc':
		'Aus: Tenant-Administratoren können nicht veranlassen, dass die Plattform SAML-Metadaten von einer von ihnen gewählten URL abruft oder eine neue URL für späteres Abrufen speichert: Metadaten-Vorschau, Import, Aktualisierung und Zertifikatsvorschau mit URL sowie das Speichern eines SAML-Anbieters oder einer Föderationsquelle mit neuer oder geänderter Metadaten-URL. Das Einfügen von Metadaten-XML, das Beibehalten oder Löschen einer gespeicherten URL, Lesen und Löschen bleiben möglich. Bereits gespeicherte URLs werden weiter automatisch aktualisiert. Plattformadministratoren sind an der Admin-API ausgenommen. Eine Wiederherstellung aus einem Tenant-Backup stellt Anbieter und Quellen mit Metadaten-URL nicht wieder her, solange die Option aus ist, außer ein Plattformadministrator hat sie angefordert. Standardmäßig an.',

	'set.k.identity_mapping.reference_scan_tenant_limit': 'Nutzungssuche des Mappings: Tenants',
	'set.k.identity_mapping.reference_scan_tenant_limit.desc':
		'Die höchste Zahl von Tenants, deren Apps gelesen werden, wenn die Stellen gesucht werden, die ein Mapping der Plattform verwenden. Jeder Tenant ist ein Datenbankzugriff; bei mehr Tenants gilt der Rest als nicht geprüft, und Löschen oder Deaktivieren des Sets wird abgelehnt. Zwischen 1 und 1000. Plattformeinstellung; standardmäßig 200.',

	'set.k.identity_mapping.reference_scan_row_limit':
		'Nutzungssuche des Mappings: Zeilen pro Stelle',
	'set.k.identity_mapping.reference_scan_row_limit.desc':
		'Die höchste Zahl von Zeilen, die aus einer Stelle gelesen werden (Tenant-Standards, Apps eines Tenants, SAML-Anbieter eines Tenants), wenn die Nutzung eines Mappings gesucht wird. Eine größere Stelle wird abgeschnitten, und die Anzahl gilt als Untergrenze. Zwischen 10 und 5000. Plattformeinstellung; standardmäßig 500.',

	'set.k.identity_mapping.reference_scan_concurrency': 'Nutzungssuche des Mappings: Parallelität',
	'set.k.identity_mapping.reference_scan_concurrency.desc':
		'Wie viele Tenants gleichzeitig gelesen werden, wenn die Nutzung eines Mappings der Plattform gesucht wird. Zwischen 1 und 16. Plattformeinstellung; standardmäßig 8.',

	'set.k.identity_mapping.reference_display_limit': 'Nutzung des Mappings: angezeigte Verweise',
	'set.k.identity_mapping.reference_display_limit.desc':
		'Wie viele Verweise die Nutzungsantwort und die Ablehnung eines Löschens auflisten; die Anzahl ist immer die gesamte. Zwischen 1 und 100. Plattformeinstellung; standardmäßig 20.',

	'settings.advanced': 'Erweitert',
	'settings.setHere': 'Überschriebene Einstellungen: {n}',
	'settings.readOnly.title': 'Nur ansehen',
	'settings.readOnly.body':
		'Sie können diese Einstellungen nicht ändern. Bitten Sie eine berechtigte Person um die Änderung.',
	'settings.rejected': 'Dieser Wert konnte nicht gespeichert werden ({reason})',
	'settings.partial':
		'Einige Einstellungen konnten nicht gespeichert werden. Prüfen Sie die markierten.',
	'settings.setHereOption': 'Überschreiben',
	'settings.defaultFrom.platform': 'Plattform-Standard: {value}',
	'settings.defaultFrom.tenant': 'Mandanten-Standard: {value}',
	'settings.locked.platform': 'Durch die Plattform-Einstellungen festgelegt',
	'settings.inDevelopment': 'In Entwicklung: Eine Änderung wirkt sich noch nicht aus',
	'settings.locked.tenant': 'Durch die Mandanten-Einstellungen festgelegt',
	'settings.badge.locked': 'Gesperrt',
	'settings.badge.here': 'Überschrieben',
	'settings.badge.inDevelopment': 'In Entwicklung',
	'settings.notice.idTokenAlgorithm.title': 'Weicht von OpenID Connect Discovery ab',
	'settings.notice.idTokenAlgorithm.body':
		'Alle ID-Tokens werden nicht mit RS256 signiert und Apps können RS256 nicht wählen, daher bietet das Discovery-Dokument RS256 nicht mehr an, was OpenID Connect Discovery verlangt. Discovery selbst funktioniert weiterhin.',
	'settings.notice.fapi.title': 'FAPI-2.0-Anforderungen gelten',
	'settings.notice.fapi.body':
		'Anfragen, die FAPI 2.0 nicht erlaubt, etwa Autorisierungsanfragen ohne PAR, werden abgelehnt, daher funktionieren Apps ohne FAPI-Unterstützung möglicherweise nicht mehr. Discovery funktioniert weiterhin wie spezifiziert.',
	'settings.notice.exchangeCeilings.title': 'Einigen Apps wird der Token-Austausch verweigert',
	'settings.notice.exchangeCeilings.body':
		'Der Token-Austausch ist ein, Delegation ist aber nicht erlaubt; daher wird Apps im Delegationsmodus (Standard für neue Apps) der Austausch verweigert. Schalten Sie „Delegation zulassen“ ein, damit sie ihn nutzen können.',
	'settings.notice.samlDisabled.title':
		'Apps und externe IdPs, die SAML nutzen, funktionieren nicht mehr',
	'settings.notice.samlDisabled.body':
		'Bei ausgeschaltetem SAML schlagen die Anmeldung von Apps über SAML (Service Provider) und die Anmeldung über externe SAML-Identitätsanbieter fehl. Registrierte Anbieter bleiben erhalten; nach dem Einschalten funktionieren sie wieder.',
	'settings.notice.samlPostBinding.title': 'HTTP-POST sendet die Anmeldeanfrage unsigniert',
	'settings.notice.samlPostBinding.body':
		'Eine Anmeldeanfrage an einen neuen Identitätsanbieter über HTTP-POST trägt keine Signatur. Standard ist HTTP-Redirect, das signiert werden kann. Wählen Sie POST nur, wenn der Identitätsanbieter nichts anderes akzeptiert.',
	'settings.value.on': 'Ein',
	'settings.value.off': 'Aus',
	'settings.value.empty': '(keine)',
	'settings.conflict.title': 'Jemand anderes hat zuerst gespeichert',
	'settings.conflict.body':
		'Seit Sie diese Seite geöffnet haben, hat eine andere Person diese Einstellungen geändert:',
	'settings.conflict.reload': 'Neueste Werte laden',
	'settings.conflict.reload.desc': 'Ihre Änderungen werden verworfen.',
	'settings.conflict.overwrite': 'Meine Änderungen darüber speichern',
	'settings.conflict.overwrite.desc':
		'Nur die von Ihnen geänderten Einstellungen werden auf den neuesten Werten gespeichert.',

	'inherit.usingDeployment': 'Einstellung der Bereitstellung wird verwendet',
	'inherit.sourceBuiltIn': 'Authrim',

	'access.none.title': 'Sie können diese Seite nicht sehen',
	'access.none.body': 'Öffnen Sie eine andere Seite oder bitten Sie eine berechtigte Person.',
	'load.error.title': 'Konnte nicht geladen werden',
	'load.error.body': 'Versuchen Sie es gleich noch einmal.',
	'load.retry': 'Erneut versuchen',

	'persona.label': 'Art der Administration',
	'persona.platform': 'Plattform-Admin',
	'persona.platform.desc': 'Betreibt die gesamte Installation: alle Mandanten und die Plattform.',
	'persona.tenant': 'Mandanten-Admin',
	'persona.tenant.desc': 'Betreibt einen Mandanten: seine Benutzer, Apps und Einstellungen.',
	'persona.support': 'Support (eingeschränkt)',
	'persona.support.desc': 'Hilft nur Benutzern (entsperren, abmelden). Sieht keine Einstellungen.',
	'persona.viewer': 'Lesezugriff (eingeschränkt)',
	'persona.viewer.desc': 'Sieht Benutzer, Apps und Einstellungen und ändert nichts.',
	// The platform's Default methods and the profile switches (platform profile pages).
	'set.k.authentication-methods.passkey.signup_enabled': 'Passkey: Registrierung',
	'set.k.authentication-methods.passkey.login_enabled': 'Passkey: Anmeldung',
	'set.k.authentication-methods.passkey.reauth_enabled': 'Passkey: Erneute Anmeldung',
	'set.k.authentication-methods.passkey.account_link_enabled': 'Passkey: Kontoverknüpfung',
	'set.k.authentication-methods.email_otp.signup_enabled': 'Einmalcode per E-Mail: Registrierung',
	'set.k.authentication-methods.email_otp.login_enabled': 'Einmalcode per E-Mail: Anmeldung',
	'set.k.authentication-methods.email_otp.reauth_enabled':
		'Einmalcode per E-Mail: Erneute Anmeldung',
	'set.k.authentication-methods.email_otp.account_link_enabled':
		'Einmalcode per E-Mail: Kontoverknüpfung',
	'set.k.authentication-methods.totp.signup_enabled': 'Authenticator-App (TOTP): Registrierung',
	'set.k.authentication-methods.totp.login_enabled': 'Authenticator-App (TOTP): Anmeldung',
	'set.k.authentication-methods.totp.reauth_enabled': 'Authenticator-App (TOTP): Erneute Anmeldung',
	'set.k.authentication-methods.totp.account_link_enabled':
		'Authenticator-App (TOTP): Kontoverknüpfung',
	'set.k.authentication-methods.did.login_enabled': 'DID: Anmeldung',
	'set.k.authentication-methods.directory_password.enabled': 'Directory Password: Anmeldung',
	'set.k.authentication-methods.guest.login_enabled': 'Gastanmeldung zulassen',
	'set.k.authentication-methods.passkey.guest_upgrade_enabled': 'Gastkonto mit Passkey umwandeln',
	'set.k.authentication-methods.email_otp.guest_upgrade_enabled':
		'Gastkonto mit E-Mail-Einmalcode umwandeln',
	'set.k.authentication-methods.totp.preset': 'Voreinstellung der Authenticator-App',
	'set.k.authentication-methods.totp.preset.compatible': 'Kompatibel',
	'set.k.authentication-methods.totp.preset.strong': 'Stark',
	'set.k.authentication-methods.totp.default_acr': 'ACR einer Anmeldung mit Authenticator-App',
	'set.k.profiles.method.tenant_change_allowed':
		'Mandanten dürfen Methodenprofile der Plattform ändern',
	'set.k.profiles.method.tenant_create_allowed':
		'Mandanten dürfen eigene Methodenprofile erstellen',
	'set.k.profiles.method.default_locked':
		'Default-Methoden sperren (Werte der Mandanten gelten nicht)',
	'set.k.profiles.session.tenant_change_allowed':
		'Mandanten dürfen Sitzungsprofile der Plattform ändern',
	'set.k.profiles.session.tenant_create_allowed':
		'Mandanten dürfen eigene Sitzungsprofile erstellen',
	'set.k.profiles.session.default_locked':
		'Default-Sitzungsregeln sperren (Werte der Mandanten gelten nicht)',
	'set.section.stepUpApproval': 'Zwei-Personen-Freigabe',
	'set.section.stepUpApproval.desc':
		'Hat kein anderer Administrator eine Rolle, die einen Vorgang freigeben darf, genügt die starke Identitätsprüfung. Solange die Zwei-Personen-Freigabe genutzt wird, brauchen auch Vorgänge, die Freigebende verringern, etwa das Sperren eines Administrators oder der Entzug einer Rolle, sowie das Lockern der Einstellungen zur Identitätsprüfung diese Freigabe.',
	'set.section.stepUpApproval.show': 'Einstellungen anzeigen',
	'set.k.security.admin_step_up_l3_applies_to_roles': 'Rollen mit Zwei-Personen-Freigabe',
	'set.k.security.admin_step_up_l3_include_top_rank': 'Höchsten Rang einbeziehen',
	'set.k.security.admin_step_up_l3_include_top_rank.desc':
		'Administratoren des höchsten Rangs brauchen dann die Freigabe einer anderen Person dieses Rangs.',
	'set.k.security.admin_step_up_l3_approver_rank': 'Freigeben darf, nach Rang',
	'set.k.security.admin_step_up_l3_approver_rank.higher_only': 'Nur eine höhere Rolle',
	'set.k.security.admin_step_up_l3_approver_rank.peers_allowed': 'Auch Gleichrangige',
	'set.k.security.admin_step_up_l3_approver_rank.desc':
		'Der höchste Rang kann sich auch bei „Nur eine höhere Rolle“ gegenseitig freigeben.',
	'set.k.security.admin_step_up_l3_approver_scope': 'Woher die Freigabe kommt',
	'set.k.security.admin_step_up_l3_approver_scope.tenant': 'Gesamter Mandant',
	'set.k.security.admin_step_up_l3_approver_scope.operator_groups':
		'Administratorgruppen der anfragenden Person',
	'set.k.security.admin_step_up_l3_approver_scope.desc':
		'Der höchste Rang darf in beiden Fällen freigeben.',
	'set.k.security.admin_step_up_l3_request_ttl_seconds': 'Gültigkeit einer Anfrage (Sekunden)',
	'set.k.security.admin_step_up_l3_approval_use_window_seconds':
		'Zeit zum Nutzen einer Freigabe (Sekunden)',
	'set.k.security.admin_step_up_l3_max_open_requests': 'Offene Anfragen je Administrator',
	'set.roles.all': 'Alle Rollen',
	'set.roles.chosen': 'Ausgewählte Rollen',
	'set.roles.pick': 'Rollen',
	'set.roles.none': 'Ohne ausgewählte Rolle gilt es für niemanden.',
	'set.roles.unread': 'Die Rollenliste konnte nicht geladen werden.',
	'set.level.L1': 'Identitätsprüfung',
	'set.level.L2': 'Starke Identitätsprüfung',
	'set.level.L3': 'Zwei-Personen-Freigabe',
	'set.level.for': 'Prüfung für {name}',
	'set.level.remove': 'Anhebung von {name} entfernen',
	'set.level.add': 'Vorgang hinzufügen'
};

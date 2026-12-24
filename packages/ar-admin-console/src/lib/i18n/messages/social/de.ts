import type { jaSocial } from './ja';

export const deSocial: Record<keyof typeof jaSocial, string> = {
	'soc.list.title': 'Soziale Anbieter',
	'soc.list.desc':
		'Externe Konten, mit denen sich Personen anmelden können. Wählen Sie einen Anbieter, um ihn im Dienstablauf zu bearbeiten.',
	'soc.serviceFlows': 'Dienstabläufe öffnen',
	'soc.add': 'Anbieter hinzufügen',
	'soc.col.name': 'Name',
	'soc.col.type': 'Typ',
	'soc.col.host': 'Host',
	'soc.col.redirect': 'Redirect-URI',
	'soc.col.enabled': 'Aktiviert',
	'soc.col.actions': 'Aktionen',
	'soc.open': '{name} öffnen',
	'soc.enable': '{name} aktivieren',
	'soc.delete': '{name} löschen',
	'soc.delete.title': '{name} löschen?',
	'soc.delete.body':
		'Mit diesem Anbieter kann man sich nicht mehr anmelden. Dies lässt sich nicht rückgängig machen.',
	'soc.delete.confirm': 'Löschen',
	'soc.empty': 'Noch keine sozialen Anbieter',
	'soc.noAccess': 'Sie haben keinen Zugriff auf diese Seite',
	'soc.loadFailed': 'Laden fehlgeschlagen',
	'soc.toast.added':
		'{name} hinzugefügt. Registrieren Sie die Redirect-URI und aktivieren Sie den Anbieter dann.',
	'soc.toast.enabled': '{name} aktiviert',
	'soc.toast.disabled': '{name} deaktiviert',
	'soc.toast.deleted': '{name} gelöscht',
	'soc.error.change': 'Änderung fehlgeschlagen',
	'soc.error.conflict':
		'Ein anderer Administrator hat den Eintrag geändert. Prüfen Sie die neu geladenen Werte.',
	'soc.error.forbidden':
		'Nicht erlaubt. Ihnen fehlt die Berechtigung, oder die Plattform hat externe Anbieter deaktiviert.',
	'soc.new.title': 'Anbieter hinzufügen',
	'soc.new.submit': 'Hinzufügen',
	'soc.f.template': 'Anbieter',
	'soc.f.template.oauth2': 'Andere (OAuth 2.0)',
	'soc.f.template.oidc': 'Andere (OpenID Connect)',
	'soc.new.oidc': 'Andere OpenID-Connect-Anbieter fügen Sie unter Dienstabläufe hinzu.',
	'soc.f.name': 'Name',
	'soc.f.slug': 'Name in der URL',
	'soc.f.slug.hint': 'Kleinbuchstaben, Ziffern und Bindestriche. Teil der Redirect-URI.',
	'soc.f.redirect': 'Redirect-URI',
	'soc.f.redirect.hint': 'Registrieren Sie genau diese Adresse in der Konsole des Anbieters.',
	'soc.f.redirect.unknown':
		'Nicht angezeigt: Die Issuer-URL des Mandanten konnte nicht gelesen werden.',
	'soc.f.clientId': 'Client-ID',
	'soc.f.secret': 'Client-Geheimnis',
	'soc.f.scopes': 'Scopes',
	'soc.f.scopes.hint': 'Durch Leerzeichen getrennt.',
	'soc.f.directory': 'Verzeichnis (Mandant)',
	'soc.f.directory.hint': 'common, organizations, consumers oder eine Verzeichnis-ID bzw. Domain.',
	'soc.f.teamId': 'Team-ID',
	'soc.f.keyId': 'Schlüssel-ID',
	'soc.f.privateKey': 'Privater Schlüssel (Inhalt der .p8-Datei)',
	'soc.f.privateKey.stored': 'Ein Schlüssel ist hinterlegt. Nur zum Ersetzen eingeben.',
	'soc.f.authorizationEndpoint': 'Autorisierungsendpunkt',
	'soc.f.tokenEndpoint': 'Token-Endpunkt',
	'soc.f.userinfoEndpoint': 'Userinfo-Endpunkt',
	'soc.f.subjectClaim': 'Feld für die Benutzer-ID',
	'soc.f.subjectClaim.hint': 'Das Feld in der Userinfo-Antwort, das die Person identifiziert.',
	'soc.f.autoLink': 'Per verifizierter E-Mail mit vorhandenem Konto verknüpfen',
	'soc.f.autoLink.desc': 'Gibt es ein Konto mit derselben E-Mail-Adresse, wird darin angemeldet.',
	'soc.f.jit': 'Bei der ersten Anmeldung ein Konto anlegen',
	'soc.f.jit.desc': 'Legt für Personen ohne Konto eines an.',
	'soc.f.verified': 'Verifizierte E-Mail verlangen',
	'soc.f.verified.desc':
		'Eine vom Anbieter nicht als verifiziert gemeldete E-Mail wird nicht zum Anmelden oder Verknüpfen verwendet.',
	'soc.problem.required': 'Erforderlich',
	'soc.problem.slug': 'Nur Kleinbuchstaben, Ziffern und Bindestriche verwenden',
	'soc.problem.slugTaken': 'Dieser Name ist bereits vergeben',
	'soc.problem.url': 'Geben Sie eine https://-URL ein',
	'soc.problem.appleId': 'Geben Sie 10 Zeichen ein',
	'set.section.socialProvisioning': 'Konten bei der ersten Anmeldung anlegen',
	'set.section.socialProvisioning.desc':
		'Gilt für alle externen Anbieter. Ein Konto wird nur angelegt, wenn auch der Anbieter es erlaubt.',
	'set.section.socialCallbacks': 'Anfragen von Anbietern',
	'set.section.socialRevocation': 'Token-Widerruf',
	'set.k.external_idp.jit_provisioning_enabled': 'Konten automatisch anlegen',
	'set.k.external_idp.jit_provisioning_enabled.desc':
		'Legt bei der ersten Anmeldung über einen externen Anbieter ein Konto an.',
	'set.k.external_idp.jit_update_on_login': 'Profil bei jeder Anmeldung aktualisieren',
	'set.k.external_idp.jit_update_on_login.desc': 'Überschreibt es mit den Werten des Anbieters.',
	'set.k.external_idp.jit_update_fields': 'Zu aktualisierende Felder',
	'set.k.external_idp.jit_update_fields.desc':
		'Profilfelder für Anbieter ohne eigene Liste. [] aktualisiert keine.',
	'set.k.external_idp.jit_require_verified_email': 'Nur mit verifizierter E-Mail',
	'set.k.external_idp.jit_require_verified_email.desc':
		'Ein Konto wird nur angelegt, wenn der Anbieter die E-Mail als verifiziert meldet.',
	'set.k.external_idp.jit_allowed_provider_ids': 'Anbieter, die Konten anlegen dürfen',
	'set.k.external_idp.jit_allowed_provider_ids.desc':
		'Durch Kommas getrennte IDs. Leer erlaubt alle.',
	'set.k.external_idp.jit_default_role_id': 'Rolle für neue Konten',
	'set.k.external_idp.jit_default_role_id.desc':
		'Wird vergeben, wenn keine Zuweisungsregel passt. Leer vergibt keine.',
	'set.k.external_idp.signed_request_max_age_seconds': 'Gültigkeit signierter Anfragen',
	'set.k.external_idp.signed_request_max_age_seconds.desc':
		'Wie lange nach Ausstellung eine signierte Anfrage (Facebook-Datenlöschung) angenommen wird. Kürzer ist sicherer.',
	'set.k.external_idp.token_revocation_timeout_ms': 'Zeitlimit für den Widerruf',
	'set.k.external_idp.token_revocation_timeout_ms.desc':
		'Wie lange eine Löschung personenbezogener Daten auf den Token-Widerruf wartet. Gelöscht wird trotzdem.'
};

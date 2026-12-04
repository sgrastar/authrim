import type { jaTenantDiscovery } from './ja';

export const deTenantDiscovery: Record<keyof typeof jaTenantDiscovery, string> = {
	'td.page.desc':
		'Wie eine Anfrage einem Mandanten zugeordnet wird, und wie jemand am gemeinsamen Einstieg seinen Mandanten findet, wenn das nicht möglich ist.',

	'td.order.title': 'Reihenfolge der Zuordnung',
	'td.order.desc':
		'Der Hostname wird von oben nach unten gegen diese Regeln geprüft; die erste zutreffende entscheidet, die übrigen werden nicht mehr angesehen.',
	'td.order.step.ui_host.title': 'Die gemeinsamen Anmelde-Hosts',
	'td.order.step.ui_host.body':
		'Die Adressen der gemeinsamen Anmelde- und Mandantensuch-Seiten nennen keinen Mandanten: Die Person ist am gemeinsamen Einstieg.',
	'td.order.step.naked_domain.title': 'Die Basisdomain selbst',
	'td.order.step.naked_domain.body':
		'Ob die bloße Basisdomain den Hauptmandanten bezeichnet, ist eine Einstellung der Bereitstellung (NAKED_DOMAIN_AS_ISSUER). Standardmäßig ist sie „nicht gefunden“.',
	'td.order.step.subdomain.title': 'Die eigene Adresse eines Mandanten (unter der Basisdomain)',
	'td.order.step.subdomain.body':
		'Das Label direkt unter der Basisdomain ist die Mandanten-ID (acme.{base} → acme). Zwei oder mehr Labels werden abgewiesen. Für eine Adresse unter der Basisdomain werden keine eigenen Domains geprüft.',
	'td.order.step.custom_domain.title': 'Eigene Domains',
	'td.order.step.custom_domain.body':
		'Jeder andere Hostname wird mit den für Mandanten registrierten eigenen Domains verglichen. Nur eine aktive zählt; eine noch in Prüfung oder fehlgeschlagene löst nicht auf, auch wenn sie passt.',
	'td.order.where': 'Eingestellt unter',
	'td.order.where.tenants': 'Mandantenliste',
	'td.order.then':
		'Steht der Mandant fest, öffnet sich seine Anmeldeseite. Wer am gemeinsamen Einstieg ist, findet seinen Mandanten so, wie es unten unter „Den Mandanten finden“ steht.',
	'td.order.now': 'Jetzt',
	'td.order.where.deployment': 'Bei der Bereitstellung festgelegt (aus der Konsole nicht änderbar)',
	'td.order.where.deploymentOrSetting':
		'Bei der Bereitstellung festgelegt (UI_URL / ADMIN_UI_URL; nicht über die Konsole änderbar). Angezeigt wird die Anmelde-URL, die die Mandanteninfo nennt; die Plattformeinstellung tenant.ui_base_url ersetzt sie, falls gesetzt (nur Admin-API; sie ändert die genannte URL, nicht den von der Regel reservierten Host)',
	'td.order.where.domains':
		'Seite des Mandanten → Eigene Domains (aus der Mandantenliste geöffnet)',
	'td.order.naked.tenant':
		'→ bezeichnet den primären Mandanten {tenant} (NAKED_DOMAIN_AS_ISSUER ein)',
	'td.order.naked.unknown': 'ob sie den primären Mandanten bezeichnet, ist unbekannt',
	'td.order.adminHosts': 'Host der Admin-Konsole',
	'td.order.noTenants': 'Kein aktiver Mandant',
	'td.order.more': 'und {n} weitere',
	'td.order.then.where':
		'Einstellungen → Allgemein (was geschieht, sobald der Mandant bekannt ist)',

	'td.env.unknown': 'Unbekannt',
	'td.env.none': 'Keine',
	'td.env.single.title': 'Diese Bereitstellung hat einen Mandanten',
	'td.env.single.body':
		'Mandanten haben keine eigenen Adressen, daher ist jeder Hostname dieser eine Mandant, und die Mandantensuche wird nicht verwendet. Mit einer Basisdomain laufen mehrere Mandanten; dann gelten die Regeln hier.',
	'td.env.noPreview.title': 'Die Umgebung kann nicht angezeigt werden',
	'td.env.noPreview.body':
		'Das Lesen der Mandantenliste und der eigenen Domains erfordert die Reichweite des Systemadministrators. Die Einstellungen unten folgen ihren eigenen Berechtigungen.',
	'td.env.loadFailed.title': 'Die Umgebung konnte nicht gelesen werden',
	'td.env.loadFailed.body':
		'Die Listen der Mandanten oder eigenen Domains konnten nicht gelesen werden; das Ausprobieren eines Hostnamens antwortet nur aus dem, was gelesen wurde.',
	'td.env.retry': 'Erneut lesen',

	'td.try.title': 'Einen Hostnamen ausprobieren',
	'td.try.desc':
		'Geben Sie eine Adresse ein, die Personen öffnen, um zu sehen, welche Regel sie trifft und welcher Mandant daraus wird. Es wird nichts geändert.',
	'td.try.label': 'Hostname oder URL',
	'td.try.placeholder': 'z. B. acme.{base}',
	'td.try.placeholderNoBase': 'z. B. login.example.com',
	'td.try.hint':
		'Schema, Pfad und Port werden ignoriert; Groß- und Kleinschreibung spielt keine Rolle.',
	'td.try.empty': 'Geben Sie einen Hostnamen ein, um zu sehen, wie er zugeordnet würde.',
	'td.try.trace': 'Geprüfte Regeln',
	'td.try.step.matched': 'Hier entschieden',
	'td.try.step.passed': 'Kein Treffer, weiter',
	'td.try.step.skipped': 'Nicht geprüft',
	'td.try.step.unknown': 'Von hier nicht erkennbar',
	'td.try.resultTitle': 'Ergebnis',
	'td.try.result.invalid.empty': 'Geben Sie einen Hostnamen ein.',
	'td.try.result.invalid.format':
		'Kein gültiger Hostname: Buchstaben, Ziffern und Bindestriche, durch Punkte verbunden.',
	'td.try.result.single_tenant': 'Mandant {tenant} (diese Bereitstellung hat einen Mandanten).',
	'td.try.result.admin_ui':
		'Der Host der Verwaltungskonsole: eine reservierte Adresse, nie ein Mandant.',
	'td.try.result.common_entry':
		'Der gemeinsame Einstieg. Noch ist kein Mandant bekannt; die Person findet ihren.',
	'td.try.result.tenant.subdomain':
		'Mandant {tenant}: Das Label direkt unter der Basisdomain entspricht seiner ID.',
	'td.try.result.tenant.naked_domain':
		'Mandant {tenant}: Die Basisdomain selbst ist der Aussteller des primären Mandanten.',
	'td.try.result.tenant.custom_domain':
		'Mandant {tenant}: Der Hostname ist eine seiner aktiven eigenen Domains.',
	'td.try.result.tenant.unknownName': 'ID {id} (nicht in der Mandantenliste)',
	'td.try.result.naked_domain':
		'Die Basisdomain selbst. Je nach einer Einstellung der Bereitstellung ist das der Hauptmandant oder „nicht gefunden“; die Konsole kann es nicht erkennen.',
	'td.try.result.invalid.sub_subdomain':
		'Abgelehnt (400): eine Adresse mit zwei oder mehr Teilen unter der Basisdomain ist fehlerhaft.',
	'td.try.result.not_found.unknown_tenant':
		'Nicht gefunden (404): Es gibt keinen Mandanten mit der ID {id}.',
	'td.try.result.not_found.domain_inactive':
		'Nicht gefunden (404): {host} ist für Mandant {tenant} registriert, aber noch nicht aktiv (Status: {status}). Sobald aktiv, löst sie auf.',
	'td.try.result.not_found.no_domain':
		'Nicht gefunden (404): Kein Mandant hat diesen Hostnamen. Registrieren Sie ihn als eigene Domain, um ihn zu verwenden.',
	'td.try.result.unknown.base_domain':
		'Nicht feststellbar: Die Basisdomain konnte nicht gelesen werden, daher lässt sich keine Regel anwenden. „Erneut lesen“ verwenden.',
	'td.try.result.unknown.domains':
		'Nicht feststellbar: Die eigenen Domains konnten nicht gelesen werden, daher ist unbekannt, ob dieser Hostname registriert ist.',
	'td.try.tenantState': 'Status des Mandanten: {state}',
	'td.try.tenantStateWarning':
		'Der Mandant ist nicht aktiv; eine Anfrage an diese Adresse erhält „nicht gefunden“ (404), bis er es ist.',
	'td.try.visitor': 'Was jemand sieht, der /login unter dieser Adresse öffnet',
	'td.try.visitor.tenant_login': 'Direkt die Anmeldeseite des Mandanten.',
	'td.try.visitor.discover_first':
		'Zuerst die gemeinsame Mandantensuche („Zuerst den Mandanten suchen“ ist eingeschaltet).',
	'td.try.visitor.discover': 'Die gemeinsame Mandantensuche.',
	'td.try.visitor.discover_skipped':
		'Bei einem aktiven Mandanten wird die Mandantensuche in der Regel übersprungen und dessen Anmeldeseite geöffnet (die Laufzeit prüft zuerst, dass der Mandant erreichbar ist).',
	'td.try.visitor.error': 'Ein Fehler; es öffnet sich keine Anmeldeseite.',
	'td.try.visitor.no_login_ui':
		'Diese Bereitstellung betreibt keine Anmeldeoberfläche; /login wird nicht gefunden (404).',
	'td.try.visitor.admin_ui':
		'Der reservierte Host der Verwaltungskonsole. /login bedient die Anmeldeoberfläche nur, wo der Pfad-Proxy eingeschaltet ist; die Konsole kann es nicht feststellen.',
	'td.try.visitor.unknown': 'Hängt von einer Einstellung der Bereitstellung ab.',
	'td.try.visitor.settings_unknown':
		'Unbekannt: Die gespeicherten Einstellungen konnten nicht gelesen werden.',
	'td.try.visitorNote':
		'Beantwortet aus den Einstellungen der Plattform. Ein Mandant mit eingeschalteter Mandantenüberschreibung kann sich an seiner eigenen Adresse anders verhalten.',
	'td.try.behaviourUnsaved':
		'Ungespeicherte Änderungen werden nicht berücksichtigt: Die Antwort nutzt die gespeicherten Einstellungen.',

	'td.method.email_exact': 'E-Mail-Adresse',
	'td.method.email_exact.desc': 'Den Mandanten anhand der E-Mail-Adresse finden.',
	'td.method.tenant_code': 'Mandantencode',
	'td.method.tenant_code.desc': 'Den Mandanten durch Eingabe seines Codes nennen.',
	'td.method.tenant_slug': 'Mandanten-Slug',
	'td.method.tenant_slug.desc':
		'Den Mandanten durch Eingabe seines Slugs (der Kurzname in Adressen) nennen.',
	'td.method.wayf': 'Den Mandanten aus einer Liste wählen',
	'td.method.wayf.desc': 'Die aktiven Mandanten mit Namen auflisten und wählen lassen.',
	'td.method.none':
		'Schalten Sie mindestens einen Weg ein: Ohne könnte niemand seinen Mandanten finden.',
	'td.method.emailOff':
		'Nur E-Mail ist eingeschaltet, aber „Wie E-Mail abgeglichen wird“ steht auf „Nicht verwendet“; es bleibt kein Weg. Einen anderen Weg einschalten oder den E-Mail-Abgleich ändern.',
	'td.method.manualOnly':
		'„Nie automatisch entscheiden“ braucht den Mandantencode, den Slug oder die Liste. Mit E-Mail allein kommt niemand weiter.'
};

import type { jaStorageTopology } from './ja';

/** Platform → Infrastructure → Storage topology. Spread into `../de.ts`. */
export const deStorageTopology: Record<keyof typeof jaStorageTopology, string> = {
	'stor.page.desc': 'Wo die Plattform ihre Daten ablegt. Vorerst nur das Protokollarchiv.',
	'stor.logArchive.title': 'Protokollarchiv',
	'stor.logArchive.desc':
		'Wie lange Audit- und Sicherheitsprotokolle in D1 bleiben und wie die Protokollansichten das Archiv in R2 lesen. Gilt für alle Mandanten.',
	'stor.status.title': 'Aktueller Stand',
	'stor.mode': 'Archivmodus',
	'stor.mode.pipeline': 'Pipelines (remote)',
	'stor.mode.scheduled': 'Geplanter Export',
	'stor.mode.localStaging': 'Nur lokales Staging',
	'stor.mode.unconfigured': 'Nicht konfiguriert',
	'stor.engine': 'Verwendete Engine',
	'stor.engine.current': 'current (öffnet Datendateien im Worker)',
	'stor.engine.r2_sql': 'r2_sql (R2 SQL)',
	'stor.engine.source': 'Herkunft der Einstellung',
	'stor.source.kv': 'In dieser Konsole gesetzt',
	'stor.source.env': 'Umgebungsvariable des Deployments',
	'stor.source.default': 'Authrim-Standard',
	'stor.token': 'R2-SQL-Lesetoken',
	'stor.token.bound': 'Bereitgestellt',
	'stor.token.missing': 'Nicht bereitgestellt',
	'stor.manifests': 'Daten-Manifeste / Schwelle zum Zusammenführen',
	'stor.manifests.last': 'Letztes Zusammenführen der Manifeste',
	'stor.manifests.never': 'Noch nie',
	'stor.manifests.due':
		'Es gibt mehr Daten-Manifeste als die Schwelle. Der nächste Wartungslauf führt sie zusammen.',
	'stor.warn.tokenMissing':
		'r2_sql ist gewählt, aber dieses Deployment hat kein R2-SQL-Lesetoken; jedes Lesen von Protokollen schlägt fehl. Stellen Sie das Token bereit (setup update) oder wechseln Sie zurück zu current.',
	'stor.warn.tokenMissingPick':
		'Wählen Sie r2_sql nicht, solange das Token fehlt: Jedes Lesen von Protokollen würde fehlschlagen.',
	'stor.warn.notHonoured':
		'Das Archiv ist nicht im Pipelines-Modus; gelesen wird daher immer mit current (r2_sql gilt nur im Pipelines-Modus).',
	'stor.loadFailed':
		'Der Archivstatus konnte nicht geladen werden. Die Einstellungen unten lassen sich trotzdem ändern.',
	'set.k.log-storage.archive_query_engine': 'Abfrage-Engine des Archivs',
	'set.k.log-storage.archive_query_engine.desc':
		'Wie die Protokollansichten das Archiv in R2 lesen. current öffnet die Datendateien im Worker. r2_sql fragt stattdessen R2 SQL ab und liest immer den neuesten Stand (eine Liste ist letztlich konsistent). Gilt nur im Pipelines-Modus und braucht das R2-SQL-Lesetoken im Deployment.',
	'set.k.log-storage.archive_query_engine.current': 'current',
	'set.k.log-storage.archive_query_engine.r2_sql': 'r2_sql',
	'set.k.log-storage.d1_retention_days': 'Tage in D1',
	'set.k.log-storage.d1_retention_days.desc':
		'Ältere Audit- und Sicherheitsprotokolle wandern von D1 nach R2. 0 behält alle Zeilen in D1.',
	'set.k.log-storage.archive_read_concurrency': 'Paralleles Lesen des Archivs',
	'set.k.log-storage.archive_read_concurrency.desc':
		'Wie viele Datendateien des Archivs in R2 die Protokollansichten gleichzeitig lesen. Höher antwortet schneller; 1 liest nacheinander.'
};

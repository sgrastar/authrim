import type { jaStorageTopology } from './ja';

/** Platform → Infrastructure → Storage topology. Spread into `../en.ts`. */
export const enStorageTopology: Record<keyof typeof jaStorageTopology, string> = {
	'stor.page.desc': 'Where the platform keeps its data. For now, the log archive only.',
	'stor.logArchive.title': 'Log archive',
	'stor.logArchive.desc':
		'How long audit and security log rows stay in D1, and how the admin log screens read the archive in R2. Applies to every tenant.',
	'stor.status.title': 'Current state',
	'stor.mode': 'Archive mode',
	'stor.mode.pipeline': 'Pipelines (remote)',
	'stor.mode.scheduled': 'Scheduled export',
	'stor.mode.localStaging': 'Local staging only',
	'stor.mode.unconfigured': 'Not configured',
	'stor.engine': 'Engine in use',
	'stor.engine.current': 'current (opens data files in the Worker)',
	'stor.engine.r2_sql': 'r2_sql (R2 SQL)',
	'stor.engine.source': 'Where the setting comes from',
	'stor.source.kv': 'Set in this console',
	'stor.source.env': 'Deployment environment variable',
	'stor.source.default': 'Authrim default',
	'stor.token': 'R2 SQL read token',
	'stor.token.bound': 'Deployed',
	'stor.token.missing': 'Not deployed',
	'stor.manifests': 'Data manifests / rewrite threshold',
	'stor.manifests.last': 'Last manifest rewrite',
	'stor.manifests.never': 'Never',
	'stor.manifests.due':
		'There are more data manifests than the threshold. The next maintenance run folds them.',
	'stor.warn.tokenMissing':
		'r2_sql is selected, but this deployment has no R2 SQL read token, so every log read fails. Deploy the token (setup update) or switch back to current.',
	'stor.warn.tokenMissingPick':
		'Do not select r2_sql while the token is not deployed: every log read would fail.',
	'stor.warn.notHonoured':
		'The archive is not in Pipelines mode, so reads use current whatever is set here (r2_sql only applies in Pipelines mode).',
	'stor.loadFailed': 'Could not load the archive state. You can still change the settings below.',
	'set.k.log-storage.archive_query_engine': 'Archive query engine',
	'set.k.log-storage.archive_query_engine.desc':
		'How the admin log screens read the archive in R2. current opens the data files in the Worker. r2_sql asks R2 SQL instead and always reads the latest data (a listing is eventually consistent). It only applies in Pipelines mode and needs the R2 SQL read token on the deployment.',
	'set.k.log-storage.archive_query_engine.current': 'current',
	'set.k.log-storage.archive_query_engine.r2_sql': 'r2_sql',
	'set.k.log-storage.d1_retention_days': 'Days in D1',
	'set.k.log-storage.d1_retention_days.desc':
		'Audit and security log rows older than this move from D1 to R2. 0 keeps every row in D1.',
	'set.k.log-storage.archive_read_concurrency': 'Archive read concurrency',
	'set.k.log-storage.archive_read_concurrency.desc':
		'How many data files of the archive in R2 the admin log screens read at the same time. Higher answers faster; 1 reads one at a time.'
};

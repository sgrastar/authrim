import type { jaPlatformScale } from './ja';

export const enPlatformScale: Record<keyof typeof jaPlatformScale, string> = {
	'psc.readOnly': 'This page is read only: you do not have permission to change these settings.',
	'psc.loading': 'Loading',
	'psc.loadFailed': 'Could not load this',
	'psc.retry': 'Try again',
	'psc.current': 'Current shard count',
	'psc.unknown': 'Unknown',
	'psc.source': 'Where it comes from',
	'psc.source.kv': 'Set here (console or API)',
	'psc.source.env': 'Environment variable',
	'psc.source.default': 'Default',
	'psc.field': 'Shard count for {name}',
	'psc.save': 'Save',
	'psc.save.title': 'Change the shard count for {name} to {count}?',
	'psc.reset': 'Delete the saved setting',
	'psc.reset.title': 'Delete the revocation shard setting?',
	'psc.reset.body':
		'This deletes the saved setting, including the record of earlier generations, and returns to the environment variable or else the default. Revocation checks may fail for tokens issued with a non-default shard count until they expire.',
	'psc.code.title': 'Authorization codes',
	'psc.code.about': 'Only the same number as the refresh token sharding can be saved.',
	'psc.code.confirm':
		'The change applies within about 10 seconds. Codes issued during that time, and, when you lower the number, codes held in the removed shards, may fail to be exchanged.',
	'psc.session.title': 'Sessions',
	'psc.session.about':
		'The current server does not use this number to place sessions; the region shard settings decide where they go.',
	'psc.session.confirm':
		'The value is saved, but the current server does not use it to place sessions, so neither existing nor new sessions move.',
	'psc.challenge.title': 'Challenges',
	'psc.challenge.about': 'Where the short-lived data of sign-ins and consent in progress is kept.',
	'psc.challenge.confirm':
		'The change applies within about 10 seconds. The shard is worked out from the current count, so sign-ins and consent already in progress may not be found and have to be started again.',
	'psc.revocation.title': 'Token revocation',
	'psc.revocation.about':
		'Revocation of new access tokens is placed by the region shard settings; this number is for token IDs in the earlier format.',
	'psc.revocation.confirm':
		'A new generation is created. Earlier generations are recorded and tokens already issued are still checked against theirs (only a limited number of generations is kept).',
	'psc.toast.saved': 'Saved the shard count for {name}',
	'psc.toast.reset': 'Deleted the saved setting. It can take about 10 seconds to show',
	'psc.err.forbidden': 'You are not allowed to do this',
	'psc.err.paused': 'Changes are paused while the environment is updated. Try again shortly',
	'psc.err.mustMatch': 'Use the same number as the refresh token sharding ({count})',
	'psc.err.generic': 'The change could not be made',
	'psc.generation': 'Generation',
	'psc.region.title': 'Region shards (this tenant, read only)',
	'psc.region.total': 'Total shards',
	'psc.region.previous': 'Earlier generations kept',
	'psc.region.updated': 'Updated',
	'psc.region.updatedBy': 'Updated by',
	'psc.region.errors': 'The configuration has errors',
	'psc.region.warnings': 'Configuration warnings',
	'psc.region.col.region': 'Region',
	'psc.region.col.range': 'Shard numbers',
	'psc.region.col.shards': 'Shards',
	'psc.region.col.share': 'Share',
	'psc.refresh.title': 'Refresh tokens (this tenant, read only)',
	'psc.refresh.previous': 'Earlier generation {generation}',
	'psc.refresh.shards': '{count} shards',
	'psc.refresh.stats': 'Tokens per generation',
	'psc.refresh.statsFailed': 'Could not load the token counts',
	'psc.refresh.empty': 'No tokens were found to count',
	'psc.refresh.note':
		'Counts come from the tenant’s main database and may not include every refresh token.',
	'psc.refresh.col.total': 'Total',
	'psc.refresh.col.active': 'Active',
	'psc.refresh.col.revoked': 'Revoked',
	'psc.refresh.col.expired': 'Expired'
};

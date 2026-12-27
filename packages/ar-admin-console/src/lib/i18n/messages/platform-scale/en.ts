import type { jaPlatformScale } from './ja';

export const enPlatformScale: Record<keyof typeof jaPlatformScale, string> = {
	'psc.readOnly': 'This page is read only: you do not have permission to change these settings.',
	'psc.loading': 'Loading',
	'psc.loadFailed': 'Could not load this',
	'psc.retry': 'Try again',
	'psc.current': 'Current shard count',
	'psc.unknown': 'Unknown',
	'psc.source.kv': 'Set here (console or API)',
	'psc.source.env': 'Environment variable',
	'psc.source.default': 'Default',
	'psc.reset': 'Delete the saved setting',
	'psc.reset.title': 'Delete the revocation shard setting?',
	'psc.reset.body':
		'This deletes the saved setting, including the record of earlier generations, and returns to the environment variable or else the default. Revocation checks may fail for tokens issued with a non-default shard count until they expire.',
	'psc.code.title': 'Authorization codes',
	'psc.code.about': 'Always the same number as for refresh tokens.',
	'psc.code.confirm':
		'The change applies within about 10 seconds. Codes issued during that time, and, when you lower the number, codes held in the removed shards, may fail to be exchanged.',
	'psc.session.title': 'Sessions',
	'psc.session.about':
		'The current server does not use this number to place sessions; the region shard settings decide where they go.',
	'psc.challenge.title': 'Challenges',
	'psc.challenge.about': 'Where the short-lived data of sign-ins and consent in progress is kept.',
	'psc.challenge.confirm':
		'The change applies within about 10 seconds. The shard is worked out from the current count, so sign-ins and consent already in progress may not be found and have to be started again.',
	'psc.revocation.title': 'Token revocation',
	'psc.revocation.about':
		'Revocation of new access tokens is placed by the region shard settings; this number is for token IDs in the earlier format.',
	'psc.revocation.confirm':
		'A new generation is created. Earlier generations are recorded and tokens already issued are still checked against theirs (only a limited number of generations is kept).',
	'psc.toast.saved': 'Saved the scale settings',
	'psc.toast.reset': 'Deleted the saved setting. It can take about 10 seconds to show',
	'psc.err.forbidden': 'You are not allowed to do this',
	'psc.err.paused': 'Changes are paused while the environment is updated. Try again shortly',
	'psc.err.mustMatch':
		'The refresh token shard count has not taken effect yet (now {count}). Wait about 10 seconds, then save again.',
	'psc.err.generic': 'The change could not be made',
	'psc.generation': 'Generation',
	'psc.region.title': 'Region distribution (this tenant)',
	'psc.region.total': 'Total shards',
	'psc.region.previous': 'Earlier generations kept',
	'psc.region.updated': 'Updated',
	'psc.region.updatedBy': 'Updated by',
	'psc.region.errors': 'The configuration has errors',
	'psc.region.warnings': 'Configuration warnings',
	'psc.refresh.title': 'Refresh tokens (this tenant)',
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
	'psc.refresh.col.expired': 'Expired',
	'psc.summary.title': 'Current scale',
	'psc.logins': 'Estimated sign-ins',
	'psc.logins.value': 'About {count} per second',
	'psc.scale.title': 'System scale',
	'psc.scale.info':
		'Set the shard count for the highest load you expect. Too few can cause errors at busy times; too many can slow responses. The estimate comes from load tests (December 2025).',
	'psc.scale.field': 'Shard count',
	'psc.scale.step': 'Changes in steps of {count}, the number of selected regions.',
	'psc.uneven':
		'Some saved shard counts differ from the system scale. Saving sets all of them to {count}.',
	'psc.uneven.align': 'Align the shard counts',
	'psc.individual.title': 'Individual values',
	'psc.confirm.title': 'Change the scale settings?',
	'psc.confirm.effects': 'What this affects',
	'psc.confirm.scope':
		'The refresh token and region settings apply to this tenant only; the other shard counts apply to every tenant.',
	'psc.change': '{from} → {to}',
	'psc.stopped.title': 'Could not save “{step}”',
	'psc.stopped.body':
		'The items before it are saved. Saving again, or “Align the shard counts”, saves only what is left.',
	'psc.toast.nothing': 'These shares do not change any region’s shard count',
	'psc.region.info':
		'Where sessions, tokens and similar data are kept. Match the shares to where your users are. Moving one adjusts the others.',
	'psc.region.share': 'Share for {region}',
	'psc.region.unused': 'None',
	'psc.region.blocked.placement': 'Data cannot be placed here directly',
	'psc.region.blocked.residency': 'Not allowed by the data residency setting',
	'psc.region.without':
		'These regions would get no shard: {regions}. Raise their share or the shard count.',
	'psc.region.confirm':
		'A new generation is created. Existing data keeps its place until it expires.',
	'psc.refresh.about': 'Always the same number as for authorization codes.',
	'psc.refresh.confirm':
		'A new refresh token generation is created. Up to five earlier generations are kept.',
	'psc.map.label': 'World map of the regions. Data is kept in: {regions}',
	'psc.map.places': 'Data locations. {places}',
	'psc.map.chosen': 'Chosen region',
	'psc.map.place': 'Data location',
	'psc.region.name.apac': 'Asia Pacific',
	'psc.region.name.enam': 'Eastern North America',
	'psc.region.name.wnam': 'Western North America',
	'psc.region.name.weur': 'Western Europe',
	'psc.region.name.eeur': 'Eastern Europe',
	'psc.region.name.oc': 'Oceania',
	'psc.region.name.afr': 'Africa',
	'psc.region.name.me': 'Middle East'
};

import type { jaEmailSettings } from './ja';

export const enEmailSettings: Record<keyof typeof jaEmailSettings, string> = {
	'es.configured': 'Set up',
	'es.source.kv': 'Uses saved settings',
	'es.source.env': 'Uses environment variables',
	'es.source.default': 'Uses default values',
	'es.from': 'From: {address}',
	'es.from.none': 'No sender address set',
	'es.providerSettings': '{name} settings',
	'es.deliveries': 'Delivery log',
	'es.failed': 'The email settings could not be loaded',
	'es.capabilityOff':
		'The platform has turned off email provider settings for tenants, so they cannot be changed here.',
	'es.pluginsFailed':
		'The plugin list could not be loaded, so providers that cannot be used are not shown.',
	'es.order.title': 'Sending order',
	'es.order.info': 'Mail is sent with the first provider; if that fails, the next one is used.',
	'es.order.none': 'No provider can be used yet',
	'es.order.noneBody':
		'Turn on an email provider and fill in its required settings on its plugin page.',
	'es.order.empty': 'No provider is chosen. Mail may not be sent until you add one and save.',
	'es.unused.title': 'Not in use',
	'es.unavailable.title': 'Cannot be used yet',
	'es.reason.off': 'Turned off',
	'es.reason.missing': 'Settings missing',
	'es.reason.other': 'Not available now',
	'es.missing': 'Missing: {fields}',
	'es.up': 'Move {name} up',
	'es.down': 'Move {name} down',
	'es.remove': 'Stop using {name}',
	'es.add': 'Add',
	'es.add.named': 'Add {name}',
	'es.moved': '{name} moved to position {position}',
	'es.added': '{name} added at position {position}',
	'es.removed': '{name} removed from the order',
	'es.toast.saved': 'Email settings saved',
	'es.error.capabilityOff':
		'Not saved: the platform has turned off email provider settings for tenants.',
	'es.error.forbidden': 'Not saved: you are not allowed to change these settings.',
	'es.error.invalidProvider':
		'Not saved: a chosen provider can no longer be used. Reload the page.',
	'es.error.generic':
		'The save could not be confirmed. Reload the page to check the current settings.'
};

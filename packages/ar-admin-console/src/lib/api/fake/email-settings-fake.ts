/**
 * In-memory email settings of a tenant for Storybook and tests. Follows the Admin API: only
 * providers that can be chosen are listed, the chosen ones first, and an order naming another
 * one is refused (400 `invalid_provider`).
 */
import { ApiError } from '../api-error';
import type { EmailProvider, EmailSettings, EmailSettingsClient } from '../email-settings';
import type { PluginSummary } from '../plugins';

export interface FakeEmailSettingsOptions {
	providers?: EmailProvider[];
	order?: string[];
	plugins?: PluginSummary[];
	delay?: number;
	/** Fail a call: a status, or the platform's capability switch. */
	failOn?: Partial<Record<keyof EmailSettingsClient, 403 | 500 | 'capability_disabled'>>;
	/** Told what a save sent. */
	onsave?: (order: string[]) => void;
}

export const sampleEmailProviders = (): EmailProvider[] => [
	{
		id: 'notifier-resend',
		name: 'Resend Email',
		description: 'Send transactional email with Resend',
		configSource: 'kv',
		defaultFrom: 'no-reply@example.com'
	},
	{
		id: 'notifier-cloudflare',
		name: 'Cloudflare Email',
		description: 'Send email with Cloudflare Email Service',
		configSource: 'env',
		defaultFrom: 'auth@example.com'
	}
];

const plugin = (id: string, name: string, changes: Partial<PluginSummary> = {}): PluginSummary => ({
	id,
	name,
	description: '',
	version: '1.0.0',
	kind: 'builtin',
	thirdParty: false,
	capabilities: ['notifier.email'],
	stability: 'stable',
	enabled: true,
	configured: true,
	missing: [],
	provisioning: null,
	executionAllowed: null,
	health: null,
	...changes
});

export const sampleEmailPlugins = (): PluginSummary[] => [
	plugin('notifier-resend', 'Resend Email'),
	plugin('notifier-cloudflare', 'Cloudflare Email'),
	plugin('notifier-acme', 'Acme Mail', {
		kind: 'external',
		thirdParty: true,
		configured: false,
		missing: ['apiKey', 'defaultFrom']
	}),
	plugin('notifier-legacy', 'Legacy Relay', {
		kind: 'external',
		thirdParty: true,
		enabled: false
	})
];

export function createFakeEmailSettings(
	options: FakeEmailSettingsOptions = {}
): EmailSettingsClient {
	const providers = options.providers ?? sampleEmailProviders();
	let order = [...(options.order ?? providers.slice(0, 1).map((p) => p.id))];

	async function call(name: keyof EmailSettingsClient) {
		if (options.delay) await new Promise((done) => setTimeout(done, options.delay));
		const failure = options.failOn?.[name];
		if (failure === 'capability_disabled')
			throw new ApiError(403, 'capability_disabled', 'capability disabled');
		if (failure) throw new ApiError(failure, 'error', `failed with ${failure}`);
	}

	const read = (): EmailSettings => {
		const rank = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length);
		return {
			order: order.filter((id) => providers.some((p) => p.id === id)),
			providers: [...providers].sort((a, b) => rank(a.id) - rank(b.id))
		};
	};

	return {
		async get() {
			await call('get');
			return read();
		},
		async plugins() {
			await call('plugins');
			return options.plugins ?? sampleEmailPlugins();
		},
		async save(next) {
			await call('save');
			if (next.some((id) => !providers.some((p) => p.id === id)))
				throw new ApiError(400, 'invalid_provider', 'Unavailable email provider');
			options.onsave?.([...next]);
			order = [...next];
			return read();
		}
	};
}

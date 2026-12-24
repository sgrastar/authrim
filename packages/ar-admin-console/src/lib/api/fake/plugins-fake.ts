/**
 * In-memory plugins of a tenant for Storybook and tests. Follows what the Admin API does: an
 * unknown plugin is 404, one missing required settings cannot be turned on (400), a bot protection
 * provider in use cannot be turned off (409), an external plugin with storage is prepared first,
 * and its credentials are replaced all together. A secret is only ever "set" here too: the value
 * that was sent is not kept.
 */
import { ApiError, ConflictError } from '../api-error';
import { isSecretName, type PluginDetail, type PluginsClient } from '../plugins';

export interface FakePluginsOptions {
	plugins?: PluginDetail[];
	delay?: number;
	/** Fail a call with a status. */
	failOn?: Partial<Record<keyof PluginsClient, 400 | 403 | 404 | 500 | 503>>;
	/** Someone else saves the configuration after the page's first read of a plugin. */
	changedMeanwhile?: boolean;
	/** The operator approves a new version with more storage after the first read of a plugin. */
	approvalChangedMeanwhile?: boolean;
	/** Sign-in uses the bot protection provider: it cannot be turned off. */
	inUse?: boolean;
	/** Told what a save sent. */
	onsave?: (id: string, changes: Record<string, unknown>) => void;
}

const base: Omit<PluginDetail, 'id' | 'name' | 'capabilities'> = {
	description: '',
	version: '1.0.0',
	kind: 'builtin',
	thirdParty: false,
	stability: 'stable',
	enabled: false,
	configured: true,
	missing: [],
	provisioning: null,
	executionAllowed: null,
	health: null,
	documentationUrl: '',
	author: 'Authrim',
	resources: [],
	credentials: [],
	schema: null,
	config: {},
	secretsSet: [],
	hasTenantConfig: false,
	revision: '1'
};

export const samplePlugins = (): PluginDetail[] => [
	{
		...base,
		id: 'notifier-resend',
		name: 'Resend Email',
		capabilities: ['notifier.email'],
		documentationUrl: 'https://resend.com/docs',
		enabled: true,
		config: { defaultFrom: 'no-reply@example.com', timeoutMs: 10000 },
		secretsSet: ['apiKey'],
		hasTenantConfig: true,
		schema: {
			properties: {
				apiKey: { type: 'string', minLength: 1, description: 'Resend API key' },
				defaultFrom: { type: 'string', format: 'email', description: 'Default from address' },
				fromName: { type: 'string', maxLength: 100, description: 'Sender name' },
				replyTo: { type: 'string', format: 'email', description: 'Reply-to address' },
				timeoutMs: { type: 'integer', minimum: 1000, maximum: 30000, default: 10000 },
				sandboxMode: { type: 'boolean', default: false, description: 'Sandbox mode' }
			},
			required: ['apiKey', 'defaultFrom']
		}
	},
	{
		...base,
		id: 'human-verification-google-recaptcha',
		name: 'Google reCAPTCHA',
		capabilities: ['human_verification.recaptcha'],
		configured: false,
		missing: ['siteKey', 'secretKey'],
		schema: {
			properties: {
				siteKey: { type: 'string', minLength: 1 },
				secretKey: { type: 'string', minLength: 1 },
				widgetMode: {
					type: 'string',
					enum: ['checkbox', 'invisible', 'score'],
					default: 'checkbox'
				},
				scoreThreshold: { type: 'number', minimum: 0, maximum: 1, default: 0.5 },
				failurePolicy: { type: 'string', const: 'fail_closed' }
			},
			required: ['siteKey', 'secretKey']
		}
	},
	{
		...base,
		id: 'human-verification-hcaptcha',
		name: 'hCaptcha',
		capabilities: ['human_verification.hcaptcha'],
		enabled: true,
		config: { siteKey: 'example-site-key' },
		secretsSet: ['secretKey'],
		schema: {
			properties: {
				siteKey: { type: 'string', minLength: 1 },
				secretKey: { type: 'string', minLength: 1 }
			},
			required: ['siteKey', 'secretKey']
		}
	},
	{
		...base,
		id: 'visitor-badges',
		name: 'Visitor badges',
		description: 'Prints badges for visitors.',
		version: '0.4.2',
		kind: 'external',
		thirdParty: true,
		stability: 'beta',
		author: 'Example Labs',
		capabilities: ['notifier.push'],
		executionAllowed: true,
		resources: [
			{ id: 'badges', binding: 'BADGES_DB', kind: 'd1', access: 'read_write' },
			{ id: 'templates', binding: 'TEMPLATES', kind: 'r2_bucket', access: 'read_only' }
		],
		credentials: [
			{ key: 'printerKey', required: true },
			{ key: 'webhookKey', required: false }
		],
		secretsSet: ['printerKey', 'webhookKey'],
		schema: {
			properties: { printerKey: { type: 'string' }, webhookKey: { type: 'string' } },
			required: ['printerKey']
		}
	}
];

export function fakePlugins(options: FakePluginsOptions = {}): PluginsClient {
	const plugins = structuredClone(options.plugins ?? samplePlugins());
	let reads = 0;

	async function answer(call: keyof PluginsClient): Promise<void> {
		if (options.delay) await new Promise((resolve) => setTimeout(resolve, options.delay));
		const status = options.failOn?.[call];
		if (status) throw new ApiError(status, 'failed', 'The fake was told to fail');
	}
	function find(id: string): PluginDetail {
		const plugin = plugins.find((candidate) => candidate.id === id);
		if (!plugin) throw new ApiError(404, 'not_found', 'Plugin not found');
		return plugin;
	}
	function settle(plugin: PluginDetail): void {
		plugin.missing = (plugin.schema?.required ?? []).filter(
			(key) => !plugin.secretsSet.includes(key) && !plugin.config[key]
		);
		plugin.configured = plugin.missing.length === 0;
		plugin.revision = `${Number(plugin.revision) + 1}`;
	}

	return {
		async list() {
			await answer('list');
			return structuredClone(plugins);
		},
		async get(id) {
			await answer('get');
			const plugin = find(id);
			reads += 1;
			if (options.changedMeanwhile && reads === 2) settle(plugin);
			if (options.approvalChangedMeanwhile && reads === 2) {
				plugin.version = '0.5.0';
				plugin.resources.push({
					id: 'visits',
					binding: 'VISITS_KV',
					kind: 'kv_namespace',
					access: 'read_write'
				});
			}
			return structuredClone(plugin);
		},
		async saveConfig(id, changes, lastCheck) {
			await lastCheck?.();
			await answer('saveConfig');
			const plugin = find(id);
			options.onsave?.(id, changes);
			if (plugin.kind === 'external') plugin.secretsSet = Object.keys(changes);
			else {
				for (const [key, value] of Object.entries(changes)) {
					if (!isSecretName(key)) plugin.config[key] = value;
					else if (!plugin.secretsSet.includes(key)) plugin.secretsSet.push(key);
				}
				plugin.hasTenantConfig = true;
			}
			settle(plugin);
		},
		async resetConfig(id) {
			await answer('resetConfig');
			const plugin = find(id);
			plugin.config = {};
			plugin.secretsSet = [];
			plugin.hasTenantConfig = false;
			settle(plugin);
		},
		async setEnabled(id, enabled, lastCheck) {
			await lastCheck?.();
			await answer('setEnabled');
			const plugin = find(id);
			if (enabled && !plugin.configured)
				throw new ApiError(400, 'invalid_request', 'Plugin is not configured');
			if (!enabled && options.inUse)
				throw new ConflictError('In use', {
					error: 'human_verification_provider_in_use',
					settings: ['authentication-methods.human_verification.login_enabled']
				});
			const prepare = enabled && plugin.resources.length > 0;
			plugin.enabled = enabled && !prepare;
			plugin.provisioning = prepare ? { kind: 'provisioning', state: 'pending' } : null;
			return { enabled: plugin.enabled, provisioning: plugin.provisioning };
		}
	};
}

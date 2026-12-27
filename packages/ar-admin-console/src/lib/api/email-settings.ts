/**
 * Which email providers a tenant sends with, and in which order
 * (`/api/admin/tenants/:tenantId/email-settings`). The API lists only the providers that are
 * turned on and have their required settings; the others are found in the plugin list, so the
 * page can say why they cannot be chosen.
 *
 * Reading takes `admin:settings:read`; saving takes `admin:settings:write` and the tenant
 * capability `email_provider_config`. The API keeps no version of the order.
 */
import { API_BASE_URL, adminFetch } from './admin-request';
import { errorFromResponse } from './api-error';
import { MalformedResponseError } from './end-user-groups';
import { httpPlugins, type PluginSummary } from './plugins';

export interface EmailProvider {
	id: string;
	name: string;
	description: string;
	/** Where its settings come from: saved (`kv`), environment (`env`) or built-in (`default`). */
	configSource: 'kv' | 'env' | 'default';
	/** The address mail is sent from unless a message says otherwise; '' when none is set. */
	defaultFrom: string;
}

export interface EmailSettings {
	/** The chosen providers: the first is tried first, the next when it fails. */
	order: string[];
	/** The providers that can be chosen. */
	providers: EmailProvider[];
}

export interface EmailSettingsClient {
	get(signal?: AbortSignal): Promise<EmailSettings>;
	/** Every plugin of the tenant, to show the email providers that cannot be chosen. */
	plugins(signal?: AbortSignal): Promise<PluginSummary[]>;
	/** Replaces the order. An id that cannot be chosen is refused (400 `invalid_provider`). */
	save(order: string[]): Promise<EmailSettings>;
}

type Row = Record<string, unknown>;
const isRow = (value: unknown): value is Row =>
	value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

function providerFromRow(value: unknown): EmailProvider {
	const row = isRow(value) ? value : {};
	const id = text(row.id);
	if (!id) throw new MalformedResponseError('provider id is missing');
	const source = (['kv', 'env'] as const).find((s) => s === row.configSource);
	return {
		id,
		name: text(row.name) || id,
		description: text(row.description),
		configSource: source ?? 'default',
		defaultFrom: text(row.defaultFrom)
	};
}

export function emailSettingsFromBody(value: unknown): EmailSettings {
	const body = isRow(value) ? value : {};
	const settings = isRow(body.settings) ? body.settings : {};
	if (!Array.isArray(body.providers) || !Array.isArray(settings.providerOrder))
		throw new MalformedResponseError('email settings are missing');
	return {
		order: settings.providerOrder.filter((id): id is string => typeof id === 'string'),
		providers: body.providers.map(providerFromRow)
	};
}

async function readSettings(response: Response): Promise<EmailSettings> {
	if (!response.ok) throw await errorFromResponse(response);
	let body: unknown;
	try {
		body = await response.json();
	} catch {
		throw new MalformedResponseError('not JSON');
	}
	return emailSettingsFromBody(body);
}

export function httpEmailSettings(tenantId: string): EmailSettingsClient {
	const url = `${API_BASE_URL}/api/admin/tenants/${encodeURIComponent(tenantId)}/email-settings`;
	return {
		async get(signal) {
			return readSettings(await adminFetch(url, { signal, tenantId }));
		},
		plugins(signal) {
			return httpPlugins(tenantId).list(signal);
		},
		async save(order) {
			return readSettings(
				await adminFetch(url, {
					method: 'PATCH',
					tenantId,
					includeJsonContentType: true,
					body: JSON.stringify({ strategy: 'priority_failover', providerOrder: order })
				})
			);
		}
	};
}

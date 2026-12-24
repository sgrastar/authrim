/**
 * The platform's runtime profiles (`/api/admin/runtime-profiles`): where audit logs go and how
 * long they are kept, where data is kept, and which profile of each kind tenants without their
 * own use. System administrators only; no tenant is named. Only what the console shows is read
 * from a profile: targets' addresses, headers and metadata stay out.
 */
import { API_BASE_URL, adminFetch } from './admin-request';
import { stepUpHeaders, withStepUp } from './admin-step-up';
import { errorFromResponse } from './api-error';

export type ProfileKind = 'audit' | 'residency';

interface ProfileSummary {
	id: string;
	label: string;
	builtin: boolean;
}

export interface AuditProfileSummary extends ProfileSummary {
	/** The searchable store's type (`d1`…); null when the profile has none. */
	store: string | null;
	archive: string | null;
	sinks: string[];
	/** Days kept; null when the profile does not say. */
	eventDays: number | null;
	piiDays: number | null;
	/** Why it cannot be made the default, in the API's words; empty when it can. */
	blocked: string[];
}

export type Jurisdiction = 'none' | 'eu' | 'jp' | 'us';
export type LocationHint = 'auto' | 'wnam' | 'enam' | 'weur' | 'eeur' | 'apac' | 'oc';

export interface ResidencyProfileSummary extends ProfileSummary {
	jurisdiction: string;
	locationHint: string;
	allowedRegions: string[];
}

export interface RuntimeProfilesState {
	audit: AuditProfileSummary[];
	residency: ResidencyProfileSummary[];
	defaults: Record<ProfileKind, string>;
}

export interface RuntimeProfilesClient {
	get(signal?: AbortSignal): Promise<RuntimeProfilesState>;
	/** Make a profile the default of its kind; may ask the admin to confirm it is them. */
	setDefault(kind: ProfileKind, id: string): Promise<void>;
}

type Row = Record<string, unknown>;

const record = (value: unknown): Row =>
	value !== null && typeof value === 'object' ? (value as Row) : {};
const rows = (value: unknown): Row[] => (Array.isArray(value) ? value.map(record) : []);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const strings = (value: unknown): string[] =>
	Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
const days = (value: unknown): number | null => (typeof value === 'number' ? value : null);
const typeOf = (target: unknown): string | null => text(record(target).type) || null;

function base(row: Row): ProfileSummary {
	const id = text(row.id);
	return { id, label: text(row.label) || id, builtin: row.builtin === true };
}

export function runtimeProfilesFrom(list: unknown, defaults: unknown): RuntimeProfilesState {
	const profiles = record(record(list).profiles);
	const activation = record(record(record(list).activation_status).audit);
	const chosen = record(record(defaults).defaults);
	return {
		audit: rows(profiles.audit).map((row) => {
			const retention = record(row.retention);
			const status = record(activation[text(row.id)]);
			return {
				...base(row),
				store: typeOf(row.primary),
				archive: typeOf(row.archive),
				sinks: rows(row.sinks).flatMap((sink) => typeOf(sink) ?? []),
				eventDays: days(retention.eventLogRetentionDays),
				piiDays: days(retention.piiLogRetentionDays),
				blocked: status.activatable === false ? strings(status.blockingReasons) : []
			};
		}),
		residency: rows(profiles.residency).map((row) => ({
			...base(row),
			jurisdiction: text(row.jurisdiction),
			locationHint: text(row.locationHint),
			allowedRegions: strings(row.allowedRegions)
		})),
		defaults: {
			audit: text(chosen.auditProfileId),
			residency: text(chosen.residencyProfileId)
		}
	};
}

export function httpRuntimeProfiles(): RuntimeProfilesClient {
	const url = `${API_BASE_URL}/api/admin/runtime-profiles`;
	const read = async (path: string, signal?: AbortSignal): Promise<unknown> => {
		const response = await adminFetch(path, { signal, skipTenantHeader: true });
		if (!response.ok) throw await errorFromResponse(response);
		return response.json();
	};
	return {
		async get(signal) {
			const [list, defaults] = await Promise.all([
				read(url, signal),
				read(`${url}/defaults`, signal)
			]);
			return runtimeProfilesFrom(list, defaults);
		},
		async setDefault(kind, id) {
			// One kind per request: the API refuses a change that needs two step-ups at once.
			const body = kind === 'audit' ? { auditProfileId: id } : { residencyProfileId: id };
			await withStepUp(async (receipt) => {
				const response = await adminFetch(`${url}/defaults`, {
					method: 'PUT',
					skipTenantHeader: true,
					includeJsonContentType: true,
					headers: stepUpHeaders(receipt),
					body: JSON.stringify(body)
				});
				if (!response.ok) throw await errorFromResponse(response);
			});
		}
	};
}

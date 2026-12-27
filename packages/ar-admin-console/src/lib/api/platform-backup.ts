/**
 * Tenant backups (`/api/admin/tenant-backups`): one tenant's recent exports and restores, one of
 * them in full, and what is safe to do from the console: start an export, stop one, download its
 * file.
 *
 * Every call names the tenant; there is no list across tenants. Restoring (upload, import,
 * administrator mapping, approval, start) and stopping a restore, which can discard the restored
 * tenant, are not here on purpose.
 *
 * The file is encrypted with a key that only the passphrase opens. The browser makes the key,
 * wraps it with the passphrase, and hands the server a copy sealed for this one export: the
 * passphrase itself is never sent, so nobody can recover a file whose passphrase is lost.
 *
 * Writes and the download ask for a recent sign-in (403 `backup_fresh_auth_required`), met by
 * `withStepUp`.
 */
import type { TenantBackupKeyHandoffContext } from '@authrim/ar-lib-core/services/tenant-portability/operation-key-handoff';
import { API_BASE_URL, adminFetch, buildAdminHeaders, createIdempotencyKey } from './admin-request';
import { stepUpHeaders, withStepUp, type StepUpOptions } from './admin-step-up';
import { ApiError, errorFromResponse } from './api-error';

export type BackupLogPeriod = 7 | 30 | 90 | 'all';

export interface BackupSelection {
	settings: boolean;
	users: boolean;
	admin: boolean;
	artifacts: boolean;
	logs: { audit: boolean; other: boolean; sensitive: boolean; period: BackupLogPeriod };
}

export const BACKUP_STATES = [
	'queued',
	'running',
	'waiting',
	'ready',
	'completed',
	'failed',
	'cancelling',
	'cancelled'
] as const;
export type BackupState = (typeof BACKUP_STATES)[number];

export interface BackupOperation {
	id: string;
	/** `import` is a restore. */
	kind: 'export' | 'import';
	state: BackupState;
	phase: string;
	revision: number;
	/** Epoch ms. */
	createdAt: number;
	updatedAt: number;
	lastErrorCode: string | null;
	failureReason?: string | null;
}

export interface BackupOperationDetail extends BackupOperation {
	selection: BackupSelection;
	/** The finished file; null until there is one. */
	publication: { expiresAt: number; downloadAvailable: boolean } | null;
	adminMapping: {
		state: 'open' | 'frozen';
		sourceCount: number;
		mappedCount: number;
		complete: boolean;
	} | null;
	heldRecords: { datasetId: string; reason: string; count: number }[];
	/** What a restore's file holds; always null for an export. */
	progress: { registered: number; nonEmpty: number; bytes: number; rows: number } | null;
	/** Present while a restore waits for approval. */
	preview: {
		datasetCount: number;
		recordCount: number;
		blockers: { code: string; subjectId: string | null }[];
		canApprove: boolean;
	} | null;
	discard: {
		decision: 'none' | 'discard' | null;
		blocker: { kind: string; detail: unknown } | null;
	} | null;
}

export interface PlatformBackupClient {
	/** The newest 50; the API has no more. */
	list(tenantId: string): Promise<BackupOperation[]>;
	get(tenantId: string, operationId: string): Promise<BackupOperationDetail>;
	startExport(tenantId: string, selection: BackupSelection, passphrase: string): Promise<void>;
	/**
	 * Exports only: the operation is read again right before the request, and anything that is
	 * not an export still to be stopped is refused (409) without sending it.
	 */
	stopExport(tenantId: string, operationId: string): Promise<void>;
	/** Saves the file; false when the admin closed the browser's save dialog. */
	download(tenantId: string, operationId: string): Promise<boolean>;
}

/**
 * Whether this is a backup that can be stopped. Never a restore: the API would cancel one in
 * some phases, and that can discard the restored tenant.
 */
export const isStoppableExport = (operation: Pick<BackupOperation, 'kind' | 'state'>): boolean =>
	operation.kind === 'export' &&
	['queued', 'running', 'waiting', 'ready'].includes(operation.state);

/** What the key envelope accepts. */
export const BACKUP_PASSPHRASE_MIN = 16;
export const BACKUP_PASSPHRASE_MAX = 1024;

interface KeyChallenge {
	publicKey: JsonWebKey;
	context: TenantBackupKeyHandoffContext;
}

const BASE = `${API_BASE_URL}/api/admin/tenant-backups`;
const one = (operationId: string) => `${BASE}/${encodeURIComponent(operationId)}`;

const hex = (bytes: Uint8Array): string =>
	Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

async function read<T>(url: string, tenantId: string): Promise<T> {
	const response = await adminFetch(url, { tenantId });
	if (!response.ok) throw await errorFromResponse(response);
	return (await response.json()) as T;
}

async function send<T>(
	url: string,
	tenantId: string,
	headers: Record<string, string>,
	body?: unknown
): Promise<T> {
	const response = await adminFetch(url, {
		method: 'POST',
		tenantId,
		includeJsonContentType: body !== undefined,
		headers,
		body: body === undefined ? undefined : JSON.stringify(body)
	});
	if (!response.ok) throw await errorFromResponse(response);
	return (await response.json()) as T;
}

/** A write; the same request (and idempotency key) is repeated after a step-up. */
function post<T>(
	url: string,
	tenantId: string,
	body?: unknown,
	options?: StepUpOptions
): Promise<T> {
	const idempotencyKey = createIdempotencyKey();
	return withStepUp(
		(receipt) =>
			send<T>(
				url,
				tenantId,
				{ 'Idempotency-Key': idempotencyKey, ...stepUpHeaders(receipt) },
				body
			),
		undefined,
		{ ...options, tenantId }
	);
}

export const stopRefused = (): ApiError =>
	new ApiError(409, 'backup_stop_refused', 'Not a backup that can be stopped');

interface SaveHandle {
	createWritable(): Promise<WritableStream<Uint8Array>>;
}
type SavePicker = (options: { suggestedName: string }) => Promise<SaveHandle>;

/** Streams to a file where the browser can ask for one; otherwise the browser's own download. */
async function save(response: Response, filename: string): Promise<boolean> {
	const picker = (window as Window & { showSaveFilePicker?: SavePicker }).showSaveFilePicker;
	if (picker && response.body) {
		let handle: SaveHandle | null = null;
		try {
			handle = await picker.call(window, { suggestedName: filename });
		} catch (error) {
			if (error instanceof DOMException && error.name === 'AbortError') {
				await response.body.cancel().catch(() => undefined);
				return false;
			}
			// Not allowed to ask (the click is too long ago, after a step-up): download instead.
		}
		if (handle) {
			await response.body.pipeTo(await handle.createWritable());
			return true;
		}
	}
	const url = URL.createObjectURL(await response.blob());
	const link = document.createElement('a');
	link.href = url;
	link.download = filename;
	link.click();
	setTimeout(() => URL.revokeObjectURL(url), 60_000);
	return true;
}

export const httpPlatformBackup: PlatformBackupClient = {
	async list(tenantId) {
		const body = await read<{ operations?: BackupOperation[] }>(`${BASE}/operations`, tenantId);
		return Array.isArray(body.operations) ? body.operations : [];
	},

	get(tenantId, operationId) {
		return read<BackupOperationDetail>(one(operationId), tenantId);
	},

	async startExport(tenantId, selection, passphrase) {
		const operation = await post<{ id: string; revision: number }>(
			`${BASE}/exports`,
			tenantId,
			{ idempotencyKey: createIdempotencyKey(), selection },
			// An approval is bound to this key, which the next start does not have.
			{ resumable: false }
		);
		try {
			const challenge = await post<KeyChallenge>(`${one(operation.id)}/key-challenges`, tenantId);
			const { challengeId } = challenge.context;
			const publicKey = await crypto.subtle.importKey(
				'jwk',
				challenge.publicKey,
				{ name: 'RSA-OAEP', hash: 'SHA-256' },
				false,
				['encrypt']
			);
			// Loaded when needed: only this action uses it.
			const { createTenantBundleKeyEnvelope } =
				await import('@authrim/ar-lib-core/services/tenant-portability/bundle-key-envelope');
			const key = await createTenantBundleKeyEnvelope(passphrase, {
				publicKey,
				context: challenge.context
			});
			if (!key.handoff) throw new Error('The backup key was not sealed');
			await post(
				`${one(operation.id)}/key-challenges/${encodeURIComponent(challengeId)}/accept`,
				tenantId,
				{ envelope: hex(key.envelope), handoff: hex(key.handoff) }
			);
			await post(`${one(operation.id)}/start`, tenantId, {
				revision: operation.revision,
				challengeId
			});
		} catch (error) {
			// It was registered but never started, and cannot be picked up again: the key is gone.
			// The export this call registered, so there is nothing to read again.
			await post(`${one(operation.id)}/cancel`, tenantId).catch(() => undefined);
			throw error;
		}
	},

	async stopExport(tenantId, operationId) {
		const idempotencyKey = createIdempotencyKey();
		await withStepUp(
			async (receipt) => {
				// Read inside each attempt: a step-up can take minutes.
				const current = await read<BackupOperationDetail>(one(operationId), tenantId);
				if (current.id !== operationId || !isStoppableExport(current)) throw stopRefused();
				await send(`${one(operationId)}/cancel`, tenantId, {
					'Idempotency-Key': idempotencyKey,
					...stepUpHeaders(receipt)
				});
			},
			undefined,
			{ tenantId }
		);
	},

	async download(tenantId, operationId) {
		// Not `adminFetch`: it refuses answers over 2 MB, and a backup may be gigabytes.
		const response = await withStepUp(
			async (receipt) => {
				const answer = await fetch(`${one(operationId)}/download`, {
					credentials: 'include',
					headers: buildAdminHeaders(stepUpHeaders(receipt), { tenantId })
				});
				if (!answer.ok) throw await errorFromResponse(answer);
				return answer;
			},
			undefined,
			{ tenantId }
		);
		return save(response, `authrim-${operationId}.authrim`);
	}
};

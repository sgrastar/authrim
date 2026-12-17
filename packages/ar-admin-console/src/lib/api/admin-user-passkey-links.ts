/**
 * A single-use passkey registration link for one end user, which an administrator hands over.
 * `POST /api/admin/users/:id/passkey-enrolment-links` issues it and answers the URL once;
 * `GET …/current` tells where the latest link stands; `DELETE …/current` revokes it.
 *
 * The URL is a secret: it is only returned to the caller of `issue`, never logged and never kept
 * here. Each call asks for a step-up first.
 */
import { API_BASE_URL, adminFetch } from './admin-request';
import { stepUpHeaders, withStepUp } from './admin-step-up';
import { ApiError, errorFromResponse } from './api-error';

export type PasskeyEnrolmentLinkStatus = 'issued' | 'consumed' | 'revoked' | 'expired';

/** Where the latest link of a user stands. Times are epoch milliseconds. */
export interface PasskeyEnrolmentLinkState {
	status: PasskeyEnrolmentLinkStatus;
	issuedAt: number | null;
	expiresAt: number | null;
	issuedBy: string | null;
	/** The link may add a passkey to a user who already has one. */
	allowAdditional: boolean;
}

export interface PasskeyEnrolmentLinkInput {
	/** Needed when the user already has a passkey; then `reason` is required. */
	allowAdditional?: boolean;
	/** 1-500 characters. */
	reason?: string;
}

/** A freshly issued link: the only time its URL is available. */
export interface IssuedPasskeyEnrolmentLink {
	url: string;
	/** Epoch milliseconds. */
	expiresAt: number;
}

export interface PasskeyEnrolmentLinkClient {
	/** Asks for a step-up first (a different one when `allowAdditional` is set). */
	issue(userId: string, input?: PasskeyEnrolmentLinkInput): Promise<IssuedPasskeyEnrolmentLink>;
	/** Null when the user has never had a link. */
	current(userId: string): Promise<PasskeyEnrolmentLinkState | null>;
	/** Asks for a step-up first. */
	revoke(userId: string): Promise<void>;
}

export const PASSKEY_LINK_REASON_MAX = 500;

const STATUSES: readonly string[] = ['issued', 'consumed', 'revoked', 'expired'];
const base = (userId: string) =>
	`${API_BASE_URL}/api/admin/users/${encodeURIComponent(userId)}/passkey-enrolment-links`;

function timeOf(value: unknown): number | null {
	if (typeof value === 'number' && Number.isFinite(value)) return value;
	if (typeof value === 'string') {
		const ms = Date.parse(value);
		return Number.isNaN(ms) ? null : ms;
	}
	return null;
}

function object(value: unknown): Record<string, unknown> {
	return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

export async function issuePasskeyEnrolmentLink(
	userId: string,
	input: PasskeyEnrolmentLinkInput = {}
): Promise<IssuedPasskeyEnrolmentLink> {
	const additional = input.allowAdditional === true;
	const body = additional
		? { allowAdditional: true, reason: input.reason ?? '' }
		: { allowAdditional: false };
	return withStepUp(
		async (receipt) => {
			const response = await adminFetch(base(userId), {
				method: 'POST',
				headers: stepUpHeaders(receipt),
				includeJsonContentType: true,
				body: JSON.stringify(body)
			});
			if (!response.ok) throw await errorFromResponse(response);
			const answer = object(await response.json());
			const expiresAt = timeOf(answer.expiresAt);
			if (typeof answer.url !== 'string' || answer.url === '' || expiresAt === null) {
				throw new ApiError(502, 'invalid_response', 'The link could not be read');
			}
			return { url: answer.url, expiresAt };
		},
		undefined,
		{
			operation: additional
				? 'user.passkey_enrolment.issue_additional'
				: 'user.passkey_enrolment.issue'
		}
	);
}

export async function getPasskeyEnrolmentLink(
	userId: string
): Promise<PasskeyEnrolmentLinkState | null> {
	const response = await adminFetch(`${base(userId)}/current`);
	if (response.status === 404) return null;
	if (!response.ok) throw await errorFromResponse(response);
	const row = object(await response.json());
	if (typeof row.status !== 'string' || !STATUSES.includes(row.status)) {
		throw new ApiError(502, 'invalid_response', 'The link could not be read');
	}
	return {
		status: row.status as PasskeyEnrolmentLinkStatus,
		issuedAt: timeOf(row.issuedAt),
		expiresAt: timeOf(row.expiresAt),
		issuedBy: typeof row.issuedBy === 'string' ? row.issuedBy : null,
		allowAdditional: row.allowAdditional === true
	};
}

export function revokePasskeyEnrolmentLink(userId: string): Promise<void> {
	return withStepUp(
		async (receipt) => {
			const response = await adminFetch(`${base(userId)}/current`, {
				method: 'DELETE',
				headers: stepUpHeaders(receipt)
			});
			if (!response.ok) throw await errorFromResponse(response);
		},
		undefined,
		{ operation: 'user.passkey_enrolment.revoke' }
	);
}

export const httpPasskeyEnrolmentLinks: PasskeyEnrolmentLinkClient = {
	issue: issuePasskeyEnrolmentLink,
	current: getPasskeyEnrolmentLink,
	revoke: revokePasskeyEnrolmentLink
};

import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '#lib/api/api-error.js';
import {
	parseWalletRefusalLog,
	walletRefusalLogExport,
	type WalletRefusalClient,
	type WalletRefusalLog
} from '#lib/api/wallet-refusals.js';
import { WalletRefusalLogState } from './wallet-refusal-log.svelte';

const EMPTY: WalletRefusalLog = { canManage: true, capturing: false, captureUntil: 0, items: [] };
const FAR = Date.UTC(2100, 0, 1);
const ITEM = {
	at: Date.UTC(2026, 11, 15),
	endpoint: 'par',
	reason: 'wallet_not_allowed',
	client_id: 'some-wallet',
	redirect_uri: 'wallet://app/cb',
	user_agent: 'Wallet/1',
	attestation: {
		iss: 'https://provider.example.com',
		sub: 'some-wallet',
		x5c_count: 2,
		certificates: [
			{
				sha256: 'a'.repeat(64),
				certificate: 'BASE64DER',
				subject_common_names: ['Wallet CA'],
				is_ca: true,
				self_issued: true,
				not_after: 1_900_000_000
			},
			{ sha256: 'unreadable' }
		]
	}
};

function setup(overrides: Partial<WalletRefusalClient> = {}) {
	const client: WalletRefusalClient = {
		get: vi.fn(async () => EMPTY),
		startCapture: vi.fn(async () => ({ ...EMPTY, capturing: true, captureUntil: FAR })),
		clear: vi.fn(async () => EMPTY),
		...overrides
	};
	return { client, state: new WalletRefusalLogState({ client }) };
}

describe('parseWalletRefusalLog', () => {
	it('reads the record and leaves out what it cannot read', () => {
		const log = parseWalletRefusalLog({
			can_manage: true,
			capturing: true,
			capture_until: 10,
			items: [ITEM, { at: 'x' }, null]
		});
		expect(log.canManage).toBe(true);
		expect(parseWalletRefusalLog({ items: [] }).canManage).toBe(false);
		expect(log.capturing).toBe(true);
		expect(log.captureUntil).toBe(10);
		expect(log.items).toHaveLength(1);
		expect(log.items[0]).toMatchObject({
			clientId: 'some-wallet',
			redirectUri: 'wallet://app/cb',
			attestation: { iss: 'https://provider.example.com', x5cCount: 2 }
		});
		expect(log.items[0].attestation?.certificates).toEqual([
			{
				sha256: 'a'.repeat(64),
				certificate: 'BASE64DER',
				subjectCommonNames: ['Wallet CA'],
				isCA: true,
				selfIssued: true,
				notAfter: 1_900_000_000
			}
		]);
	});

	it('refuses a body that is not the record', () => {
		for (const body of [null, {}, { items: 'x' }, []]) {
			expect(() => parseWalletRefusalLog(body)).toThrow();
		}
	});

	it('exports the record with the certificates as the allowlist takes them', () => {
		const exported = JSON.parse(
			walletRefusalLogExport(parseWalletRefusalLog({ items: [ITEM] }))
		) as Record<string, unknown>[];
		expect(exported[0]).toMatchObject({
			at: '2026-12-15T00:00:00.000Z',
			clientId: 'some-wallet',
			redirectUri: 'wallet://app/cb',
			attestationIssuer: 'https://provider.example.com',
			certificates: [{ sha256: 'a'.repeat(64), certificate: 'BASE64DER', isCA: true }]
		});
	});
});

describe('WalletRefusalLogState', () => {
	it('is shown once the record could be read, hidden when it could not', async () => {
		const shown = setup();
		expect(shown.state.available).toBeNull();
		await shown.state.load();
		expect(shown.state.available).toBe(true);

		const hidden = setup({ get: vi.fn(async () => Promise.reject(new Error('forbidden'))) });
		await hidden.state.load();
		expect(hidden.state.available).toBe(false);
		// Nothing can be started from a section that is not shown.
		await hidden.state.startCapture();
		expect(hidden.client.startCapture).not.toHaveBeenCalled();
	});

	it('opens a capture window, and clears the record', async () => {
		const { state, client } = setup();
		await state.load();
		const started = state.startCapture();
		expect(state.working).toBe(true);
		await started;
		expect(state.working).toBe(false);
		expect(state.log.capturing).toBe(true);
		await state.clear();
		expect(client.clear).toHaveBeenCalledTimes(1);
		expect(state.log.capturing).toBe(false);
	});

	it('says a failed action and keeps what is on screen; a failed poll says nothing', async () => {
		const { state, client } = setup();
		await state.load();
		await state.startCapture();
		vi.mocked(client.get).mockRejectedValue(new Error('down'));
		await state.poll();
		expect(state.failed).toBe(false);
		expect(state.log.capturing).toBe(true);
		await state.refresh();
		expect(state.failed).toBe(true);
		expect(state.log.capturing).toBe(true);
		expect(state.working).toBe(false);
		vi.mocked(client.get).mockResolvedValue(EMPTY);
		await state.refresh();
		expect(state.failed).toBe(false);
	});

	it('drops the record and hides once the server refuses access, whatever was read before', async () => {
		for (const status of [401, 403]) {
			for (const how of ['poll', 'refresh', 'startCapture', 'clear'] as const) {
				const { state, client } = setup();
				await state.load();
				await state.startCapture();
				const refused = new ApiError(status, 'forbidden', 'forbidden');
				vi.mocked(client.get).mockRejectedValue(refused);
				vi.mocked(client.startCapture).mockRejectedValue(refused);
				vi.mocked(client.clear).mockRejectedValue(refused);
				await state[how]();
				expect(state.available, `${status} ${how}`).toBe(false);
				expect(state.log).toEqual({
					canManage: false,
					capturing: false,
					captureUntil: 0,
					items: []
				});
				expect(state.failed).toBe(false);
				// Hidden: the page reads no more.
				vi.mocked(client.get).mockClear();
				await state.poll();
				expect(client.get).not.toHaveBeenCalled();
			}
		}
	});

	it('polls one read at a time, and never over an action of the admin', async () => {
		let answer: (log: WalletRefusalLog) => void = () => undefined;
		const { state, client } = setup();
		await state.load();
		vi.mocked(client.get).mockImplementation(
			() => new Promise<WalletRefusalLog>((done) => (answer = done))
		);
		const first = state.poll();
		await state.poll();
		expect(client.get).toHaveBeenCalledTimes(2); // the load, and one poll
		// An action started while the poll is under way has the newer answer.
		await state.startCapture();
		answer(EMPTY);
		await first;
		expect(state.log.capturing).toBe(true);
	});

	it('knows by its own clock when the window has ended', async () => {
		let now = 1_000;
		const client: WalletRefusalClient = {
			get: vi.fn(async () => ({ ...EMPTY, capturing: true, captureUntil: 2_000 })),
			startCapture: vi.fn(),
			clear: vi.fn()
		};
		const state = new WalletRefusalLogState({ client, now: () => now });
		await state.load();
		expect(state.capturing).toBe(true);
		now = 2_000;
		expect(state.capturing).toBe(false);
	});

	it('drops an answer that arrives after the page was left', async () => {
		let resolve: (log: WalletRefusalLog) => void = () => undefined;
		const { state } = setup({
			get: vi.fn(() => new Promise<WalletRefusalLog>((done) => (resolve = done)))
		});
		const loading = state.load();
		state.destroy();
		resolve(EMPTY);
		await loading;
		expect(state.available).toBeNull();
	});
});

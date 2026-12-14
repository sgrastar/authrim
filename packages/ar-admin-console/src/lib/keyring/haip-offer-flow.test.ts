import { describe, expect, it, vi } from 'vitest';
import {
	FRESH_AUTH_REQUIRED,
	HAIP_NOT_CONFIGURED,
	WalletCredentialError,
	type WalletCredentialsClient
} from '#lib/api/wallet-credentials.js';
import { HaipOfferFlow } from './haip-offer-flow.svelte';

const URI = 'haip-vci://?credential_offer=%7B%7D';

function setup(createHaipOffer?: WalletCredentialsClient['createHaipOffer']) {
	const client: WalletCredentialsClient = {
		createOffer: vi.fn(),
		getOfferStatus: vi.fn(),
		...(createHaipOffer ? { createHaipOffer } : {})
	};
	return { client, flow: new HaipOfferFlow({ client }) };
}

describe('HaipOfferFlow', () => {
	it('holds the haip-vci URI once the offer is created', async () => {
		const { flow } = setup(vi.fn(async () => ({ credentialOffer: URI })));
		expect(flow.supported).toBe(true);
		expect(flow.phase).toBe('idle');
		const started = flow.start();
		expect(flow.phase).toBe('creating');
		await started;
		expect(flow.phase).toBe('ready');
		expect(flow.credentialOffer).toBe(URI);
	});

	it('is unsupported, and does nothing, when the client has no HAIP call', async () => {
		const { flow } = setup();
		expect(flow.supported).toBe(false);
		await flow.start();
		expect(flow.phase).toBe('idle');
	});

	it('turns the not-configured refusal into its own phase, not an error', async () => {
		const { flow } = setup(
			vi.fn(async () => {
				throw new WalletCredentialError(HAIP_NOT_CONFIGURED, 409);
			})
		);
		await flow.start();
		expect(flow.phase).toBe('notConfigured');
		expect(flow.error).toBeNull();
	});

	it('keeps other refusals as errors and notices a needed re-sign-in', async () => {
		const { flow } = setup(
			vi.fn(async () => {
				throw new WalletCredentialError(FRESH_AUTH_REQUIRED, 403);
			})
		);
		await flow.start();
		expect(flow.phase).toBe('error');
		expect(flow.needsFreshAuth).toBe(true);
		expect(flow.credentialOffer).toBe('');
	});

	it('can try again after an error, and drops the URI on reset', async () => {
		const create = vi
			.fn<NonNullable<WalletCredentialsClient['createHaipOffer']>>()
			.mockRejectedValueOnce(new WalletCredentialError('wallet_credential_unavailable', 503))
			.mockResolvedValueOnce({ credentialOffer: URI });
		const { flow } = setup(create);
		await flow.start();
		expect(flow.phase).toBe('error');
		await flow.start();
		expect(flow.phase).toBe('ready');
		expect(flow.error).toBeNull();
		flow.reset();
		expect(flow.phase).toBe('idle');
		expect(flow.credentialOffer).toBe('');
	});

	it('ignores a response that arrives after a reset', async () => {
		let release!: (value: { credentialOffer: string }) => void;
		const { flow } = setup(
			() =>
				new Promise((resolve) => {
					release = resolve;
				})
		);
		const started = flow.start();
		flow.reset();
		release({ credentialOffer: URI });
		await started;
		expect(flow.phase).toBe('idle');
		expect(flow.credentialOffer).toBe('');
	});
});

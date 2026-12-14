/**
 * "Add to a HAIP wallet on this device": one request for an issuer-initiated offer.
 *
 *   idle → creating → ready
 *   creating → error | notConfigured
 *
 * Unlike the Keyring offer there is nothing to poll or expire: the `haip-vci://` URI holds no
 * secret and is not stored, so there is no countdown. The wallet starts a normal authorization
 * and the issuer decides then. `notConfigured` means the tenant has no wallet that can pass the
 * key attestation, so the page explains it instead of offering the action again.
 */
import {
	FRESH_AUTH_REQUIRED,
	HAIP_NOT_CONFIGURED,
	WalletCredentialError,
	type WalletCredentialsClient
} from '#lib/api/wallet-credentials.js';

export type HaipOfferPhase = 'idle' | 'creating' | 'ready' | 'error' | 'notConfigured';

export class HaipOfferFlow {
	phase = $state<HaipOfferPhase>('idle');
	/** The `haip-vci://` URI while it is on screen. */
	credentialOffer = $state('');
	error = $state<unknown>(null);

	#client: WalletCredentialsClient;
	#generation = 0;

	constructor(options: { client: WalletCredentialsClient }) {
		this.#client = options.client;
	}

	/** Whether the client can offer the HAIP flow at all. */
	get supported(): boolean {
		return typeof this.#client.createHaipOffer === 'function';
	}

	get needsFreshAuth(): boolean {
		return this.error instanceof WalletCredentialError && this.error.code === FRESH_AUTH_REQUIRED;
	}

	/** Ask for an offer (again). */
	async start(): Promise<void> {
		const create = this.#client.createHaipOffer;
		if (!create) return;
		const generation = ++this.#generation;
		this.credentialOffer = '';
		this.error = null;
		this.phase = 'creating';
		try {
			const offer = await create.call(this.#client);
			if (generation !== this.#generation) return;
			this.credentialOffer = offer.credentialOffer;
			this.phase = 'ready';
		} catch (error) {
			if (generation !== this.#generation) return;
			if (error instanceof WalletCredentialError && error.code === HAIP_NOT_CONFIGURED) {
				this.phase = 'notConfigured';
				return;
			}
			this.error = error;
			this.phase = 'error';
		}
	}

	/** Back to the start (another flow began, or the page was left). */
	reset(): void {
		this.#generation++;
		this.credentialOffer = '';
		this.error = null;
		this.phase = 'idle';
	}
}

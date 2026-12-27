import type { IdentityMappingClient } from '#lib/api/identity-mapping.js';
import type { MappingSetDetail } from '#lib/api/mapping-set.js';
import { isUnexposedRouteError } from '#lib/api/api-error.js';
import { copyValue } from '#lib/ui/save/draft.svelte.js';
import { ConnectionMappingState } from '#lib/pages/service-flows/connection-mapping.svelte.js';

/** The shared editor's save workflow, without a connection binding or a default change. */
export class MappingSetEditorState extends ConnectionMappingState {
	protocol = $state<'oidc' | 'saml'>('oidc');
	constructor(
		client: IdentityMappingClient,
		tenantId: string,
		readonly id: string
	) {
		super({
			client,
			tenantId,
			protocol: 'oidc',
			connectionId: '',
			readBinding: async () => ({ setId: id === 'new' ? '' : id, pinned: false }),
			// bind() below records the saved baseline locally; this page never writes a connection.
			bind: async () => {
				throw new Error('Standalone mappings do not bind connections');
			}
		});
	}
	get ready() {
		return this.phase === 'ready';
	}
	override get locked() {
		// A refused preview wrote nothing. Keep editing available without discarding the draft.
		if (this.phase === 'stage_failed' && this.saveError?.kind === 'preview') return false;
		return super.locked;
	}
	override async load() {
		this.phase = 'loading';
		try {
			if (this.id !== 'new') {
				const detail = await this.resources.client.setContent(this.resources.tenantId, this.id);
				this.protocol = detail.protocol ?? 'oidc';
			}
			this.resources.protocol = this.protocol;
			await super.load();
			if (this.ready && this.id === 'new') this.create();
		} catch (error) {
			this.phase = isUnexposedRouteError(error) ? 'unavailable' : 'failed';
		}
	}
	async changeProtocol(protocol: 'oidc' | 'saml') {
		if (this.detail || this.locked || this.form.value.mappings.length) return;
		const { name, description } = this.form.value;
		this.protocol = protocol;
		this.resources.protocol = protocol;
		this.phase = 'loading';
		try {
			await this.reloadProfiles();
			this.chosenProfileId = '';
			this.create();
			this.form.value.name = name;
			this.form.value.description = description;
		} catch {
			this.phase = 'failed';
		}
	}
	override async bind(set: MappingSetDetail) {
		this.bound = set.id;
		this.detail = copyValue(set);
		this.savedSet = null;
		this.phase = 'saved';
	}
	override async showImpact(count: number, incomplete: boolean) {
		if (!this.pending) return;
		// previewSave supplies the reference count. Listing app names would require a separate
		// clients permission that is unnecessary for managing mappings.
		this.impact = { count, incomplete, connections: [] };
		this.phase = 'impact';
	}
}

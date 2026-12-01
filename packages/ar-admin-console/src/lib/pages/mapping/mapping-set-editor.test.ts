import { describe, expect, it, vi } from 'vitest';
import { MappingSetEditorState } from './mapping-set-editor.svelte.js';
import { connectionMappingFixture } from '#lib/pages/service-flows/connection-mapping.fixture.js';

// The real compiler and existing HTTP-contract fixture exercise the stored payload and ETag.
describe('standalone mapping editing', () => {
	it('retains a refused preview and lets a corrected draft save without reloading', async () => {
		const fixture = connectionMappingFixture('shared', 'saml');
		const originalPreview = fixture.resources.client.previewSave;
		const preview = vi.spyOn(fixture.resources.client, 'previewSave');
		preview.mockImplementationOnce(async (...args) => ({
			...(await originalPreview(...args)),
			preview: true,
			valid: false,
			stage_failed: 'validate',
			error: 'invalid_request',
			error_description:
				'sensitive mapping cannot lower classification from pii to internal: NameID'
		}));
		const editor = new MappingSetEditorState(fixture.resources.client, 'demo', 'set-portal');
		await editor.load();
		editor.form.value.name = 'My corrected mapping';
		await editor.save();
		expect(editor.phase).toBe('stage_failed');
		expect(editor.saveError?.description).toContain('pii to internal: NameID');
		expect(editor.locked).toBe(false);
		expect(editor.pending).toBeNull();
		expect(editor.dirty).toBe(true);
		expect(fixture.events).toEqual([]);
		editor.form.value.name = 'Corrected after preview';
		await editor.save();
		expect(editor.phase).toBe('saved');
		expect(editor.saveError).toBeNull();
		expect(editor.dirty).toBe(false);
		expect(fixture.requests[0].request.display_name).toBe('Corrected after preview');
	});
	it('keeps an actual write failure locked with its pinned attempt', async () => {
		const fixture = connectionMappingFixture('stage');
		const editor = new MappingSetEditorState(fixture.resources.client, 'demo', 'set-portal');
		await editor.load();
		editor.form.value.name += ' changed';
		await editor.save();
		expect(editor.phase).toBe('stage_failed');
		expect(editor.saveError).toBeNull();
		expect(editor.locked).toBe(true);
		expect(editor.pending).not.toBeNull();
	});
	it.each(['oidc', 'saml'] as const)(
		'loads, edits, saves and reloads %s without changing a connection',
		async (protocol) => {
			const fixture = connectionMappingFixture('shared', protocol);
			const editor = new MappingSetEditorState(fixture.resources.client, 'demo', 'set-portal');
			await editor.load();
			expect(editor.protocol).toBe(protocol);
			expect(editor.readonlyReason).toBe(false);
			editor.form.value.name = 'Updated mapping';
			await editor.save();
			expect(editor.phase).toBe('saved');
			expect(editor.dirty).toBe(false);
			expect(fixture.events).toEqual(['save']);
			expect(fixture.requests[0].options?.version).toBe('"version-1"');
			expect(fixture.requests[0].request.content.rules).toHaveLength(2);
			await editor.load();
			expect(editor.form.value.name).toBe('Updated mapping');
		}
	);
	it('creates a mapping that can be read by the existing service-flow client', async () => {
		const fixture = connectionMappingFixture();
		const editor = new MappingSetEditorState(fixture.resources.client, 'demo', 'new');
		await editor.load();
		editor.form.value.profileId = 'profile';
		editor.configure();
		editor.form.value.name = 'New mapping';
		editor.form.value.mappings = [
			{ id: 'email-rule', target: 'email', sources: ['email'], steps: [] }
		];
		await editor.save();
		expect(fixture.events).toEqual(['save']);
		expect(editor.phase).toBe('saved');
		expect((await fixture.resources.client.setContent('demo', editor.selected)).display_name).toBe(
			'New mapping'
		);
		expect((await fixture.resources.readBinding()).setId).toBe('set-portal');
	});
	it('requires impact confirmation without requiring an app-list permission', async () => {
		const fixture = connectionMappingFixture('impact');
		fixture.resources.client.previewSetChange = vi.fn().mockRejectedValue(new Error('Forbidden'));
		const editor = new MappingSetEditorState(fixture.resources.client, 'demo', 'set-portal');
		await editor.load();
		editor.form.value.name += ' changed';
		await editor.save();
		expect(editor.phase).toBe('impact');
		expect(fixture.events).toEqual([]);
		await editor.confirmImpact();
		expect(fixture.requests[0].request.confirm_impact).toBe(3);
		expect(fixture.resources.client.previewSetChange).not.toHaveBeenCalled();
		expect(fixture.events).toEqual(['save']);
	});
	it('retries an unknown write with its original key and payload', async () => {
		const fixture = connectionMappingFixture('unknown');
		const editor = new MappingSetEditorState(fixture.resources.client, 'demo', 'set-portal');
		await editor.load();
		editor.form.value.name += ' changed';
		await editor.save();
		expect(editor.phase).toBe('outcome_unknown');
		await editor.write();
		expect(editor.phase).toBe('saved');
		expect(fixture.requests[1]).toEqual(fixture.requests[0]);
		expect(fixture.events).toEqual(['save', 'save']);
	});
	it('keeps unsupported content read-only', async () => {
		const fixture = connectionMappingFixture('readonly');
		const editor = new MappingSetEditorState(fixture.resources.client, 'demo', 'set-portal');
		await editor.load();
		expect(editor.readonlyReason).toBe(true);
		await editor.save();
		expect(fixture.events).toEqual([]);
	});
	it('retains the name when switching a new mapping to SAML', async () => {
		const fixture = connectionMappingFixture('unbound', 'saml');
		const editor = new MappingSetEditorState(fixture.resources.client, 'demo', 'new');
		await editor.load();
		editor.form.value.name = 'SAML mapping';
		await editor.changeProtocol('saml');
		expect(editor.form.value.name).toBe('SAML mapping');
		expect(editor.profiles).toHaveLength(1);
		editor.form.value.profileId = 'profile';
		editor.configure();
		expect(editor.context?.protocol).toBe('saml');
	});
});

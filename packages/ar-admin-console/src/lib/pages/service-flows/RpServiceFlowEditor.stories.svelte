<script module lang="ts">
	import { defineMeta } from '@storybook/addon-svelte-csf';
	import { expect, fn, userEvent, waitFor, within } from 'storybook/test';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import type { RpServiceFlowDefinition } from '#lib/api/rp-service-flow.js';
	import RpServiceFlowEditor from './RpServiceFlowEditor.svelte';
	let definition: RpServiceFlowDefinition | null = null;
	const save = fn(async (_id: string, editor: unknown, _version: string | null) => {
		definition = { editor, versionId: 'v1', active: true };
		return definition;
	});
	const client = { get: async () => definition, save };
	const { Story } = defineMeta({
		title: 'Pages/Service flows/RP service definition',
		component: RpServiceFlowEditor,
		args: { clientId: 'portal', client, canRead: true, canEdit: true },
		beforeEach: () => {
			definition = null;
			save.mockClear();
		}
	});
</script>

<Story
	name="Save the RP definition"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('cs.serviceFlow.missing'));
		const screen = await canvas.findByRole('combobox', { name: t('cs.serviceFlow.screen') });
		await waitFor(() => expect(screen).toHaveValue('login'));
		const button = canvas.getByRole('button', { name: t('common.save') });
		await waitFor(() => expect(button).toBeEnabled());
		expect(save).not.toHaveBeenCalled();
		expect(canvas.queryByText('Standard sign-in')).toBeNull();
		await userEvent.click(button);
		await waitFor(() => expect(save).toHaveBeenCalledOnce());
		const [clientId, editor, version] = save.mock.calls[0];
		expect(clientId).toBe('portal');
		expect(version).toBeNull();
		const graph = editor as { nodes: unknown[]; edges: unknown[] };
		expect(Array.isArray(graph.nodes)).toBe(true);
		expect(Array.isArray(graph.edges)).toBe(true);
		await waitFor(() => expect(button).toBeDisabled());
	}}
/>

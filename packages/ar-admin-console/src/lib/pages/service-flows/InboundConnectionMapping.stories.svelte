<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, fn } from 'storybook/test';
	import { ApiError } from '#lib/api/api-error.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { inboundMappingFixture } from './inbound-mapping.fixture.js';
	import InboundConnectionMapping from './InboundConnectionMapping.svelte';

	const { Story } = defineMeta({
		component: InboundConnectionMapping,
		tags: ['autodocs'],
		args: { kind: 'op', id: 'synthetic-connection', onsaved: fn() }
	});
	/** A client whose read answers with `error`; nothing else is asked. */
	const failing = (error: Error) => ({
		...inboundMappingFixture('op').client,
		get: () => Promise.reject(error)
	});
	/** A client that refuses every save: nobody could sign in after it. */
	const refusing = () => ({
		...inboundMappingFixture('op', true).client,
		save: () =>
			Promise.reject(
				new ApiError(400, 'invalid_request', '', {
					error: 'invalid_request',
					error_description: 'aws_admin_change_would_stop_sign_in',
					reason: 'aws_tenant_identity_mapping_dependency_unavailable'
				})
			)
	});
</script>

<!-- The attributes a connection sends, and where each goes. -->
<Story
	name="Configured"
	args={{ client: inboundMappingFixture('op', true).client }}
	play={async ({ canvas }) => {
		await canvas.findByText(t('sf.maps.in.title'));
		await expect(canvas.queryByText(t('mc.unavailable'))).toBeNull();
	}}
/>
<!-- Nobody could sign in after the save, so it was refused: the page says why. -->
<Story
	name="Refused: would stop the sign-in"
	args={{ client: refusing() }}
	play={async ({ args, canvas, userEvent }) => {
		await userEvent.click(await canvas.findByText(t('cm.in.schema')));
		await userEvent.type(canvas.getByRole('textbox', { name: t('cm.in.source') }), 'department');
		await userEvent.click(canvas.getByRole('button', { name: t('cm.in.add') }));
		await userEvent.click(await canvas.findByRole('button', { name: t('common.save') }));
		await canvas.findByText(t('signInStop.mapping'));
		await expect(args.onsaved).not.toHaveBeenCalled();
	}}
/>
<!-- A read that failed can be tried again. -->
<Story
	name="Load failed"
	args={{ client: failing(new ApiError(500, 'internal_error', '')) }}
	play={async ({ canvas }) => {
		await canvas.findByText(t('mc.loadFailed'));
		await expect(canvas.getByRole('button', { name: t('common.retry') })).toBeEnabled();
	}}
/>
<!-- The environment does not serve the mapping routes, so there is nothing to try again. -->
<Story
	name="Not available in this environment"
	args={{ client: failing(new ApiError(404, 'not_found', '', { error: 'not_found' })) }}
	play={async ({ canvas }) => {
		await canvas.findByText(t('mc.unavailable'));
		await expect(canvas.queryByRole('button', { name: t('common.retry') })).toBeNull();
	}}
/>

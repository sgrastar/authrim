<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, fn, userEvent, within } from 'storybook/test';
	import { connectionMappingFixture } from '#lib/pages/service-flows/connection-mapping.fixture.js';
	import { ApiError } from '#lib/api/api-error.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import MappingSetList from './MappingSetList.svelte';
	const { Story } = defineMeta({
		title: 'Pages/Mapping/List',
		component: MappingSetList,
		parameters: { layout: 'fullscreen' },
		tags: ['autodocs']
	});
	const hrefOf = (id: string) => `/admin/access/mapping-sets/${id}`;
	const onopen = fn();
	/** As an environment that does not serve the mapping routes answers. */
	const unservedClient = () => ({
		...connectionMappingFixture().resources.client,
		sets: () => Promise.reject(new ApiError(404, 'not_found', '', { error: 'not_found' }))
	});
</script>

<Story
	name="Saved mappings"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText('Portal mapping');
		await expect(canvas.getByRole('link', { name: t('ms.create') })).toHaveAttribute(
			'href',
			hrefOf('new')
		);
		await userEvent.click(
			canvas.getByRole('button', { name: t('ms.open', { name: 'Portal mapping' }) })
		);
		await expect(onopen).toHaveBeenCalledWith('set-portal');
	}}
>
	{#snippet template()}<MappingSetList
			client={connectionMappingFixture().resources.client}
			tenantId="demo"
			canWrite
			{hrefOf}
			{onopen}
		/>{/snippet}
</Story>
<Story
	name="Read only"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText('Portal mapping');
		await expect(canvas.queryByRole('link', { name: t('ms.create') })).toBeNull();
	}}
>
	{#snippet template()}<MappingSetList
			client={connectionMappingFixture().resources.client}
			tenantId="demo"
			canWrite={false}
			{hrefOf}
			{onopen}
		/>{/snippet}
</Story>
<!-- The environment does not serve the mapping routes: nothing to try again, and nothing to create. -->
<Story
	name="Not available in this environment"
	play={async ({ canvas }) => {
		await canvas.findByText(t('mc.unavailable'));
		await expect(canvas.queryByRole('button', { name: t('common.retry') })).toBeNull();
		await expect(canvas.queryByRole('link', { name: t('ms.create') })).toBeNull();
	}}
>
	{#snippet template()}<MappingSetList
			client={unservedClient()}
			tenantId="demo"
			canWrite
			{hrefOf}
			{onopen}
		/>{/snippet}
</Story>

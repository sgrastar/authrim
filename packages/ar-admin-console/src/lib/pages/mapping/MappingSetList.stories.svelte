<script module lang="ts">
	import { defineMeta } from '@storybook/addon-svelte-csf';
	import { expect, fn, userEvent, within } from 'storybook/test';
	import { connectionMappingFixture } from '#lib/pages/service-flows/connection-mapping.fixture.js';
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

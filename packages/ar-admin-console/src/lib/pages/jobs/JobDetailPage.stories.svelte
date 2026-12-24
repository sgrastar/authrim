<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect } from 'storybook/test';
	import { persona } from '#lib/access/personas.js';
	import { createFakePlatformJobs } from '#lib/api/fake/platform-jobs-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import JobDetailPage from './JobDetailPage.svelte';

	const { Story } = defineMeta({
		component: JobDetailPage,
		tags: ['autodocs'],
		parameters: { layout: 'fullscreen' },
		args: {
			client: createFakePlatformJobs(),
			tenant: { id: 'acme', name: 'Acme' },
			jobId: 'job_bulk_0003',
			backHref: '/admin/platform/infra/jobs?tenant=acme',
			access: persona('platform').access
		}
	});
</script>

<!-- A finished job with its result, the items that failed and what it was asked to do. -->
<Story
	name="Partly Failed"
	play={async ({ canvas }) => {
		await expect(await canvas.findByText('missing_required')).toBeInTheDocument();
		await expect(canvas.getByText(t('pinf.jobs.result.file'))).toBeInTheDocument();
		await expect(
			canvas.getByRole('heading', { name: t('pinf.jobs.detail.parameters') })
		).toBeInTheDocument();
	}}
/>

<!-- A job under way shows how far it has got. -->
<Story
	name="Running"
	args={{ jobId: 'job_import_0005' }}
	play={async ({ canvas }) => {
		await expect(await canvas.findByRole('progressbar')).toHaveAttribute('aria-valuenow', '40');
	}}
/>

<!-- No attempt is left: the page says it will not be tried again. -->
<Story
	name="Given Up"
	args={{ jobId: 'job_export_0002' }}
	play={async ({ canvas }) => {
		await expect(await canvas.findByText(t('pinf.jobs.detail.gaveUp'))).toBeInTheDocument();
		await expect(canvas.getByText('artifact_storage_unavailable')).toBeInTheDocument();
	}}
/>

<Story
	name="Not Found"
	args={{ jobId: 'job_gone' }}
	play={async ({ canvas }) => {
		await expect(await canvas.findByText(t('pinf.jobs.detail.notFound'))).toBeInTheDocument();
	}}
/>

<Story
	name="Error"
	exportName="ErrorState"
	args={{ client: createFakePlatformJobs({ fail: 500 }) }}
	play={async ({ canvas }) => {
		await expect(await canvas.findByText(t('pinf.jobs.loadFailed'))).toBeInTheDocument();
	}}
/>

<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, fn } from 'storybook/test';
	import { persona } from '#lib/access/personas.js';
	import { createFakePlatformJobs } from '#lib/api/fake/platform-jobs-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import JobsPage from './JobsPage.svelte';

	const { Story } = defineMeta({
		component: JobsPage,
		tags: ['autodocs'],
		parameters: { layout: 'fullscreen' },
		args: {
			client: createFakePlatformJobs(),
			tenants: [
				{ id: 'acme', name: 'Acme' },
				{ id: 'globex', name: 'Globex' }
			],
			tenantId: 'acme',
			ontenantchange: fn(),
			onopen: fn(),
			access: persona('platform').access
		}
	});
</script>

<!-- One tenant's jobs, newest first. A kind the console has no words for shows its own code. -->
<Story
	name="Default"
	play={async ({ canvas, userEvent, args }) => {
		await expect(await canvas.findByText('job_import_0005')).toBeInTheDocument();
		await expect(canvas.getByText('480 / 1,200')).toBeInTheDocument();
		await expect(canvas.getByText('example/not-known-yet')).toBeInTheDocument();
		await userEvent.click(canvas.getByText('job_export_0002'));
		await expect(args.onopen).toHaveBeenCalledWith('acme', 'job_export_0002');
	}}
/>

<!-- The filters are sent to the API; clearing them brings every job back. -->
<Story
	name="Narrowed To Failed"
	play={async ({ canvas, userEvent }) => {
		await canvas.findByText('job_import_0005');
		await userEvent.selectOptions(canvas.getByLabelText(t('pinf.jobs.filter.status')), 'failed');
		await expect(await canvas.findByText('job_export_0002')).toBeInTheDocument();
		await expect(canvas.queryByText('job_import_0005')).not.toBeInTheDocument();
	}}
/>

<!-- More jobs than one page: the next ones are added below. -->
<Story
	name="Load More"
	args={{ client: createFakePlatformJobs({ pageSize: 3 }) }}
	play={async ({ canvas, userEvent }) => {
		await canvas.findByText('job_import_0005');
		await expect(canvas.queryByText('job_other_0001')).not.toBeInTheDocument();
		await userEvent.click(canvas.getByRole('button', { name: t('pinf.jobs.more') }));
		await expect(await canvas.findByText('job_other_0001')).toBeInTheDocument();
		await expect(
			canvas.queryByRole('button', { name: t('pinf.jobs.more') })
		).not.toBeInTheDocument();
	}}
/>

<!-- What is already listed stays when the next page cannot be read. -->
<Story
	name="Load More Failed"
	args={{ client: createFakePlatformJobs({ pageSize: 3, failMore: true }) }}
	play={async ({ canvas, userEvent }) => {
		await userEvent.click(await canvas.findByRole('button', { name: t('pinf.jobs.more') }));
		await expect(await canvas.findByText(t('pinf.jobs.moreFailed'))).toBeInTheDocument();
		await expect(canvas.getByText('job_import_0005')).toBeInTheDocument();
	}}
/>

<!-- Choosing another tenant reads that tenant's jobs; this one has none. -->
<Story
	name="Empty"
	play={async ({ canvas, userEvent, args }) => {
		await canvas.findByText('job_import_0005');
		await userEvent.selectOptions(canvas.getByLabelText(t('pinf.tenant')), 'globex');
		await expect(await canvas.findByText(t('pinf.jobs.empty'))).toBeInTheDocument();
		await expect(args.ontenantchange).toHaveBeenCalledWith('globex');
	}}
/>

<!-- The deployment's maintenance tasks. One added later shows the API's own name. -->
<Story
	name="Scheduled Maintenance"
	play={async ({ canvas, userEvent }) => {
		await userEvent.click(await canvas.findByRole('tab', { name: t('pinf.jobs.tab.schedules') }));
		await expect(
			await canvas.findByText(t('pinf.sched.task.object_artifact_cleanup'))
		).toBeInTheDocument();
		await expect(canvas.getByText('object_delete_partial_failure')).toBeInTheDocument();
		await expect(canvas.getByText('A task added later')).toBeInTheDocument();
	}}
/>

<!-- Scheduled maintenance is for platform administrators; a tenant administrator is told so. -->
<Story
	name="Schedules Without Access"
	args={{ access: persona('tenant').access }}
	play={async ({ canvas, userEvent }) => {
		await userEvent.click(await canvas.findByRole('tab', { name: t('pinf.jobs.tab.schedules') }));
		await expect(await canvas.findByText(t('access.none.title'))).toBeInTheDocument();
	}}
/>

<Story name="Loading" args={{ client: createFakePlatformJobs({ hang: true }) }} />

<!-- The list could not be read; trying again is the one action. -->
<Story
	name="Error"
	exportName="ErrorState"
	args={{ client: createFakePlatformJobs({ fail: 500 }) }}
	play={async ({ canvas }) => {
		await expect(await canvas.findByText(t('pinf.jobs.loadFailed'))).toBeInTheDocument();
		await expect(canvas.getByRole('button', { name: t('load.retry') })).toBeInTheDocument();
	}}
/>

<!-- The API refuses this administrator. -->
<Story
	name="No Access"
	args={{ client: createFakePlatformJobs({ fail: 403 }) }}
	play={async ({ canvas }) => {
		await expect(await canvas.findByText(t('access.none.title'))).toBeInTheDocument();
	}}
/>

<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, screen, spyOn, waitFor, within } from 'storybook/test';
	import { persona } from '#lib/access/personas.js';
	import { createFakePlatformBackup } from '#lib/api/fake/platform-backup-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import BackupDetailPage from './BackupDetailPage.svelte';

	// Stands for browser history: the same page is handed another operation.
	let shownId = $state('tenant-backup-05running');
	const movingClient = createFakePlatformBackup();

	const { Story } = defineMeta({
		component: BackupDetailPage,
		tags: ['autodocs'],
		parameters: { layout: 'fullscreen' },
		args: {
			client: createFakePlatformBackup(),
			tenant: { id: 'acme', name: 'Acme' },
			operationId: 'tenant-backup-04done',
			backHref: '/admin/platform/infra/backup?tenant=acme',
			access: persona('platform').access
		}
	});
</script>

<!-- A finished backup: the file can be downloaded until it expires. -->
<Story
	name="Finished"
	play={async ({ canvas, userEvent }) => {
		await userEvent.click(await canvas.findByRole('button', { name: t('pinf.bk.download') }));
		await expect(
			canvas.queryByRole('button', { name: t('pinf.bk.cancel') })
		).not.toBeInTheDocument();
	}}
/>

<!-- A running backup can be stopped, after a dialog that names the tenant. -->
<Story
	name="Stop A Running Backup"
	args={{ client: createFakePlatformBackup(), operationId: 'tenant-backup-05running' }}
	play={async ({ canvas, userEvent }) => {
		await userEvent.click(await canvas.findByRole('button', { name: t('pinf.bk.cancel') }));
		const dialog = await screen.findByRole('dialog', {
			name: t('pinf.bk.cancel.title', { name: 'Acme' })
		});
		await userEvent.click(within(dialog).getByRole('button', { name: t('pinf.bk.cancel') }));
		await expect(await canvas.findByText(t('pinf.bk.state.cancelling'))).toBeInTheDocument();
	}}
/>

<!-- The dialog is open when the page moves to a restore: it closes, and nothing is stopped. -->
<Story
	name="Stop Dialog Left Behind"
	args={{ client: movingClient }}
	beforeEach={() => {
		shownId = 'tenant-backup-05running';
		spyOn(movingClient, 'stopExport');
	}}
	play={async ({ canvas, userEvent }) => {
		await userEvent.click(await canvas.findByRole('button', { name: t('pinf.bk.cancel') }));
		await screen.findByRole('dialog');
		shownId = 'tenant-backup-03restore';
		await expect(await canvas.findByText('external_prerequisite_unresolved')).toBeInTheDocument();
		await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
		await expect(movingClient.stopExport).not.toHaveBeenCalled();
	}}
>
	{#snippet template(args)}
		<BackupDetailPage {...args} operationId={shownId} />
	{/snippet}
</Story>

<!-- A restore is shown only: what it waits for, what it holds back, and no action on it. -->
<Story
	name="Restore Waiting For Approval"
	args={{ operationId: 'tenant-backup-03restore' }}
	play={async ({ canvas }) => {
		await expect(await canvas.findByText('external_prerequisite_unresolved')).toBeInTheDocument();
		await expect(canvas.getByText(t('pinf.bk.restore.title'))).toBeInTheDocument();
		await expect(canvas.getByText('core.webhook_outbox')).toBeInTheDocument();
		await expect(
			canvas.queryByRole('button', { name: t('pinf.bk.cancel') })
		).not.toBeInTheDocument();
	}}
/>

<Story
	name="Failed"
	args={{ operationId: 'tenant-backup-02failed' }}
	play={async ({ canvas }) => {
		await expect(
			await canvas.findByText('backup_artifact_verification_failed')
		).toBeInTheDocument();
	}}
/>

<Story
	name="Not Found"
	args={{ operationId: 'gone' }}
	play={async ({ canvas }) => {
		await expect(await canvas.findByText(t('pinf.bk.detail.notFound'))).toBeInTheDocument();
	}}
/>

<Story
	name="Error"
	exportName="ErrorState"
	args={{ client: createFakePlatformBackup({ fail: 500 }) }}
	play={async ({ canvas }) => {
		await expect(await canvas.findByText(t('pinf.bk.loadFailed'))).toBeInTheDocument();
	}}
/>

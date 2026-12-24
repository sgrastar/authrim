<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, fn, screen, waitFor, within } from 'storybook/test';
	import { persona } from '#lib/access/personas.js';
	import { createFakePlatformBackup } from '#lib/api/fake/platform-backup-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import BackupListPage from './BackupListPage.svelte';

	// The tenant changing under the page, as browser history changes it.
	let shownTenant = $state('acme');

	const { Story } = defineMeta({
		component: BackupListPage,
		tags: ['autodocs'],
		parameters: { layout: 'fullscreen' },
		args: {
			client: createFakePlatformBackup(),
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

	const PASSPHRASE = 'only for this story 1';
	/** The two passphrase boxes, in order. */
	const passphrases = (dialog: HTMLElement) =>
		within(dialog).getAllByLabelText(new RegExp(`^${t('pinf.bk.pass')}`), { selector: 'input' });
</script>

<!-- One tenant's backups and restores. The page says that restoring is done elsewhere. -->
<Story
	name="Default"
	play={async ({ canvas, userEvent, args }) => {
		await expect(await canvas.findByText('tenant-backup-05running')).toBeInTheDocument();
		await expect(canvas.getByText(t('pinf.bk.restore.title'))).toBeInTheDocument();
		await userEvent.click(canvas.getByText('tenant-backup-03restore'));
		await expect(args.onopen).toHaveBeenCalledWith('acme', 'tenant-backup-03restore');
	}}
/>

<!-- Starting a backup: the tenant is restated, and the passphrase is asked twice. -->
<Story
	name="Create A Backup"
	args={{ client: createFakePlatformBackup(), tenantId: 'globex' }}
	play={async ({ canvas, userEvent }) => {
		await canvas.findByText(t('pinf.bk.empty'));
		await userEvent.click(canvas.getByRole('button', { name: t('pinf.bk.create') }));
		const dialog = await screen.findByRole('dialog', {
			name: t('pinf.bk.create.title', { name: 'Globex' })
		});
		const [first, second] = passphrases(dialog);
		await userEvent.type(first, PASSPHRASE);
		await userEvent.type(second, 'something else 12');
		const submit = within(dialog).getByRole('button', { name: t('pinf.bk.create.submit') });
		await userEvent.click(submit);
		await expect(await within(dialog).findByText(t('pinf.bk.error.mismatch'))).toBeInTheDocument();
		await userEvent.clear(second);
		await userEvent.type(second, PASSPHRASE);
		await userEvent.click(submit);
		await expect(await canvas.findByText('tenant-backup-new0')).toBeInTheDocument();
	}}
/>

<!-- The tenant changes while the dialog is open: it closes instead of moving to the new one. -->
<Story
	name="Create Dialog Left Behind"
	beforeEach={() => {
		shownTenant = 'acme';
	}}
	play={async ({ canvas, userEvent }) => {
		await userEvent.click(await canvas.findByRole('button', { name: t('pinf.bk.create') }));
		await screen.findByRole('dialog', { name: t('pinf.bk.create.title', { name: 'Acme' }) });
		shownTenant = 'globex';
		await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
	}}
>
	{#snippet template(args)}
		<BackupListPage {...args} tenantId={shownTenant} />
	{/snippet}
</Story>

<!-- The deployment has no key service: the dialog stays open and says what to check. -->
<Story
	name="Create Refused"
	args={{
		client: createFakePlatformBackup({
			failWrite: { status: 503, code: 'backup_key_service_unavailable' }
		})
	}}
	play={async ({ canvas, userEvent }) => {
		await userEvent.click(await canvas.findByRole('button', { name: t('pinf.bk.create') }));
		const dialog = await screen.findByRole('dialog');
		for (const field of passphrases(dialog)) await userEvent.type(field, PASSPHRASE);
		await userEvent.click(within(dialog).getByRole('button', { name: t('pinf.bk.create.submit') }));
		await expect(
			await within(dialog).findByText(t('pinf.bk.error.unavailable'))
		).toBeInTheDocument();
	}}
/>

<!-- Reading only: no way to start a backup. -->
<Story
	name="Read Only"
	args={{ access: { platform: false, roles: ['custom'], permissions: ['admin:backups:read'] } }}
	play={async ({ canvas }) => {
		await canvas.findByText('tenant-backup-05running');
		await expect(
			canvas.queryByRole('button', { name: t('pinf.bk.create') })
		).not.toBeInTheDocument();
	}}
/>

<Story
	name="Empty"
	args={{ tenantId: 'globex', client: createFakePlatformBackup({ operations: {} }) }}
	play={async ({ canvas }) => {
		await expect(await canvas.findByText(t('pinf.bk.empty'))).toBeInTheDocument();
	}}
/>

<Story name="Loading" args={{ client: createFakePlatformBackup({ hang: true }) }} />

<Story
	name="Error"
	exportName="ErrorState"
	args={{ client: createFakePlatformBackup({ fail: 503 }) }}
	play={async ({ canvas }) => {
		await expect(await canvas.findByText(t('pinf.bk.loadFailed'))).toBeInTheDocument();
	}}
/>

<Story
	name="No Access"
	args={{ access: { platform: false, roles: ['custom'], permissions: [] } }}
	play={async ({ canvas }) => {
		await expect(await canvas.findByText(t('access.none.title'))).toBeInTheDocument();
	}}
/>

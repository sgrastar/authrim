<script lang="ts">
	import {
		BACKUP_PASSPHRASE_MAX,
		BACKUP_PASSPHRASE_MIN,
		type BackupLogPeriod,
		type PlatformBackupClient
	} from '#lib/api/platform-backup.js';
	import type { TenantRef } from '#lib/auth/tenant-scope.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import FormDialog from '#lib/ui/patterns/FormDialog.svelte';
	import Checkbox from '#lib/ui/primitives/Checkbox.svelte';
	import SecretField from '#lib/ui/primitives/SecretField.svelte';
	import Select from '#lib/ui/primitives/Select.svelte';
	import {
		LOG_PERIODS,
		backupErrorKey,
		defaultSelection,
		includesLogs,
		passphraseProblem,
		selectedParts
	} from './backup-model';

	/**
	 * Starts one tenant's backup: the tenant restated, what goes in, and the passphrase that
	 * opens the file. The passphrase lives in this component only while it is open. Mount it to
	 * open it.
	 */
	interface Props {
		client: PlatformBackupClient;
		tenant: TenantRef;
		/** May include the sensitive details of logs. */
		sensitive: boolean;
		onstarted: () => void;
		onclose: () => void;
	}

	let { client, tenant, sensitive, onstarted, onclose }: Props = $props();

	const uid = $props.id();
	let selection = $state(defaultSelection());
	let passphrase = $state('');
	let again = $state('');
	let tried = $state(false);
	let busy = $state(false);
	let error = $state('');

	const problem = $derived(passphraseProblem(passphrase, again));
	const nothing = $derived(selectedParts(selection).length === 0);

	async function submit(): Promise<void> {
		tried = true;
		error = nothing ? t('pinf.bk.error.none') : '';
		if (problem || nothing || busy) return;
		busy = true;
		try {
			await client.startExport(tenant.id, $state.snapshot(selection), passphrase);
			passphrase = again = '';
			onstarted();
		} catch (cause) {
			error = t(backupErrorKey(cause));
		} finally {
			busy = false;
		}
	}

	function close(): void {
		passphrase = again = '';
		onclose();
	}
</script>

<FormDialog
	open
	title={t('pinf.bk.create.title', { name: tenant.name })}
	description={t('pinf.bk.create.body', { id: tenant.id })}
	submitLabel={t('pinf.bk.create.submit')}
	{busy}
	{error}
	onsubmit={submit}
	oncancel={close}
>
	<div class="fields">
		<div class="parts" role="group" aria-labelledby="{uid}-parts">
			<span class="group" id="{uid}-parts">{t('pinf.bk.part')}</span>
			<Checkbox bind:checked={selection.settings}>{t('pinf.bk.part.settings')}</Checkbox>
			<Checkbox bind:checked={selection.users}>{t('pinf.bk.part.users')}</Checkbox>
			<Checkbox bind:checked={selection.admin}>{t('pinf.bk.part.admin')}</Checkbox>
			<Checkbox bind:checked={selection.artifacts}>{t('pinf.bk.part.artifacts')}</Checkbox>
			<Checkbox bind:checked={selection.logs.audit}>{t('pinf.bk.part.audit')}</Checkbox>
			<Checkbox bind:checked={selection.logs.other}>{t('pinf.bk.part.other')}</Checkbox>
			{#if sensitive}
				<Checkbox bind:checked={selection.logs.sensitive}>{t('pinf.bk.part.sensitive')}</Checkbox>
			{/if}
		</div>
		{#if includesLogs(selection)}
			<Select
				label={t('pinf.bk.period')}
				options={LOG_PERIODS.map((period) => ({
					value: String(period),
					label:
						period === 'all' ? t('pinf.bk.period.all') : t('pinf.bk.period.days', { n: period })
				}))}
				bind:value={
					() => String(selection.logs.period),
					(value) =>
						(selection.logs.period = (value === 'all' ? 'all' : Number(value)) as BackupLogPeriod)
				}
			/>
		{/if}
		<SecretField
			label={t('pinf.bk.pass')}
			mode="enter"
			required
			hint={t('pinf.bk.pass.hint', { n: BACKUP_PASSPHRASE_MIN })}
			error={tried && problem === 'length'
				? t('pinf.bk.error.length', { min: BACKUP_PASSPHRASE_MIN, max: BACKUP_PASSPHRASE_MAX })
				: undefined}
			bind:value={passphrase}
		/>
		<SecretField
			label={t('pinf.bk.pass.again')}
			mode="enter"
			required
			error={tried && problem === 'mismatch' ? t('pinf.bk.error.mismatch') : undefined}
			bind:value={again}
		/>
		<Callout tone="warning">{t('pinf.bk.pass.lost')}</Callout>
	</div>
</FormDialog>

<style>
	.fields {
		display: grid;
		gap: var(--space-field);
	}

	.parts {
		display: grid;
		gap: var(--space-related);
	}

	.group {
		font-weight: var(--fw-name);
	}
</style>

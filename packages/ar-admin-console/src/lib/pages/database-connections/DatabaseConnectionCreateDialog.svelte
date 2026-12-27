<script lang="ts">
	import {
		DATABASE_PROVIDERS,
		type DatabaseConnection,
		type DatabaseConnectionsClient,
		type DatabaseProvider
	} from '#lib/api/database-connections.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import FormDialog from '#lib/ui/patterns/FormDialog.svelte';
	import ToggleRow from '#lib/ui/patterns/ToggleRow.svelte';
	import SecretField from '#lib/ui/primitives/SecretField.svelte';
	import Select from '#lib/ui/primitives/Select.svelte';
	import TextArea from '#lib/ui/primitives/TextArea.svelte';
	import TextField from '#lib/ui/primitives/TextField.svelte';
	import {
		bindingRequired,
		configFieldsOf,
		credentialFrom,
		credentialKind,
		databaseErrorKey,
		newConfig,
		providerKey,
		type Dialect
	} from './database-connections-model';

	/**
	 * A new connection. The credential is sent once and dropped at once: it is never shown again,
	 * not even after a refusal.
	 */
	interface Props {
		open: boolean;
		client: DatabaseConnectionsClient;
		/** The names already used. */
		names: readonly string[];
		/** May write a credential. */
		credentials: boolean;
		oncreated: (connection: DatabaseConnection) => void;
		onclose: () => void;
	}

	let { open, client, names, credentials, oncreated, onclose }: Props = $props();

	let name = $state('');
	let displayName = $state('');
	let description = $state('');
	let provider = $state<string>('hyperdrive');
	let bindingRef = $state('');
	let dialect = $state<string>('postgres');
	let secret = $state('');
	let enabled = $state(true);
	let busy = $state(false);
	let error = $state('');
	let nameError = $state('');
	let bindingError = $state('');
	let secretError = $state('');

	const chosen = $derived(provider as DatabaseProvider);
	const fields = $derived(configFieldsOf(chosen));
	const kind = $derived(credentialKind(chosen));

	// Starts empty each time it opens, and drops the secret when it closes.
	$effect(() => {
		void open;
		name = displayName = description = bindingRef = secret = '';
		provider = 'hyperdrive';
		dialect = 'postgres';
		enabled = true;
		error = nameError = bindingError = secretError = '';
	});

	async function submit() {
		error = nameError = bindingError = secretError = '';
		if (!name.trim()) nameError = t('dbc.new.nameRequired');
		else if (names.includes(name.trim())) nameError = t('dbc.new.nameTaken');
		if (bindingRequired(chosen) && !bindingRef.trim()) bindingError = t('dbc.new.bindingRequired');
		const credential = credentials ? credentialFrom(kind, secret) : null;
		if (credentials && kind && secret.trim() && !credential) {
			secretError = t('dbc.f.credentialJsonInvalid');
		}
		if (nameError || bindingError || secretError) return;
		busy = true;
		secret = '';
		try {
			const created = await client.create({
				name,
				displayName,
				description,
				provider: chosen,
				config: newConfig(chosen, { bindingRef, dialect: dialect as Dialect }),
				...(credential ? { credential } : {}),
				status: enabled ? 'active' : 'disabled'
			});
			oncreated(created);
		} catch (failure) {
			error = t(databaseErrorKey(failure));
		} finally {
			busy = false;
		}
	}
</script>

<FormDialog
	{open}
	title={t('dbc.new.title')}
	submitLabel={t('dbc.new.submit')}
	{busy}
	{error}
	onsubmit={submit}
	oncancel={onclose}
>
	<TextField
		label={t('dbc.f.name')}
		required
		maxlength={100}
		hint={t('dbc.f.nameHint')}
		error={nameError}
		autocomplete="off"
		bind:value={name}
	/>
	<TextField label={t('dbc.f.displayName')} maxlength={100} bind:value={displayName} />
	<TextArea label={t('dbc.f.description')} rows={2} maxlength={500} bind:value={description} />
	<Select
		label={t('dbc.f.provider')}
		options={DATABASE_PROVIDERS.map((value) => ({ value, label: t(providerKey(value)) }))}
		bind:value={provider}
		onchange={() => (secret = '')}
	/>
	{#if fields.includes('bindingRef')}
		<TextField
			label={t('dbc.f.bindingRef')}
			required={bindingRequired(chosen)}
			maxlength={100}
			hint={t(bindingRequired(chosen) ? 'dbc.f.bindingHint' : 'dbc.f.bindingOptionalHint')}
			error={bindingError}
			autocomplete="off"
			bind:value={bindingRef}
		/>
	{/if}
	{#if fields.includes('dialect')}
		<Select
			label={t('dbc.f.dialect')}
			options={[
				{ value: 'postgres', label: t('dbc.provider.postgres') },
				{ value: 'mysql', label: t('dbc.provider.mysql') }
			]}
			bind:value={dialect}
		/>
	{/if}
	{#if open && credentials && kind}
		<SecretField
			label={t(kind === 'json' ? 'dbc.f.credentialJson' : 'dbc.f.connectionString')}
			hint={t('dbc.f.credentialHint')}
			error={secretError}
			bind:value={secret}
		/>
	{/if}
	<ToggleRow
		label={t('dbc.f.enabled')}
		description={t('dbc.f.enabledHint')}
		bind:checked={enabled}
	/>
</FormDialog>

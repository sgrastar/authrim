<script lang="ts">
	import { untrack } from 'svelte';
	import type { DirectoryConnector } from '#lib/api/directory-auth.js';
	import { t, type MessageKey } from '#lib/i18n/i18n.svelte.js';
	import Disclosure from '#lib/ui/patterns/Disclosure.svelte';
	import FormDialog from '#lib/ui/patterns/FormDialog.svelte';
	import Select from '#lib/ui/primitives/Select.svelte';
	import TextField from '#lib/ui/primitives/TextField.svelte';
	import {
		connectorFormOf,
		connectorFromForm,
		connectorProblems,
		emptyConnectorForm,
		inAdvanced,
		NUMBER_PATHS,
		shownNumbers,
		usesManagedSecret,
		type FormProblems,
		type NumberPath
	} from './connector-form';
	import { directoryRefusal } from './directory-auth-model';
	import DirectoryConnectorAdvanced from './DirectoryConnectorAdvanced.svelte';

	/**
	 * Adds a connector or changes one. Mounted while open. The name and the connector ID are fixed
	 * once saved: the managed secret is stored under the name, and linked users are found by the
	 * connector ID.
	 */
	interface Props {
		/** The connector being changed; null for a new one. */
		connector: DirectoryConnector | null;
		connectors: readonly DirectoryConnector[];
		/** Saves the settings; a rejection is shown here and the dialog stays open. */
		onsave: (connector: DirectoryConnector) => Promise<void>;
		oncancel: () => void;
	}

	let { connector, connectors, onsave, oncancel }: Props = $props();

	let form = $state(untrack(() => (connector ? connectorFormOf(connector) : emptyConnectorForm())));
	let badNumbers = $state(
		Object.fromEntries(NUMBER_PATHS.map((path) => [path, false])) as Record<NumberPath, boolean>
	);
	let attributesInvalid = $state(false);
	let attempted = $state(false);
	let advancedOpen = $state(false);
	let busy = $state(false);
	let error = $state('');

	const others = $derived(connectors.filter((c) => c.id !== connector?.id));
	const found = $derived(connectorProblems(form, others));
	const problems = $derived<FormProblems>(attempted ? found : {});
	const problem = (key: MessageKey | undefined) => (key ? t(key) : undefined);

	async function submit() {
		attempted = true;
		error = '';
		const badNumber = !!found.numbers || shownNumbers(form.transport).some((p) => badNumbers[p]);
		if (badNumber || attributesInvalid || inAdvanced(found)) {
			advancedOpen = true;
			error = t('da.f.advancedInvalid');
			return;
		}
		if (Object.keys(found).length > 0) return;
		busy = true;
		try {
			await onsave(connectorFromForm(form, connector));
		} catch (failure) {
			error = directoryRefusal(failure, t);
		} finally {
			busy = false;
		}
	}
</script>

<FormDialog
	open
	size="wide"
	title={connector ? t('da.edit.title', { name: connector.id }) : t('da.add.title')}
	submitLabel={connector ? t('common.save') : t('da.add')}
	{busy}
	{error}
	onsubmit={() => void submit()}
	{oncancel}
>
	<TextField
		label={t('da.f.id')}
		hint={t(connector ? 'da.f.fixed' : 'da.f.id.hint')}
		maxlength={64}
		readonly={connector !== null}
		spellcheck="false"
		autocomplete="off"
		error={problem(problems.id)}
		bind:value={form.id}
	/>
	<Select
		label={t('da.f.transport')}
		options={[
			{ value: 'relay', label: t('da.transport.relay.long') },
			{ value: 'direct', label: t('da.transport.direct.long') }
		]}
		bind:value={
			() => form.transport, (value) => (form.transport = value === 'direct' ? 'direct' : 'relay')
		}
	/>
	{#if form.transport === 'direct'}
		<TextField
			label={t('da.f.endpoint')}
			hint={t('da.f.endpoint.hint')}
			type="url"
			maxlength={2048}
			placeholder="https://wordwarden.example.com"
			error={problem(problems.endpoint_url)}
			bind:value={form.endpoint_url}
		/>
	{/if}
	<TextField
		label={t('da.f.connectorId')}
		hint={t(connector ? 'da.f.fixed' : 'da.f.connectorId.hint')}
		maxlength={22}
		readonly={connector !== null}
		spellcheck="false"
		autocomplete="off"
		error={problem(problems.connector_id)}
		bind:value={form.connector_id}
	/>
	{#if form.transport === 'relay'}
		<Select
			label={t('da.f.secretSource')}
			hint={usesManagedSecret(form) ? t('da.f.secretSource.managedHint') : undefined}
			options={[
				{ value: 'managed', label: t('da.f.secretSource.managed') },
				{ value: 'environment', label: t('da.f.secretSource.environment') }
			]}
			bind:value={
				() => form.secretSource,
				(value) => (form.secretSource = value === 'environment' ? 'environment' : 'managed')
			}
		/>
	{/if}
	{#if !usesManagedSecret(form)}
		<TextField
			label={t('da.f.keyId')}
			hint={t('da.f.keyId.hint')}
			maxlength={128}
			spellcheck="false"
			autocomplete="off"
			error={problem(problems.key_id)}
			bind:value={form.key_id}
		/>
		<TextField
			label={t('da.f.env')}
			hint={t('da.f.env.hint')}
			placeholder="WORDWARDEN_SECRET"
			spellcheck="false"
			autocomplete="off"
			error={problem(problems.secret_env)}
			bind:value={form.secret_env}
		/>
	{/if}
	<Disclosure title={t('da.advanced')} bind:open={advancedOpen} boxed>
		<div class="advanced">
			<DirectoryConnectorAdvanced bind:form {problems} bind:badNumbers bind:attributesInvalid />
		</div>
	</Disclosure>
</FormDialog>

<style>
	.advanced {
		display: grid;
		gap: var(--space-field);
	}
</style>

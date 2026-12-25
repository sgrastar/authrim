<script lang="ts">
	import { ApiError, ConflictError } from '#lib/api/api-error.js';
	import type { CheckResourcesClient } from '#lib/api/check-resources.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import FormDialog from '#lib/ui/patterns/FormDialog.svelte';
	import { SaveStopped } from '#lib/ui/save/save-scope.js';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import ObjectTypeField from './ObjectTypeField.svelte';
	import { replacedExisting, resourceNameProblem, resourceRefusalText } from './resource-model';

	/**
	 * A new resource type: only its name (fixed afterwards). Its actions are set on its page. The
	 * API creates and replaces with one call, so an existing type is looked for right before it,
	 * and the answer is read for a type that was replaced all the same.
	 */
	interface Props {
		client: Pick<CheckResourcesClient, 'getType' | 'putType'>;
		open: boolean;
		/** Object types of the relationships that are not resource types yet. */
		types: readonly string[];
		oncancel: () => void;
		oncreated: (resourceType: string) => void;
	}

	let { client, open, types, oncancel, oncreated }: Props = $props();

	let name = $state('');
	let tried = $state(false);
	let busy = $state(false);
	let error = $state('');

	$effect(() => {
		if (!open) return;
		name = '';
		tried = false;
		error = '';
	});

	const problem = $derived(resourceNameProblem(name));

	async function exists(resourceType: string): Promise<boolean> {
		try {
			await client.getType(resourceType);
			return true;
		} catch (failure) {
			if (failure instanceof ApiError && failure.status === 404) return false;
			throw failure;
		}
	}

	async function create() {
		tried = true;
		error = '';
		if (problem) return;
		const resourceType = name.trim();
		busy = true;
		let taken = false;
		// Says "already exists" before the step-up prompt; the PUT itself is create-only (`null`:
		// no such type yet), so a type made after this check is not replaced.
		const lastCheck = async () => {
			taken = await exists(resourceType);
			if (taken) throw new SaveStopped();
		};
		try {
			const saved = await client.putType(resourceType, {}, lastCheck, null);
			if (replacedExisting(saved))
				toast.error(t('res.type.toast.replaced', { name: resourceType }));
			else toast.success(t('res.type.toast.created', { name: resourceType }));
			oncreated(resourceType);
		} catch (failure) {
			error =
				taken || failure instanceof ConflictError
					? t('res.type.exists', { name: resourceType })
					: resourceRefusalText(failure, 'type', t);
		} finally {
			busy = false;
		}
	}
</script>

<FormDialog
	{open}
	title={t('res.type.new.title')}
	submitLabel={t('res.type.new.submit')}
	{busy}
	{error}
	onsubmit={create}
	{oncancel}
>
	<ObjectTypeField
		label={t('res.col.type')}
		{types}
		required
		hint={t('res.type.new.hint')}
		error={tried && problem ? t(problem) : undefined}
		bind:value={name}
	/>
</FormDialog>

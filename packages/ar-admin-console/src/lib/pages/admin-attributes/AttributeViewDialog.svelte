<script lang="ts">
	import type { AdminAttributeDefinition } from '#lib/api/admin-attributes.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import DetailItem from '#lib/ui/patterns/DetailItem.svelte';
	import DetailList from '#lib/ui/patterns/DetailList.svelte';
	import FormDialog from '#lib/ui/patterns/FormDialog.svelte';
	import { isAttributeType } from './admin-attributes-model';

	/** One attribute, read only: a system attribute, or an admin who may not change them. */
	interface Props {
		attribute: AdminAttributeDefinition;
		onclose: () => void;
	}

	let { attribute, onclose }: Props = $props();

	const yesNo = (on: boolean) => (on ? t('aat.yes') : t('aat.no'));
	const orDash = (value: string | number | null) => (value === null ? '—' : String(value));
</script>

<FormDialog
	open
	title={attribute.displayName ?? attribute.name}
	submitLabel={t('common.close')}
	hideCancel
	onsubmit={onclose}
	oncancel={onclose}
>
	{#if attribute.system}
		<Callout>{t('aat.view.system')}</Callout>
	{/if}
	<DetailList>
		<DetailItem label={t('aat.f.name')}>{attribute.name}</DetailItem>
		<DetailItem label={t('aat.f.type')}>
			{isAttributeType(attribute.type) ? t(`aat.type.${attribute.type}`) : attribute.type}
		</DetailItem>
		<DetailItem label={t('aat.f.description')}>{orDash(attribute.description)}</DetailItem>
		{#if attribute.type === 'enum'}
			<DetailItem label={t('aat.f.allowedValues')}>
				{orDash(attribute.allowedValues.join(', ') || null)}
			</DetailItem>
		{:else if attribute.type === 'number'}
			<DetailItem label={t('aat.f.min')}>{orDash(attribute.minValue)}</DetailItem>
			<DetailItem label={t('aat.f.max')}>{orDash(attribute.maxValue)}</DetailItem>
		{:else if attribute.type === 'string'}
			<DetailItem label={t('aat.f.pattern')}>{orDash(attribute.regexPattern)}</DetailItem>
		{/if}
		<DetailItem label={t('aat.f.required')}>{yesNo(attribute.required)}</DetailItem>
		<DetailItem label={t('aat.f.multi')}>{yesNo(attribute.multiValued)}</DetailItem>
	</DetailList>
</FormDialog>

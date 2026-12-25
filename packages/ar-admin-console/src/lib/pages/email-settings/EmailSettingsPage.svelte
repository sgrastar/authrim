<script lang="ts">
	import { tick, untrack } from 'svelte';
	import type { AdminAccess } from '#lib/access/access.js';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import { ApiError } from '#lib/api/api-error.js';
	import type {
		EmailProvider,
		EmailSettings,
		EmailSettingsClient
	} from '#lib/api/email-settings.js';
	import type { PluginSummary } from '#lib/api/plugins.js';
	import { hasMessage, t, type MessageKey } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import IconButton from '#lib/ui/primitives/IconButton.svelte';
	import Link from '#lib/ui/primitives/Link.svelte';
	import { Draft } from '#lib/ui/save/draft.svelte.js';
	import { SaveStopped } from '#lib/ui/save/save-scope.js';
	import { saveSubject } from '#lib/ui/save/save-subject.js';
	import SaveScope from '#lib/ui/save/SaveScope.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import EmailProviderItem from './EmailProviderItem.svelte';
	import {
		chosenOrder,
		emailSettingsAccess,
		emailSettingsErrorKey,
		moveProvider,
		unavailableProviders
	} from './email-settings-model';

	/**
	 * Customization → Email settings: which providers the tenant sends mail with and in which
	 * order, saved with the save bar. A provider that is off or not set up cannot be chosen; its
	 * settings are on its plugin page.
	 */
	interface Props {
		client: EmailSettingsClient;
		/** The page of a provider's own settings. */
		pluginHref: (id: string) => string;
		deliveriesHref: string;
		/** Who is looking; the signed-in admin unless given (Storybook). */
		access?: AdminAccess;
	}

	let { client, pluginHref, deliveriesHref, access }: Props = $props();
	const may = $derived(emailSettingsAccess(access ?? adminAccess.current));

	let settings = $state<EmailSettings | null>(null);
	/** Null when the plugin list could not be read. */
	let plugins = $state<PluginSummary[] | null>(null);
	let phase = $state<'loading' | 'ready' | 'forbidden' | 'failed'>('loading');
	let refusal = $state('');
	let announcement = $state('');
	let root = $state<HTMLDivElement>();
	const form = new Draft<{ order: string[] }>({ order: [] });

	const byId = $derived(new Map((settings?.providers ?? []).map((p) => [p.id, p])));
	const chosen = $derived(form.value.order.flatMap((id) => byId.get(id) ?? []));
	const unused = $derived(
		(settings?.providers ?? []).filter((p) => !form.value.order.includes(p.id))
	);
	const unavailable = $derived(settings ? unavailableProviders(plugins ?? [], settings) : []);

	async function load() {
		phase = 'loading';
		refusal = '';
		try {
			const [next, list] = await Promise.all([client.get(), client.plugins().catch(() => null)]);
			settings = next;
			plugins = list;
			form.reset({ order: chosenOrder(next) });
			phase = 'ready';
		} catch (failure) {
			settings = null;
			phase = failure instanceof ApiError && failure.status === 403 ? 'forbidden' : 'failed';
		}
	}

	$effect(() => {
		if (may.read) untrack(() => void load());
	});

	async function save(value: { order: string[] }) {
		refusal = '';
		if (!may.write) throw new SaveStopped();
		try {
			const next = await client.save(value.order);
			settings = next;
			form.reset({ order: chosenOrder(next) });
		} catch (failure) {
			refusal = t(emailSettingsErrorKey(failure));
			throw new SaveStopped();
		}
		toast.success(t('es.toast.saved'));
	}

	/** Keeps the keyboard where it was: moving a line would otherwise drop the focus. */
	async function focusControl(id: string, ...controls: string[]) {
		await tick();
		const line = root?.querySelector(`[data-provider="${CSS.escape(id)}"]`);
		for (const control of controls) {
			const button = line?.querySelector<HTMLButtonElement>(`[data-control="${control}"]`);
			if (button && !button.disabled) return button.focus();
		}
	}

	function move(provider: EmailProvider, step: -1 | 1) {
		form.value.order = moveProvider(form.value.order, provider.id, step);
		announcement = t('es.moved', {
			name: provider.name,
			position: form.value.order.indexOf(provider.id) + 1
		});
		void focusControl(provider.id, ...(step < 0 ? ['up', 'down'] : ['down', 'up']));
	}

	function add(provider: EmailProvider) {
		form.value.order = [...form.value.order, provider.id];
		announcement = t('es.added', { name: provider.name, position: form.value.order.length });
		void focusControl(provider.id, 'remove');
	}

	function remove(provider: EmailProvider) {
		form.value.order = form.value.order.filter((id) => id !== provider.id);
		announcement = t('es.removed', { name: provider.name });
		void focusControl(provider.id, 'add');
	}

	const description = (id: string, fallback: string) => {
		const key = `pl.desc.${id}`;
		return hasMessage(key) ? t(key as MessageKey) : fallback;
	};
</script>

{#snippet facts(provider: EmailProvider)}
	<Badge tone="success">{t('es.configured')}</Badge>
	<span>{t(`es.source.${provider.configSource}`)}</span>
	<span>
		{provider.defaultFrom ? t('es.from', { address: provider.defaultFrom }) : t('es.from.none')}
	</span>
	<Link href={pluginHref(provider.id)}>{t('es.providerSettings', { name: provider.name })}</Link>
{/snippet}

<Page>
	<PageHeader title={t('nav.custom.emails')}>
		{#snippet actions()}
			<Button href={deliveriesHref}>{t('es.deliveries')}</Button>
		{/snippet}
	</PageHeader>

	{#if !may.read || phase === 'forbidden'}
		<EmptyState icon="lock" title={t('access.none.title')} description={t('access.none.body')} />
	{:else if phase === 'failed'}
		<EmptyState icon="warningCircle" title={t('es.failed')}>
			{#snippet action()}
				<Button size="sm" onclick={load}>{t('common.retry')}</Button>
			{/snippet}
		</EmptyState>
	{:else if phase === 'loading' || !settings}
		<LoadingState label={t('common.loading')} />
	{:else}
		{#if may.capabilityOff}
			<Callout tone="info">{t('es.capabilityOff')}</Callout>
		{:else if !may.write}
			<Callout icon="eye" title={t('settings.readOnly.title')}
				>{t('settings.readOnly.body')}</Callout
			>
		{/if}
		{#if plugins === null}
			<Callout tone="warning">{t('es.pluginsFailed')}</Callout>
		{/if}

		<div class="email" bind:this={root}>
			<p class="sr-only" role="status">{announcement}</p>
			<SaveScope
				draft={form}
				onsave={save}
				bar={may.write}
				subject={saveSubject(t('nav.custom.emails'))}
			>
				<Card title={t('es.order.title')} info={t('es.order.info')}>
					{#if settings.providers.length === 0}
						<EmptyState
							icon="mail"
							title={t('es.order.none')}
							description={t('es.order.noneBody')}
						/>
					{:else if chosen.length === 0}
						<Callout tone="warning">{t('es.order.empty')}</Callout>
					{:else}
						<ol class="email__list">
							{#each chosen as provider, index (provider.id)}
								<EmailProviderItem
									id={provider.id}
									name={provider.name}
									description={description(provider.id, provider.description)}
									rank={index + 1}
								>
									{@render facts(provider)}
									{#snippet actions()}
										{#if may.write}
											<IconButton
												icon="arrowUp"
												label={t('es.up', { name: provider.name })}
												data-control="up"
												disabled={index === 0}
												onclick={() => move(provider, -1)}
											/>
											<IconButton
												icon="arrowDown"
												label={t('es.down', { name: provider.name })}
												data-control="down"
												disabled={index === chosen.length - 1}
												onclick={() => move(provider, 1)}
											/>
											<IconButton
												icon="close"
												label={t('es.remove', { name: provider.name })}
												data-control="remove"
												onclick={() => remove(provider)}
											/>
										{/if}
									{/snippet}
								</EmailProviderItem>
							{/each}
						</ol>
					{/if}
				</Card>

				{#if unused.length > 0}
					<Card title={t('es.unused.title')}>
						<ul class="email__list">
							{#each unused as provider (provider.id)}
								<EmailProviderItem
									id={provider.id}
									name={provider.name}
									description={description(provider.id, provider.description)}
								>
									{@render facts(provider)}
									{#snippet actions()}
										{#if may.write}
											<Button
												size="sm"
												icon="plus"
												data-control="add"
												aria-label={t('es.add.named', { name: provider.name })}
												onclick={() => add(provider)}>{t('es.add')}</Button
											>
										{/if}
									{/snippet}
								</EmailProviderItem>
							{/each}
						</ul>
					</Card>
				{/if}
			</SaveScope>

			{#if refusal}
				<Callout tone="danger" live>{refusal}</Callout>
			{/if}

			{#if unavailable.length > 0}
				<Card title={t('es.unavailable.title')}>
					<ul class="email__list">
						{#each unavailable as { plugin, reason } (plugin.id)}
							<EmailProviderItem
								id={plugin.id}
								name={plugin.name}
								description={description(plugin.id, plugin.description)}
							>
								<Badge tone="warning">{t(`es.reason.${reason}`)}</Badge>
								{#if plugin.missing.length > 0}
									<span>{t('es.missing', { fields: plugin.missing.join(', ') })}</span>
								{/if}
								<Link href={pluginHref(plugin.id)}>
									{t('es.providerSettings', { name: plugin.name })}
								</Link>
							</EmailProviderItem>
						{/each}
					</ul>
				</Card>
			{/if}
		</div>
	{/if}
</Page>

<style>
	.email {
		display: grid;
		gap: var(--space-section);
	}

	.email__list {
		display: grid;
		gap: 10px;
		margin: 0;
		padding: 0;
		list-style: none;
	}
</style>

<script lang="ts">
	import {
		approvalOf,
		type PluginDetail,
		type PluginsClient,
		type PluginSwitchResult
	} from '#lib/api/plugins.js';
	import { t, type MessageKey } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import ConfirmDialog from '#lib/ui/patterns/ConfirmDialog.svelte';
	import SettingRow from '#lib/ui/patterns/SettingRow.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Link from '#lib/ui/primitives/Link.svelte';
	import OnOff from '#lib/ui/primitives/OnOff.svelte';
	import Toggle from '#lib/ui/primitives/Toggle.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import {
		fieldLabel,
		heldBack,
		pluginRefusal,
		roleOf,
		STATE_BADGE,
		stateOf,
		type PluginAccess
	} from './plugin-model';

	/**
	 * Whether the plugin is on for the tenant, and the switch, which takes effect at once. Turning
	 * it off says first what stops; turning on an external one says that outside code will run, and
	 * reads its approval again right before sending: if it changed, nothing is sent.
	 */
	interface Props {
		plugin: PluginDetail;
		client: Pick<PluginsClient, 'get' | 'setEnabled'>;
		access: PluginAccess;
		listHref: string;
		onswitched: (result: PluginSwitchResult) => void;
		/** The approval is no longer the one shown: read the plugin again. */
		onapprovalchanged: () => Promise<void>;
	}

	let { plugin, client, access, listHref, onswitched, onapprovalchanged }: Props = $props();

	const role = $derived(roleOf(plugin));
	const held = $derived(heldBack(plugin, access));
	/** On, or on its way: turning it off then cancels the preparation. */
	const on = $derived(plugin.enabled || plugin.provisioning?.kind === 'provisioning');
	const canTurnOn = $derived(
		!held &&
			plugin.configured &&
			plugin.executionAllowed !== false &&
			plugin.provisioning?.kind !== 'cleanup'
	);
	const standing = $derived(stateOf(plugin));
	const missing = $derived(
		plugin.missing.map((key) => fieldLabel(plugin.kind, key, t)).join(' / ')
	);

	let asking = $state<'on' | 'off' | null>(null);
	let busy = $state(false);
	/** The approval on screen when turning on was asked: what the administrator agrees to. */
	let agreedTo = '';
	let approvalChanged = $state(false);

	function ask(next: boolean) {
		approvalChanged = false;
		if (!next) asking = 'off';
		else if (plugin.kind === 'external') {
			agreedTo = approvalOf(plugin);
			asking = 'on';
		} else void apply(true);
	}

	async function apply(enabled: boolean) {
		busy = true;
		let stale = false;
		const { id, kind } = plugin;
		const lastCheck = async () => {
			if (approvalOf(await client.get(id)) === agreedTo) return;
			stale = true;
			throw new Error('plugin approval changed');
		};
		try {
			const result = await client.setEnabled(
				id,
				enabled,
				enabled && kind === 'external' ? lastCheck : undefined
			);
			onswitched(result);
			const key: MessageKey = !enabled
				? 'pl.toast.off'
				: result.enabled
					? 'pl.toast.on'
					: 'pl.toast.preparing';
			toast.success(t(key, { name: plugin.name }));
		} catch (failure) {
			if (!stale) toast.error(pluginRefusal(failure, t));
			else {
				asking = null;
				await onapprovalchanged();
				approvalChanged = true;
			}
		} finally {
			busy = false;
			asking = null;
		}
	}
</script>

<Card title={t('pl.status.title')} flush>
	<SettingRow title={t('pl.status.use')} description={t(`pl.status.${role}`)}>
		{#snippet meta()}
			<!-- The switch itself says on or off. -->
			{#if standing !== 'on' && standing !== 'off'}
				<Badge tone={STATE_BADGE[standing].tone}>{t(STATE_BADGE[standing].label)}</Badge>
			{/if}
		{/snippet}
		{#if access.write}
			<!-- The switch shows what the API holds: a click only asks. -->
			<Toggle
				label={t('pl.status.toggle', { name: plugin.name })}
				disabled={busy || (!on && !canTurnOn)}
				bind:checked={() => on, (next) => ask(next)}
			/>
		{:else}
			<OnOff {on} />
		{/if}
	</SettingRow>
</Card>

{#if approvalChanged}
	<Callout tone="danger" live>{t('pl.on.changed')}</Callout>
{/if}
{#if held}
	<Callout icon="lock">{t(held === 'external' ? 'pl.external.off' : 'pl.status.emailOff')}</Callout>
{:else if plugin.executionAllowed === false}
	<Callout tone="warning">
		{t('pl.status.notAllowed')}
		<Link href={listHref}>{t('pl.status.toSetting')}</Link>
	</Callout>
{/if}
{#if plugin.missing.length > 0}
	<Callout tone="warning">{t('pl.status.missing', { fields: missing })}</Callout>
{/if}
{#if plugin.provisioning}
	{#if plugin.provisioning.state === 'blocked'}
		<Callout tone="danger">{t('pl.status.blocked')}</Callout>
	{:else}
		<Callout>
			{t(plugin.provisioning.kind === 'cleanup' ? 'pl.status.cleanup' : 'pl.status.preparing')}
		</Callout>
	{/if}
{/if}

<ConfirmDialog
	open={asking !== null}
	{busy}
	tone={asking === 'off' ? 'danger' : 'default'}
	title={t(asking === 'on' ? 'pl.on.title' : 'pl.off.title', { name: plugin.name })}
	body={asking === 'on' ? t('pl.on.body') : t(`pl.off.${role}`)}
	confirmLabel={t(asking === 'on' ? 'pl.on.action' : 'pl.off.action')}
	onconfirm={() => void apply(asking === 'on')}
	oncancel={() => (asking = null)}
/>

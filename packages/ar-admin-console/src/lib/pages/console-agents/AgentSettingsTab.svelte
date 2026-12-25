<script lang="ts">
	import { untrack } from 'svelte';
	import { ApiError } from '#lib/api/api-error.js';
	import {
		AGENT_ELEVATION_MODES,
		AGENT_SETTING_LIMITS,
		type AgentElevationMode,
		type AgentSettingNumber,
		type AgentSettings,
		type ConsoleAgentsClient
	} from '#lib/api/console-agents.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import FieldRow from '#lib/ui/patterns/FieldRow.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import RowStack from '#lib/ui/patterns/RowStack.svelte';
	import SelectRow from '#lib/ui/patterns/SelectRow.svelte';
	import ToggleRow from '#lib/ui/patterns/ToggleRow.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import NumberField from '#lib/ui/primitives/NumberField.svelte';
	import { Draft, sameValue } from '#lib/ui/save/draft.svelte.js';
	import { SaveStopped } from '#lib/ui/save/save-scope.js';
	import { saveSubject } from '#lib/ui/save/save-subject.js';
	import SaveScope from '#lib/ui/save/SaveScope.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import {
		consoleAgentsErrorKey,
		settingsDraft,
		settingsProblems,
		settingsToSave,
		type AgentSettingsDraft
	} from './console-agents-model';

	/**
	 * The settings of every console agent of the tenant, saved together with the save bar. A save
	 * replaces all of them and the API keeps no version, so they are read again right before it:
	 * a change made elsewhere stops the save.
	 */
	interface Props {
		client: ConsoleAgentsClient;
		writable: boolean;
		onstate?: (state: { dirty: boolean; saving: boolean }) => void;
	}

	let { client, writable, onstate }: Props = $props();

	const EMPTY: AgentSettingsDraft = {
		enabled: false,
		elevationMode: 'self_reauth',
		maxTokenTtlSeconds: null,
		elevationTtlSeconds: null,
		requestRateLimitPerMinute: null,
		sessionInitializationRateLimitPerMinute: null,
		maxConcurrentSessions: null,
		rateLimitPerMinute: null,
		publicClientStandardRateLimitPerMinute: null
	};

	let loaded = $state.raw<AgentSettings | null>(null);
	let phase = $state<'loading' | 'ready' | 'forbidden' | 'failed'>('loading');
	let refusal = $state('');
	let changedElsewhere = $state(false);
	const form = new Draft<AgentSettingsDraft>(EMPTY);
	const problems = $derived(settingsProblems(form.value));

	async function load() {
		phase = 'loading';
		try {
			loaded = await client.getSettings();
			form.reset(settingsDraft(loaded));
			refusal = '';
			changedElsewhere = false;
			phase = 'ready';
		} catch (failure) {
			phase = failure instanceof ApiError && failure.status === 403 ? 'forbidden' : 'failed';
		}
	}

	$effect(() => {
		untrack(() => void load());
	});

	async function save(value: AgentSettingsDraft) {
		refusal = '';
		const next = loaded && settingsToSave(loaded, value);
		if (!next) {
			document.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
			throw new SaveStopped();
		}
		try {
			const now = await client.getSettings();
			// Against what the page holds now, not anything it ever saw: a value another admin put
			// back to an earlier state is a change too.
			if (!sameValue(loaded, now)) {
				changedElsewhere = true;
				throw new SaveStopped();
			}
			loaded = await client.saveSettings(next);
		} catch (failure) {
			if (failure instanceof SaveStopped) throw failure;
			refusal = t(consoleAgentsErrorKey(failure));
			throw new SaveStopped();
		}
		toast.success(t('cag.toast.saved'));
	}

	/** The page's own message: only what the field cannot say itself. */
	function problemText(name: AgentSettingNumber): string | undefined {
		const problem = problems[name];
		if (!problem) return undefined;
		if (problem === 'range') {
			return form.value[name] === null ? t('cag.set.range', AGENT_SETTING_LIMITS[name]) : undefined;
		}
		return t(`cag.set.${problem}`);
	}

	const modeOptions = $derived(
		AGENT_ELEVATION_MODES.map((mode) => ({ value: mode, label: t(`cag.set.mode.${mode}`) }))
	);
</script>

{#snippet number(name: AgentSettingNumber, unit: string)}
	<FieldRow label={t(`cag.set.${name}`)} info={t(`cag.set.${name}.info`)} plain>
		<NumberField
			label={t(`cag.set.${name}`)}
			hideLabel
			required
			disabled={!writable}
			min={AGENT_SETTING_LIMITS[name].min}
			max={AGENT_SETTING_LIMITS[name].max}
			{unit}
			field={name}
			error={problemText(name)}
			bind:value={form.value[name]}
		/>
	</FieldRow>
{/snippet}

{#if phase === 'loading'}
	<LoadingState label={t('common.loading')} />
{:else if phase === 'forbidden'}
	<EmptyState icon="lock" title={t('access.none.title')} />
{:else if phase === 'failed'}
	<EmptyState icon="warningCircle" title={t('cag.set.failed')}>
		{#snippet action()}
			<Button size="sm" onclick={() => void load()}>{t('common.retry')}</Button>
		{/snippet}
	</EmptyState>
{:else}
	{#if !writable}
		<Callout icon="eye" title={t('settings.readOnly.title')}>{t('settings.readOnly.body')}</Callout>
	{/if}
	<SaveScope
		draft={form}
		onsave={save}
		bar={writable}
		subject={saveSubject(t('nav.pa.agents'), t('cag.tab.settings'))}
		{onstate}
	>
		<Card title={t('cag.set.general')}>
			<RowStack ruled>
				<ToggleRow
					label={t('cag.set.enabled')}
					description={t('cag.set.enabled.desc')}
					disabled={!writable}
					bind:checked={form.value.enabled}
				/>
				{@render number('maxTokenTtlSeconds', t('cag.unit.seconds'))}
			</RowStack>
		</Card>
		<Card title={t('cag.set.limits')} description={t('cag.set.limits.desc')}>
			<RowStack ruled>
				{@render number('requestRateLimitPerMinute', t('cag.unit.perMinute'))}
				{@render number('sessionInitializationRateLimitPerMinute', t('cag.unit.perMinute'))}
				{@render number('maxConcurrentSessions', t('cag.unit.sessions'))}
				{@render number('rateLimitPerMinute', t('cag.unit.perMinute'))}
				{@render number('publicClientStandardRateLimitPerMinute', t('cag.unit.perMinute'))}
			</RowStack>
		</Card>
		<Card title={t('cag.set.elevation')}>
			<RowStack ruled>
				<Callout tone="warning">{t('cag.set.elevation.unused')}</Callout>
				<SelectRow
					label={t('cag.set.elevationMode')}
					info={t('cag.set.elevationMode.info')}
					options={modeOptions}
					disabled={!writable}
					field="elevationMode"
					bind:value={
						() => form.value.elevationMode,
						(next) => (form.value.elevationMode = next as AgentElevationMode)
					}
				/>
				{@render number('elevationTtlSeconds', t('cag.unit.seconds'))}
			</RowStack>
		</Card>
	</SaveScope>
	{#if changedElsewhere}
		<Callout tone="danger" live>
			{t('cag.set.changedElsewhere')}
			<Button size="sm" onclick={() => void load()}>{t('cag.set.reload')}</Button>
		</Callout>
	{:else if refusal}
		<Callout tone="danger" live>{refusal}</Callout>
	{/if}
{/if}

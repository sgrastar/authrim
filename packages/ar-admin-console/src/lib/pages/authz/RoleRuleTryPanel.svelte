<script lang="ts">
	import type {
		RoleRule,
		RoleRuleOutcome,
		RoleRulesClient
	} from '#lib/api/role-assignment-rules.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import DetailItem from '#lib/ui/patterns/DetailItem.svelte';
	import DetailList from '#lib/ui/patterns/DetailList.svelte';
	import JsonField from '#lib/ui/patterns/JsonField.svelte';
	import RowStack from '#lib/ui/patterns/RowStack.svelte';
	import SelectRow from '#lib/ui/patterns/SelectRow.svelte';
	import TextRow from '#lib/ui/patterns/TextRow.svelte';
	import ToggleRow from '#lib/ui/patterns/ToggleRow.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import { ruleRefusal } from './role-rule-model';

	/**
	 * The saved rules that are on, run against a sample person: which match, and what they would
	 * give. Nothing is given. The server runs the same rules as at account creation.
	 */
	interface Props {
		client: Pick<RoleRulesClient, 'evaluate'>;
		rules: readonly RoleRule[];
		providers: readonly { id: string; name: string }[] | null;
		roleName: (id: string) => string;
	}

	let { client, rules, providers, roleName }: Props = $props();

	let email = $state('');
	let verified = $state(true);
	let provider = $state('');
	let claims = $state('{\n  "groups": []\n}');
	let parsed = $state<unknown>();
	let busy = $state(false);
	let failure = $state('');
	let claimsProblem = $state('');
	let outcome = $state<RoleRuleOutcome | null>(null);

	async function run() {
		failure = '';
		claimsProblem = '';
		outcome = null;
		const text = claims.trim();
		if (text && (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))) {
			claimsProblem = t('rr.try.claimsObject');
			return;
		}
		const extra = text ? (parsed as Record<string, unknown>) : {};
		const address = email.trim();
		busy = true;
		try {
			outcome = await client.evaluate({
				...(address ? { email: address } : {}),
				email_verified: verified,
				...(provider.trim() ? { provider_id: provider.trim() } : {}),
				// What a provider sends includes the address itself.
				idp_claims: {
					...(address ? { email: address, email_verified: verified } : {}),
					...extra
				},
				user_type: 'end_user'
			});
		} catch (error) {
			failure = ruleRefusal(error, t);
		} finally {
			busy = false;
		}
	}

	const ruleName = (id: string) => rules.find((rule) => rule.id === id)?.name ?? id;
	const list = (items: readonly string[]) =>
		items.length ? items.join(t('cond.listSep')) : t('rr.try.none');
</script>

<Card title={t('rr.try.title')} description={t('rr.try.desc')}>
	<RowStack>
		<TextRow label={t('rr.try.email')} type="email" bind:value={email} />
		<ToggleRow
			label={t('rr.try.verified')}
			description={t('rr.try.verifiedDesc')}
			bind:checked={verified}
		/>
		{#if providers && providers.length > 0}
			<SelectRow
				label={t('rr.try.provider')}
				placeholder
				options={providers.map((entry) => ({ value: entry.id, label: entry.name }))}
				bind:value={provider}
			/>
		{:else}
			<TextRow label={t('rr.try.provider')} bind:value={provider} />
		{/if}
		<JsonField label={t('rr.try.claims')} rows={5} bind:value={claims} bind:parsed />
		{#if claimsProblem}
			<Callout tone="danger" live>{claimsProblem}</Callout>
		{/if}
		<div>
			<Button variant="primary" loading={busy} onclick={run}>{t('rr.try.run')}</Button>
		</div>
		{#if failure}
			<Callout tone="danger" title={t('rr.try.failed')} live>{failure}</Callout>
		{/if}
		{#if outcome}
			{#if outcome.denied}
				<Callout tone="danger" title={t('rr.try.denied')} live>
					{outcome.deny_description}
				</Callout>
			{:else if outcome.matched_rules.length === 0}
				<Callout icon="info" live>{t('rr.try.noMatch')}</Callout>
			{/if}
			{#if outcome.matched_rules.length > 0}
				<div aria-live="polite">
					<DetailList>
						<DetailItem label={t('rr.try.matched')}>
							{list(outcome.matched_rules.map(ruleName))}
						</DetailItem>
						{#if !outcome.denied}
							<DetailItem label={t('rr.try.roles')}>
								{list(outcome.roles.map((role) => roleName(role.role_id)))}
							</DetailItem>
							<DetailItem label={t('rr.try.groups')}>{list(outcome.groups)}</DetailItem>
						{/if}
					</DetailList>
				</div>
			{/if}
		{/if}
	</RowStack>
</Card>

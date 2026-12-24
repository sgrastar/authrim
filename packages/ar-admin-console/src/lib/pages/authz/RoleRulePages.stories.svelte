<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, fn, userEvent, waitFor, within } from 'storybook/test';
	import { authzAccess } from '#lib/access/access.js';
	import { persona } from '#lib/access/personas.js';
	import { createFakeAuthz } from '#lib/api/fake/end-user-authz-fake.js';
	import {
		createFakeExternalProviders,
		FAKE_EXTERNAL_PROVIDERS
	} from '#lib/api/fake/external-providers-fake.js';
	import { createFakeRoleRules, sampleRule } from '#lib/api/fake/role-assignment-rules-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { waitForSettledToasts } from '#lib/ui/stories/toast-settled.js';
	import Toaster from '#lib/ui/toast/Toaster.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import RoleRuleListPage from './RoleRuleListPage.svelte';
	import RoleRulePage from './RoleRulePage.svelte';

	const { Story } = defineMeta({
		title: 'Pages/Access/Assignment rules',
		component: RoleRuleListPage,
		tags: ['autodocs'],
		parameters: {
			layout: 'fullscreen',
			docs: {
				description: {
					component:
						'Access → Assignment rules (`/admin/access/role-rules`, `/api/admin/role-assignment-rules`): rules that give an **end-user** role when an account is first created by signing in through an external provider (just-in-time provisioning); they are not run at later sign-ins or at token issuance. The condition is built with ConditionBuilder from what the server compares (email domain, verified flag, provider, claims); a condition it cannot draw, joining groups and refusing the sign-up are shown and kept. Reading needs `admin:roles:read`, changing and trying `admin:roles:write`.'
				}
			}
		}
	});

	const tenant = authzAccess(persona('tenant').access);
	const readOnly = { ...tenant, rolesWrite: false };
	const providers = async () =>
		(await createFakeExternalProviders({ providers: FAKE_EXTERNAL_PROVIDERS }).list()) as {
			id: string;
			name: string;
		}[];
	const onopen = fn();
	const oncreated = fn();
	const ondeleted = fn();
	const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const body = (element: HTMLElement) => within(element.ownerDocument.body);

	const rolesClient = () => createFakeAuthz().roles;
	const groupsClient = () => createFakeAuthz().groups;
	/** Shared with the play function, which changes the rule as another admin would. */
	let shared = createFakeRoleRules();
</script>

{#snippet list(client: ReturnType<typeof createFakeRoleRules>, access: typeof tenant)}
	<RoleRuleListPage {client} roles={rolesClient()} {providers} {access} newHref="#new" {onopen} />
	<Toaster />
{/snippet}

{#snippet editor(ruleId: string, access: typeof tenant, client = createFakeRoleRules())}
	<RoleRulePage
		{client}
		roles={rolesClient()}
		groups={groupsClient()}
		{providers}
		{ruleId}
		{access}
		zone="utc"
		listHref="#list"
		{oncreated}
		{ondeleted}
	/>
	<Toaster />
{/snippet}

<Story
	name="List"
	beforeEach={() => toast.dismissAll()}
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText('Company staff are editors');
		await canvas.findByText(t('rr.condition.hidden'));
		await expect(canvas.getByRole('link', { name: t('rr.create') })).toBeVisible();
		const off = canvas.getByRole('switch', {
			name: t('rr.list.toggle', { name: 'Former contractors (off)' })
		});
		await expect(off).toHaveAttribute('aria-checked', 'false');
		await userEvent.click(off);
		await waitFor(() => expect(off).toHaveAttribute('aria-checked', 'true'));
		await waitForSettledToasts();
	}}
>
	{#snippet template()}
		{@render list(createFakeRoleRules(), tenant)}
	{/snippet}
</Story>

<Story
	name="Try it"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText('Company staff are editors');
		await userEvent.type(canvas.getByLabelText(t('rr.try.email')), 'taro@example.com');
		await userEvent.click(canvas.getByRole('button', { name: t('rr.try.run') }));
		await canvas.findByText(t('rr.try.matched'));
		await expect(canvas.getAllByText('editor').length).toBeGreaterThan(0);
	}}
>
	{#snippet template()}
		{@render list(createFakeRoleRules(), tenant)}
	{/snippet}
</Story>

<Story name="Empty">
	{#snippet template()}
		{@render list(createFakeRoleRules({ rules: [] }), tenant)}
	{/snippet}
</Story>

<Story name="Loading">
	{#snippet template()}
		{@render list(createFakeRoleRules({ delay: 60_000 }), tenant)}
	{/snippet}
</Story>

<Story name="Failed">
	{#snippet template()}
		{@render list(createFakeRoleRules({ failOn: { list: 500 } }), tenant)}
	{/snippet}
</Story>

<Story name="No access">
	{#snippet template()}
		{@render list(createFakeRoleRules({ failOn: { list: 403 } }), tenant)}
	{/snippet}
</Story>

<Story
	name="Read only"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText('Company staff are editors');
		await expect(canvas.queryByRole('link', { name: t('rr.create') })).toBeNull();
		await expect(canvas.queryByRole('button', { name: t('rr.try.run') })).toBeNull();
	}}
>
	{#snippet template()}
		{@render list(createFakeRoleRules(), readOnly)}
	{/snippet}
</Story>

<Story
	name="Rule"
	beforeEach={() => toast.dismissAll()}
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const name = await canvas.findByRole('textbox', { name: new RegExp(t('rr.edit.name')) });
		await userEvent.type(name, ' (2)');
		await userEvent.click(await canvas.findByRole('button', { name: t('common.save') }));
		await canvas.findByRole('heading', { name: 'Company staff are editors (2)' });
		await waitForSettledToasts();
	}}
>
	{#snippet template()}
		{@render editor('rar_company', tenant)}
	{/snippet}
</Story>

<!-- Another admin adds a refusal while the rule is open: saving stops, and reloading shows it. -->
<Story
	name="Rule changed elsewhere"
	beforeEach={() => {
		toast.dismissAll();
		shared = createFakeRoleRules();
	}}
	play={async ({ canvas, userEvent }) => {
		const field = { name: new RegExp(t('rr.edit.name')) };
		await userEvent.type(await canvas.findByRole('textbox', field), ' (2)');
		const { actions } = await shared.get('rar_company');
		await shared.update('rar_company', { actions: [...actions, { type: 'deny' }] });
		await userEvent.click(await canvas.findByRole('button', { name: t('common.save') }));
		await canvas.findByText(t('rr.error.changed'));
		await expect((await shared.get('rar_company')).name).toBe('Company staff are editors');

		await userEvent.click(canvas.getByRole('button', { name: t('rr.edit.reload') }));
		await canvas.findByText(t('rr.others.deny'));
		await expect(canvas.getByRole('textbox', field)).toHaveValue('Company staff are editors');
		await expect(canvas.queryByText(t('rr.error.changed'))).toBeNull();
	}}
>
	{#snippet template()}
		{@render editor('rar_company', tenant, shared)}
	{/snippet}
</Story>

<!-- "Contains" on a list claim warns that a claim sent as one text matches by a part of it. -->
<Story
	name="Rule comparing a list claim"
	play={async ({ canvas, canvasElement, userEvent }) => {
		await canvas.findByDisplayValue('taro@example.com');
		await expect(canvas.queryByText(t('rr.condition.listContains'))).toBeNull();

		await userEvent.click(canvas.getByRole('button', { name: t('cond.addRule') }));
		await userEvent.click(
			await body(canvasElement).findByRole('option', {
				name: t('rr.field.claim', { path: 'groups' })
			})
		);
		await expect(await canvas.findByText(t('rr.condition.listContains'))).toBeVisible();
	}}
>
	{#snippet template()}
		{@render editor(
			'rar_email',
			tenant,
			createFakeRoleRules({
				rules: [
					sampleRule('rar_email', {
						condition: {
							field: 'idp_claim',
							claim_path: 'email',
							operator: 'eq',
							value: 'taro@example.com'
						}
					})
				]
			})
		)}
	{/snippet}
</Story>

<Story name="Rule with a group join">
	{#snippet template()}
		{@render editor('rar_finance', tenant)}
	{/snippet}
</Story>

<Story name="Rule with a condition it cannot draw">
	{#snippet template()}
		{@render editor('rar_old', tenant)}
	{/snippet}
</Story>

<Story name="Rule read only">
	{#snippet template()}
		{@render editor('rar_company', readOnly)}
	{/snippet}
</Story>

<Story name="Rule not found">
	{#snippet template()}
		{@render editor('rar_missing', tenant)}
	{/snippet}
</Story>

<Story
	name="New rule"
	beforeEach={() => {
		toast.dismissAll();
		oncreated.mockClear();
	}}
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const name = await canvas.findByRole('textbox', { name: new RegExp(t('rr.edit.name')) });
		await userEvent.type(name, 'Partners');
		// Saving with nothing decided says what is missing.
		await userEvent.click(await canvas.findByRole('button', { name: t('common.save') }));
		await canvas.findByText(t('rr.condition.empty'));
		await expect(canvas.getByText(t('rr.roles.required'))).toBeVisible();
		await expect(oncreated).not.toHaveBeenCalled();

		await userEvent.click(canvas.getByRole('button', { name: t('cond.addRule') }));
		await userEvent.click(
			await body(canvasElement).findByRole('option', { name: t('rr.field.emailDomain') })
		);
		await userEvent.type(
			await canvas.findByRole('textbox', { name: new RegExp(t('cond.value')) }),
			'partner.example.org'
		);
		const picker = canvas.getByRole('combobox', {
			name: new RegExp(`^${escape(t('rr.roles.label'))}`)
		});
		await userEvent.click(picker);
		await userEvent.type(picker, 'edit');
		await userEvent.click(await body(canvasElement).findByRole('option', { name: /editor/ }));
		await userEvent.click(canvas.getByRole('button', { name: t('common.save') }));
		await waitFor(() => expect(oncreated).toHaveBeenCalledWith('rar_new1'));
		await waitForSettledToasts();
	}}
>
	{#snippet template()}
		{@render editor('new', tenant)}
	{/snippet}
</Story>

<Story
	name="Delete"
	beforeEach={() => {
		toast.dismissAll();
		ondeleted.mockClear();
	}}
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await userEvent.click(await canvas.findByRole('button', { name: t('rr.delete.action') }));
		const dialog = await body(canvasElement).findByRole('dialog');
		await userEvent.click(within(dialog).getByRole('button', { name: t('rr.delete.action') }));
		await waitFor(() => expect(ondeleted).toHaveBeenCalled());
		await waitForSettledToasts();
	}}
>
	{#snippet template()}
		{@render editor('rar_company', tenant)}
	{/snippet}
</Story>

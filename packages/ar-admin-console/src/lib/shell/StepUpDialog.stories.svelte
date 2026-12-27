<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, fn, userEvent, waitFor, within } from 'storybook/test';
	import { createFakeStepUp } from '#lib/api/fake/step-up-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import StepUpDialog from './StepUpDialog.svelte';

	const { Story } = defineMeta({
		title: 'Shell/Step-up dialog',
		component: StepUpDialog,
		tags: ['autodocs'],
		parameters: {
			docs: {
				description: {
					component:
						'Asks the admin before a step-up: the operation’s level (identity verification, strong identity verification or two-person approval) and the checks it takes. Mounted once by the console; every operation run through `withStepUp` asks here, from the tenant’s requirements (`/api/admin/me/step-up/requirements` and `stepUpFactorsNeeded()`) when the operation is named, else from the refusal. Declining runs neither the checks nor the operation. For two-person approval it goes on to ask another admin and to wait for the answer (`StepUpApprovalDialog`).'
				}
			}
		}
	});

	const onanswer = fn();
	const ran = fn();
	const trust = (approval: Parameters<typeof createFakeStepUp>[0]) => {
		const stepUp = createFakeStepUp({ levels: { 'client.trust.activate': 'L3' }, ...approval });
		return () =>
			void stepUp
				.run('client.trust.activate', async () => ran())
				// Leaving the wait declines the operation, which a page reports.
				.catch(() => undefined);
	};
</script>

<Story
	name="L1: a passkey"
	play={async ({ canvasElement }) => {
		const dialog = within(canvasElement.ownerDocument.body).getByRole('dialog');
		await waitFor(() => expect(dialog).toBeVisible());
		await expect(dialog).toHaveTextContent(t('stepUp.level.L1'));
		await userEvent.click(within(dialog).getByRole('button', { name: t('stepUp.confirm') }));
		await expect(onanswer).toHaveBeenCalledWith(true);
	}}
>
	{#snippet template()}
		<StepUpDialog request={{ level: 'L1', factors: ['passkey'] }} {onanswer} />
	{/snippet}
</Story>

<Story name="L2: a passkey and a security key">
	{#snippet template()}
		<StepUpDialog request={{ level: 'L2', factors: ['passkey', 'second_factor'] }} />
	{/snippet}
</Story>

<Story
	name="Register a second factor first"
	play={async ({ canvasElement }) => {
		const dialog = within(canvasElement.ownerDocument.body).getByRole('dialog');
		await waitFor(() => expect(dialog).toBeVisible());
		await expect(dialog).toHaveTextContent(t('stepUp.second_factor_missing.body'));
		await expect(within(dialog).queryByRole('button', { name: t('stepUp.confirm') })).toBeNull();
	}}
>
	{#snippet template()}
		<StepUpDialog
			request={{
				level: 'L2',
				factors: ['passkey', 'second_factor'],
				blocked: 'second_factor_missing'
			}}
		/>
	{/snippet}
</Story>

<Story name="L3: another admin is asked next">
	{#snippet template()}
		<StepUpDialog request={{ level: 'L3', factors: ['passkey', 'second_factor'] }} />
	{/snippet}
</Story>

<Story name="L3: approved, checks again">
	{#snippet template()}
		<StepUpDialog request={{ level: 'L3', factors: ['second_factor'], approved: true }} />
	{/snippet}
</Story>

<!-- The whole flow: own checks, the request, the wait, then the operation runs. -->
<Story
	name="L3: request, wait, approved"
	beforeEach={() => ran.mockClear()}
	play={async ({ canvas, canvasElement }) => {
		const body = within(canvasElement.ownerDocument.body);
		await userEvent.click(canvas.getByRole('button', { name: 'Trust the app' }));
		await userEvent.click(await body.findByRole('button', { name: t('stepUp.confirm') }));
		await userEvent.click(
			await body.findByRole('button', { name: t('stepUp.approval.ask.submit') })
		);
		await waitFor(() => expect(ran).toHaveBeenCalledOnce(), { timeout: 3000 });
	}}
>
	{#snippet template()}
		<button type="button" onclick={trust({})}>Trust the app</button>
		<StepUpDialog />
	{/snippet}
</Story>

<!-- Left while waiting: run again, the same request is shown. -->
<Story
	name="L3: leave and come back"
	beforeEach={() => ran.mockClear()}
	play={async ({ canvas, canvasElement }) => {
		const body = within(canvasElement.ownerDocument.body);
		const run = canvas.getByRole('button', { name: 'Trust the app' });
		await userEvent.click(run);
		await userEvent.click(await body.findByRole('button', { name: t('stepUp.confirm') }));
		await userEvent.click(
			await body.findByRole('button', { name: t('stepUp.approval.ask.submit') })
		);
		await userEvent.click(
			await body.findByRole('button', { name: t('stepUp.approval.waiting.leave') })
		);
		await userEvent.click(run);
		await expect(
			await body.findByRole('heading', { name: t('stepUp.approval.waiting.title') })
		).toBeVisible();
		await expect(ran).not.toHaveBeenCalled();
	}}
>
	{#snippet template()}
		<button type="button" onclick={trust({ approval: { outcome: 'pending' } })}>
			Trust the app
		</button>
		<StepUpDialog />
	{/snippet}
</Story>

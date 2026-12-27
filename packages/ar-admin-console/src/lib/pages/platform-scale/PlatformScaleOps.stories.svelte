<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, userEvent, within } from 'storybook/test';
	import { fakePlatformCapacity } from '#lib/api/fake/platform-capacity-fake.js';
	import { fakePlatformReplication } from '#lib/api/fake/platform-replication-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import CapacityCard from './CapacityCard.svelte';
	import ReadReplicationCard from './ReadReplicationCard.svelte';

	const { Story } = defineMeta({
		title: 'Pages/Platform/Scale operations',
		component: ReadReplicationCard,
		tags: ['autodocs'],
		parameters: {
			docs: {
				description: {
					component:
						'Cards of Platform → Infrastructure → Scale for the whole environment: D1 read replication (`/api/admin/platform/read-replication`) and adding D1 databases (`/api/admin/platform/control-plane/capacity/*`). Each change is confirmed first.'
				}
			}
		}
	});

	const tenants = [
		{ id: 'default', name: 'Default' },
		{ id: 'acme', name: 'Acme' }
	];

	const page = (canvasElement: HTMLElement) => ({
		canvas: within(canvasElement),
		body: within(canvasElement.ownerDocument.body)
	});

	async function preview(canvasElement: HTMLElement) {
		const { canvas } = page(canvasElement);
		await userEvent.click(canvas.getByRole('button', { name: t('pso.capacity.preview') }));
		return canvas;
	}

	async function add(canvasElement: HTMLElement) {
		const canvas = await preview(canvasElement);
		const { body } = page(canvasElement);
		await canvas.findByText('DB_CORE_APAC_2');
		await userEvent.click(canvas.getByRole('button', { name: t('pso.capacity.add') }));
		const dialog = await body.findByRole('dialog');
		await userEvent.click(within(dialog).getByRole('button', { name: t('pso.capacity.add') }));
		return canvas;
	}
</script>

<Story
	name="Replication off"
	play={async ({ canvasElement }) => {
		const { canvas, body } = page(canvasElement);
		await canvas.findByText(t('pso.replication.off'));
		const toggle = canvas.getByRole('switch', { name: t('pso.replication.toggle') });
		await userEvent.click(toggle);
		const dialog = await body.findByRole('dialog');
		await expect(toggle).toHaveAttribute('aria-checked', 'false');
		await userEvent.click(
			within(dialog).getByRole('button', { name: t('pso.replication.enable.confirm') })
		);
		await canvas.findByText(t('pso.replication.updating'));
		await expect(toggle).toBeDisabled();
	}}
>
	{#snippet template()}
		<ReadReplicationCard client={fakePlatformReplication()} write />
	{/snippet}
</Story>

<Story
	name="Replication on"
	play={async ({ canvasElement }) => {
		const { canvas } = page(canvasElement);
		await canvas.findByText(t('pso.replication.on'));
		await expect(canvas.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
	}}
>
	{#snippet template()}
		<ReadReplicationCard
			client={fakePlatformReplication({
				status: { desiredEnabled: true, state: 'on', targetCount: 4, convergedTargetCount: 4 }
			})}
			write
		/>
	{/snippet}
</Story>

<Story
	name="Replication updating"
	play={async ({ canvasElement }) => {
		const { canvas } = page(canvasElement);
		await canvas.findByText(t('pso.replication.updating'));
		await expect(canvas.getByRole('switch')).toBeDisabled();
	}}
>
	{#snippet template()}
		<ReadReplicationCard
			client={fakePlatformReplication({
				status: {
					desiredEnabled: true,
					state: 'updating',
					targetCount: 4,
					convergedTargetCount: 1
				}
			})}
			write
		/>
	{/snippet}
</Story>

<Story
	name="Replication attention required"
	play={async ({ canvasElement }) => {
		const { canvas, body } = page(canvasElement);
		await userEvent.click(await canvas.findByRole('button', { name: t('pso.replication.retry') }));
		const dialog = await body.findByRole('dialog');
		await expect(within(dialog).getByText(t('pso.replication.retry.body'))).toBeVisible();
	}}
>
	{#snippet template()}
		<ReadReplicationCard
			client={fakePlatformReplication({
				status: {
					desiredEnabled: true,
					state: 'attention_required',
					targetCount: 4,
					convergedTargetCount: 3
				}
			})}
			write
		/>
	{/snippet}
</Story>

<Story
	name="Replication forbidden"
	play={async ({ canvasElement }) => {
		const { canvas } = page(canvasElement);
		await new Promise((resolve) => setTimeout(resolve, 50));
		await expect(canvas.queryByText(t('pso.replication.title'))).toBeNull();
	}}
>
	{#snippet template()}
		<ReadReplicationCard client={fakePlatformReplication({ failOn: { status: 403 } })} write />
	{/snippet}
</Story>

<Story
	name="Replication update failed"
	play={async ({ canvasElement }) => {
		const { canvas, body } = page(canvasElement);
		await userEvent.click(await canvas.findByRole('switch'));
		const dialog = await body.findByRole('dialog');
		await userEvent.click(
			within(dialog).getByRole('button', { name: t('pso.replication.enable.confirm') })
		);
		await canvas.findByText(t('pso.replication.err.update'));
	}}
>
	{#snippet template()}
		<ReadReplicationCard client={fakePlatformReplication({ failOn: { setEnabled: 503 } })} write />
	{/snippet}
</Story>

<Story
	name="Capacity initial"
	play={async ({ canvasElement }) => {
		const { canvas } = page(canvasElement);
		await expect(canvas.getByRole('button', { name: t('pso.capacity.add') })).toBeDisabled();
	}}
>
	{#snippet template()}
		<CapacityCard client={fakePlatformCapacity()} write {tenants} />
	{/snippet}
</Story>

<Story
	name="Capacity preview"
	play={async ({ canvasElement }) => {
		const canvas = await preview(canvasElement);
		await canvas.findByText('DB_CORE_APAC_2');
		await expect(canvas.getByRole('button', { name: t('pso.capacity.add') })).toBeEnabled();
		await userEvent.click(canvas.getByRole('radio', { name: t('pso.capacity.scope.tenant') }));
		await expect(canvas.queryByText('DB_CORE_APAC_2')).toBeNull();
		await expect(canvas.getByRole('button', { name: t('pso.capacity.add') })).toBeDisabled();
	}}
>
	{#snippet template()}
		<CapacityCard client={fakePlatformCapacity()} write {tenants} />
	{/snippet}
</Story>

<Story
	name="Capacity unavailable"
	play={async ({ canvasElement }) => {
		const canvas = await preview(canvasElement);
		await canvas.findByText(t('pso.capacity.unavailable'));
		await expect(canvas.getByRole('button', { name: t('pso.capacity.add') })).toBeDisabled();
	}}
>
	{#snippet template()}
		<CapacityCard
			client={fakePlatformCapacity({
				preview: {
					available: false,
					capacityUnitsAdded: 0,
					d1DatabasesAdded: 0,
					targets: []
				}
			})}
			write
			{tenants}
		/>
	{/snippet}
</Story>

<Story
	name="Capacity no change"
	play={async ({ canvasElement }) => {
		const canvas = await preview(canvasElement);
		await canvas.findByText(t('pso.capacity.noChange'));
		await expect(canvas.getByRole('button', { name: t('pso.capacity.add') })).toBeDisabled();
	}}
>
	{#snippet template()}
		<CapacityCard
			client={fakePlatformCapacity({
				preview: { capacityUnitsAdded: 0, d1DatabasesAdded: 0, targets: [] }
			})}
			write
			{tenants}
		/>
	{/snippet}
</Story>

<Story
	name="Capacity requested"
	play={async ({ canvasElement }) => {
		const canvas = await add(canvasElement);
		await canvas.findByText(t('pso.capacity.requested'));
		await canvas.findByText('capacity-core-2');
	}}
>
	{#snippet template()}
		<CapacityCard client={fakePlatformCapacity()} write {tenants} />
	{/snippet}
</Story>

<Story
	name="Capacity request failed"
	play={async ({ canvasElement }) => {
		const canvas = await add(canvasElement);
		await canvas.findByText(t('pso.capacity.err.request'));
	}}
>
	{#snippet template()}
		<CapacityCard client={fakePlatformCapacity({ failOn: { request: 503 } })} write {tenants} />
	{/snippet}
</Story>

<Story
	name="Capacity read only"
	play={async ({ canvasElement }) => {
		const canvas = await preview(canvasElement);
		await canvas.findByText('DB_CORE_APAC_2');
		await expect(canvas.queryByRole('button', { name: t('pso.capacity.add') })).toBeNull();
	}}
>
	{#snippet template()}
		<CapacityCard client={fakePlatformCapacity()} write={false} {tenants} />
	{/snippet}
</Story>

<script module lang="ts">
	import { defineMeta } from '@storybook/addon-svelte-csf';
	import { expect, userEvent, waitFor, within } from 'storybook/test';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { localized } from '../stories/sample';
	import TagInput from './TagInput.svelte';

	const { Story } = defineMeta({
		title: 'Patterns/Tag input',
		component: TagInput,
		tags: ['autodocs'],
		parameters: {
			docs: {
				description: {
					component:
						'A multi-select whose choices become removable chips inside the field. The ▾ (or typing, or ↓) opens the list of values below; choosing one adds a chip, choosing it again takes it back. Several chips in one field mean “any of them”; separate fields combine (“and”). For filters over a known set of values (event, result, severity). Keyboard: type to narrow; ↑/↓ move; Enter or comma adds the highlighted value (the first match if none is highlighted); Backspace in the empty box removes the last chip; Esc closes the list. × on a chip removes it; the × at the end clears all. Use `changed` to mark an edit that is not applied yet.'
				}
			}
		}
	});

	const label = () => localized(['結果', 'Result', 'Ergebnis', 'النتيجة']);
	const all = () => localized(['すべての結果', 'All results', 'Alle Ergebnisse', 'كل النتائج']);
	const options = () => [
		{ value: 'success', label: localized(['成功', 'Success', 'Erfolg', 'نجاح']) },
		{ value: 'failure', label: localized(['失敗', 'Failure', 'Fehler', 'فشل']) },
		{ value: 'partial', label: localized(['一部成功', 'Partial', 'Teilweise', 'جزئي']) }
	];
</script>

<Story
	name="Pick from the list"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const box = canvas.getByRole('combobox', { name: label() });
		await userEvent.click(
			canvas.getByRole('button', { name: t('tag.toggle', { label: label() }) })
		);
		await expect(box).toHaveAttribute('aria-expanded', 'true');
		await userEvent.click(await canvas.findByRole('option', { name: options()[1].label }));
		await expect(
			canvas.getByRole('button', { name: t('tag.remove', { name: options()[1].label }) })
		).toBeInTheDocument();
		// The list stays open for the next choice; a chosen value is marked selected.
		await userEvent.click(canvas.getByRole('option', { name: options()[2].label }));
		await expect(canvas.getByRole('option', { name: options()[2].label })).toHaveAttribute(
			'aria-selected',
			'true'
		);
		// Choosing again takes it back.
		await userEvent.click(canvas.getByRole('option', { name: options()[2].label }));
		await expect(
			canvas.queryByRole('button', { name: t('tag.remove', { name: options()[2].label }) })
		).toBeNull();
		await userEvent.click(canvas.getByRole('button', { name: t('tag.clear', { label: label() }) }));
		await expect(
			canvas.queryByRole('button', { name: t('tag.remove', { name: options()[1].label }) })
		).toBeNull();
	}}
>
	{#snippet template()}
		<div style="max-width:420px;min-height:220px">
			<TagInput label={label()} placeholder={all()} options={options()} />
		</div>
	{/snippet}
</Story>

<Story
	name="Keyboard"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const box = canvas.getByRole('combobox', { name: label() });
		await userEvent.click(box);
		// Typing narrows by label or value.
		await userEvent.type(box, 'success');
		await userEvent.keyboard('{Enter}');
		await expect(
			canvas.getByRole('button', { name: t('tag.remove', { name: options()[0].label }) })
		).toBeInTheDocument();
		// Backspace in the empty box takes the last chip back.
		await userEvent.keyboard('{Backspace}');
		await waitFor(() =>
			expect(
				canvas.queryByRole('button', { name: t('tag.remove', { name: options()[0].label }) })
			).toBeNull()
		);
		// A comma adds the first match too; Esc closes the list.
		await userEvent.type(box, 'fail,');
		await expect(
			canvas.getByRole('button', { name: t('tag.remove', { name: options()[1].label }) })
		).toBeInTheDocument();
		await userEvent.keyboard('{Escape}');
		await expect(box).toHaveAttribute('aria-expanded', 'false');
	}}
>
	{#snippet template()}
		<div style="max-width:420px;min-height:220px">
			<TagInput label={label()} placeholder={all()} options={options()} size="sm" />
		</div>
	{/snippet}
</Story>

<Story name="Chosen at the start, marked changed">
	{#snippet template()}
		<div style="max-width:420px;min-height:220px">
			<TagInput
				label={label()}
				options={options()}
				value={['success', 'failure']}
				size="sm"
				changed
			/>
		</div>
	{/snippet}
</Story>

<Story name="Disabled">
	{#snippet template()}
		<div style="max-width:420px">
			<TagInput label={label()} options={options()} value={['partial']} disabled />
		</div>
	{/snippet}
</Story>

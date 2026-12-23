<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, fn, within } from 'storybook/test';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { saveSubject } from '#lib/ui/save/save-subject.js';
	import SaveBar from './SaveBar.svelte';

	const { Story } = defineMeta({
		title: 'Patterns/Save bar',
		component: SaveBar,
		tags: ['autodocs'],
		args: {
			subject: saveSubject('Session profile', 'Default'),
			dirty: true,
			saving: false,
			onsave: fn(),
			ondiscard: fn()
		},
		parameters: {
			docs: {
				description: {
					component:
						'Rises from the bottom of the viewport as soon as there are unsaved changes, its outline glowing softly while there is something to save, and sinks back once they are saved or discarded; it sticks to the bottom while the page scrolls, so long forms can always be saved or discarded. Its heading names what is saved (`saveSubject`): the feature and, where the thing edited has a name, that name — on one line where they fit, the name on its own line (two at most) where they do not. Pages do not place it themselves — SaveScope does (see Patterns / Save scope).'
				}
			}
		}
	});
</script>

<Story
	name="Unsaved changes"
	play={async ({ canvasElement }) => {
		// There is something to save: the card's outline glows; Save itself holds still.
		const save = within(canvasElement).getByRole('button', { name: t('common.save') });
		await expect(save).not.toHaveClass('btn--attention');
		await expect(canvasElement.querySelector('.save-bar__card')).toHaveClass('is-glowing');
		// The bar says what Save saves: the feature, and under it the name of the thing edited.
		await expect(within(canvasElement).getByText('Session profile')).toBeVisible();
		await expect(
			within(canvasElement).getByText(
				t('common.saveOf', { subject: t('common.saveName', { name: 'Default' }) })
			)
		).toBeVisible();
	}}
/>

<!-- A page with one set of settings and nothing to name: the feature alone, on one line. -->
<Story
	name="Settings with no name of their own"
	args={{ subject: saveSubject('Login UI') }}
	play={async ({ canvasElement }) => {
		await expect(
			within(canvasElement).getByText(t('common.saveOf', { subject: 'Login UI' }))
		).toBeVisible();
	}}
/>

<!-- A long name runs to a second line and is cut after it; the buttons keep their place. -->
<Story
	name="A long name"
	args={{
		subject: saveSubject(
			'Authentication method profile',
			'Employees and contractors signing in from managed devices outside the office network, including partner staff on shared kiosks and anyone using a personal phone'
		)
	}}
	play={async ({ canvasElement }) => {
		await expect(
			within(canvasElement).getByRole('button', { name: t('common.save') })
		).toBeVisible();
	}}
/>

<Story
	name="Saving"
	args={{ saving: true }}
	play={async ({ canvasElement }) => {
		// Running: nothing to press, so nothing to draw the eye to.
		const save = within(canvasElement).getByRole('button', { name: t('common.saving') });
		await expect(save).toBeVisible();
		await expect(canvasElement.querySelector('.save-bar__card')).not.toHaveClass('is-glowing');
	}}
/>

<Story
	name="A field cannot be saved"
	args={{ invalid: true }}
	play={async ({ canvasElement }) => {
		// The bar is asking for a fix first: it does not glow.
		const save = within(canvasElement).getByRole('button', { name: t('common.save') });
		await expect(save).toBeVisible();
		await expect(canvasElement.querySelector('.save-bar__card')).not.toHaveClass('is-glowing');
	}}
/>

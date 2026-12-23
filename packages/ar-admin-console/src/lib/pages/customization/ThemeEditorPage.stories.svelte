<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, fireEvent, fn, userEvent, waitFor, within } from 'storybook/test';
	import { createFakeLoginUiThemes } from '#lib/api/fake/login-ui-themes-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import ThemeEditorPage from './ThemeEditorPage.svelte';
	import { draftToValues, valuesToDraft } from './theme-values';
	import { newThemeDraft } from './theme-draft';

	const { Story } = defineMeta({
		title: 'Pages/Customization/Theme page',
		component: ThemeEditorPage,
		tags: ['autodocs'],
		parameters: {
			layout: 'fullscreen',
			docs: {
				description: {
					component:
						'A theme’s page (`…/branding/new`, `…/branding/<id>`). The console’s header carries the way back to the list, an editable theme name, and whether it is applied with the switch that applies it (after a confirmation). The name is edited in place with Done and Cancel; the theme editor fills the rest. Changes are confirmed with the save bar, which a new theme shows from the start; images chosen in the editor are uploaded on Save. A theme with unsaved changes is not applied: save first, so that what is applied is what was saved. An applied theme’s switch is locked on (applying another theme replaces it); once it is saved again, “Apply the changes” puts the new version on the screens.'
				}
			}
		}
	});

	const oncreated = fn();
	const upload = async (_kind: string, file: File) => URL.createObjectURL(file);
	const saved = {
		id: 'thm_1',
		name: 'Spring campaign',
		values: draftToValues({ ...newThemeDraft(), template: 'split', palette: 'clear-glass' }),
		version: 2,
		created_by: 'admin',
		created_at: Date.UTC(2026, 10, 1),
		updated_at: Date.UTC(2026, 10, 5)
	};
	const colorClient = createFakeLoginUiThemes({ themes: [saved] });
	/** The save bar while there is something to save; null once it has sunk back. */
	const saveBar = (canvas: ReturnType<typeof within>) =>
		canvas.queryByRole('region', { name: t('common.unsaved') });
</script>

<Story
	name="New theme"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const name = await canvas.findByRole('textbox', { name: new RegExp(t('th.page.name')) });
		// Saving without a name asks for one.
		await userEvent.click(canvas.getByRole('button', { name: t('th.page.save') }));
		const shown = await canvas.findByText(t('th.page.nameRequired'));
		await waitFor(() => expect(shown).toBeVisible());
		// The bar asks for the fix too, and holds still until it is made.
		await expect(canvasElement.querySelector('.save-bar__card')).not.toHaveClass('is-glowing');
		await userEvent.type(name, 'Autumn');
		await userEvent.click(canvas.getByRole('button', { name: t('th.page.save') }));
		await waitFor(() => expect(oncreated).toHaveBeenCalledWith('thm_1'));
	}}
>
	{#snippet template()}
		<ThemeEditorPage
			client={createFakeLoginUiThemes()}
			id="new"
			canWrite
			{upload}
			listHref="/admin/customization/branding"
			{oncreated}
		/>
	{/snippet}
</Story>

<Story
	name="New theme, changed while it is saved"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const name = await canvas.findByRole('textbox', { name: new RegExp(t('th.page.name')) });
		await userEvent.type(name, 'Autumn');
		await userEvent.click(canvas.getByRole('button', { name: t('th.page.save') }));
		// Typed while the theme is saved: kept, and not taken for saved.
		await userEvent.type(name, ' sale');
		await waitFor(() => expect(oncreated).toHaveBeenCalled());
		await expect(name).toHaveValue('Autumn sale');
		// Still unsaved: the save bar stays up.
		await waitFor(() => expect(saveBar(canvas)).not.toBeNull());
		await expect(canvas.getByRole('button', { name: t('th.page.save') })).toBeEnabled();
	}}
>
	{#snippet template()}
		<ThemeEditorPage
			client={createFakeLoginUiThemes({ delay: 400 })}
			id="new"
			canWrite
			{upload}
			listHref="/admin/customization/branding"
			{oncreated}
		/>
	{/snippet}
</Story>

<Story
	name="Rename in place"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByRole('heading', { name: 'Spring campaign' });
		const edit = canvas.getByRole('button', { name: t('th.page.editName') });
		await userEvent.click(edit);
		const name = canvas.getByRole('textbox', { name: t('th.page.name') });
		await expect(name).toHaveValue('Spring campaign');
		await expect(name).toHaveFocus();
		await userEvent.clear(name);
		await userEvent.type(name, 'Temporary name');
		await userEvent.click(canvas.getByRole('button', { name: t('common.cancel') }));
		await expect(canvas.getByRole('heading', { name: 'Spring campaign' })).toBeVisible();
		await expect(canvas.getByRole('button', { name: t('th.page.editName') })).toHaveFocus();
		await expect(saveBar(canvas)).toBeNull();
		await userEvent.click(canvas.getByRole('button', { name: t('th.page.editName') }));
		await userEvent.clear(canvas.getByRole('textbox', { name: t('th.page.name') }));
		await userEvent.click(canvas.getByRole('button', { name: t('th.page.nameDone') }));
		await expect(canvas.getByText(t('th.page.nameRequired'))).toBeVisible();
		await userEvent.type(canvas.getByRole('textbox', { name: t('th.page.name') }), 'Late spring');
		await userEvent.click(canvas.getByRole('button', { name: t('th.page.nameDone') }));
		await expect(canvas.getByRole('heading', { name: 'Late spring' })).toBeVisible();
		await expect(canvas.queryByRole('textbox', { name: t('th.page.name') })).toBeNull();
		await userEvent.click(canvas.getByRole('button', { name: t('th.page.save') }));
		await waitFor(() => expect(saveBar(canvas)).toBeNull());
	}}
>
	{#snippet template()}
		<ThemeEditorPage
			client={createFakeLoginUiThemes({ themes: [saved] })}
			id="thm_1"
			canWrite
			{upload}
			listHref="/admin/customization/branding"
			{oncreated}
		/>
	{/snippet}
</Story>

<Story
	name="Bar, brand and topbar control colours survive save"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByRole('heading', { name: 'Spring campaign' });
		await userEvent.click(await canvas.findByRole('tab', { name: t('th.tab.look') }));
		const colors = [
			[t('th.c.brandPanelBackground'), '#090d1e'],
			[t('th.c.themeToggleBackground'), '#111111'],
			[t('th.c.languageSelectBackground'), '#eeeeee'],
			[t('th.c.headerBackground'), '#112233'],
			[t('th.c.headerText'), '#fefefe'],
			[t('th.c.footerBackground'), '#445566'],
			[t('th.c.footerText'), '#eeeeee']
		] as const;
		for (const [label, value] of colors) {
			await userEvent.type(canvas.getByRole('textbox', { name: label }), value);
		}
		fireEvent.input(
			canvas.getByRole('slider', {
				name: t('color.opacity', { name: t('th.c.brandPanelBackground') })
			}),
			{ target: { value: '38' } }
		);
		await userEvent.click(canvas.getByRole('button', { name: t('th.page.save') }));
		await waitFor(() => expect(saveBar(canvas)).toBeNull());
		const light = (await colorClient.get('thm_1')).theme.values;
		await expect(light).toMatchObject({
			'login-ui.brand_panel_background_color': '#090d1e61',
			'login-ui.theme_toggle_background_color': '#111111',
			'login-ui.language_select_background_color': '#eeeeee',
			'login-ui.header_background_color': '#112233',
			'login-ui.header_text_color': '#fefefe',
			'login-ui.footer_background_color': '#445566',
			'login-ui.footer_text_color': '#eeeeee'
		});
		await expect(valuesToDraft(light)).toMatchObject({
			brandPanelBackground: '#090d1e61',
			themeToggleBackground: '#111111',
			languageSelectBackground: '#eeeeee',
			headerBackground: '#112233',
			headerText: '#fefefe',
			footerBackground: '#445566',
			footerText: '#eeeeee'
		});
		await userEvent.click(canvas.getByRole('tab', { name: t('th.mode.dark') }));
		for (const [label, value] of [
			[t('th.c.brandPanelBackground'), '#010203'],
			[t('th.c.themeToggleBackground'), '#f5f5f5'],
			[t('th.c.languageSelectBackground'), '#222222'],
			[t('th.c.headerBackground'), '#0a0b0c'],
			[t('th.c.headerText'), '#fafafa'],
			[t('th.c.footerBackground'), '#141516'],
			[t('th.c.footerText'), '#dedede']
		] as const) {
			await userEvent.type(canvas.getByRole('textbox', { name: label }), value);
		}
		fireEvent.input(
			canvas.getByRole('slider', {
				name: t('color.opacity', { name: t('th.c.brandPanelBackground') })
			}),
			{ target: { value: '50' } }
		);
		await userEvent.click(canvas.getByRole('button', { name: t('th.page.save') }));
		await waitFor(() => expect(saveBar(canvas)).toBeNull());
		const dark = (await colorClient.get('thm_1')).theme.values;
		await expect(JSON.parse(dark['login-ui.dark_colors'] as string)).toMatchObject({
			brand_panel_background: '#01020380',
			theme_toggle_background: '#f5f5f5',
			language_select_background: '#222222',
			header_background: '#0a0b0c',
			header_text: '#fafafa',
			footer_background: '#141516',
			footer_text: '#dedede'
		});
	}}
>
	{#snippet template()}
		<ThemeEditorPage
			client={colorClient}
			id="thm_1"
			canWrite
			{upload}
			listHref="/admin/customization/branding"
			{oncreated}
		/>
	{/snippet}
</Story>

<Story
	name="Applied theme, saved again since"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByRole('heading', { name: 'Spring campaign' });
		await waitFor(() => expect(canvas.getByText(t('th.list.pending'))).toBeVisible());
		// Nothing changed yet: nothing to save.
		await expect(saveBar(canvas)).toBeNull();
		// Applied already: the switch is on and locked, and the newer version is applied by its button.
		const apply = canvas.getByRole('switch', { name: t('th.action.apply') });
		await expect(apply).toBeChecked();
		await expect(apply).toBeDisabled();
		await expect(apply).toHaveAccessibleDescription(t('th.page.appliedNote'));
		await userEvent.click(canvas.getByRole('button', { name: t('th.page.applyChanges') }));
		const dialog = within(await within(canvasElement.ownerDocument.body).findByRole('dialog'));
		await userEvent.click(dialog.getByRole('button', { name: t('th.apply.confirm') }));
		await waitFor(() => expect(canvas.queryByText(t('th.list.pending'))).toBeNull());
		await expect(canvas.queryByRole('button', { name: t('th.page.applyChanges') })).toBeNull();
	}}
>
	{#snippet template()}
		<ThemeEditorPage
			client={createFakeLoginUiThemes({
				themes: [saved],
				active: { theme_id: 'thm_1', version: 1 }
			})}
			id="thm_1"
			canWrite
			{upload}
			listHref="/admin/customization/branding"
			{oncreated}
		/>
	{/snippet}
</Story>

<!-- A saved theme that is not applied: the switch asks, then applies it. -->
<Story
	name="Apply with the switch"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const body = within(canvasElement.ownerDocument.body);
		await canvas.findByRole('heading', { name: 'Spring campaign' });
		await canvas.findByText(t('th.page.notApplied'));
		const apply = canvas.getByRole('switch', { name: t('th.action.apply') });
		await expect(apply).not.toBeChecked();
		// Cancelled: nothing is applied.
		await userEvent.click(apply);
		await userEvent.click(
			within(await body.findByRole('dialog')).getByRole('button', { name: t('common.cancel') })
		);
		await expect(apply).not.toBeChecked();
		await userEvent.click(apply);
		await userEvent.click(
			within(await body.findByRole('dialog')).getByRole('button', { name: t('th.apply.confirm') })
		);
		await waitFor(() => expect(apply).toBeChecked());
		await canvas.findByText(t('th.list.active'));
		await expect(apply).toBeDisabled();
	}}
>
	{#snippet template()}
		<ThemeEditorPage
			client={createFakeLoginUiThemes({ themes: [saved] })}
			id="thm_1"
			canWrite
			{upload}
			listHref="/admin/customization/branding"
			{oncreated}
		/>
	{/snippet}
</Story>

<!-- Unsaved changes: the save bar is up, the switch waits, and Discard puts the saved theme back. -->
<Story
	name="Unsaved changes"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByRole('heading', { name: 'Spring campaign' });
		await expect(saveBar(canvas)).toBeNull();
		await userEvent.click(canvas.getByRole('button', { name: t('th.page.editName') }));
		await userEvent.type(canvas.getByRole('textbox', { name: t('th.page.name') }), ' 2');
		await userEvent.click(canvas.getByRole('button', { name: t('th.page.nameDone') }));
		await waitFor(() => expect(saveBar(canvas)).not.toBeNull());
		const apply = canvas.getByRole('switch', { name: t('th.action.apply') });
		await expect(apply).toBeDisabled();
		await expect(apply).toHaveAccessibleDescription(t('th.page.applyUnsaved'));
		await userEvent.click(canvas.getByRole('button', { name: t('common.discard') }));
		await canvas.findByRole('heading', { name: 'Spring campaign' });
		await waitFor(() => expect(saveBar(canvas)).toBeNull());
	}}
>
	{#snippet template()}
		<ThemeEditorPage
			client={createFakeLoginUiThemes({ themes: [saved] })}
			id="thm_1"
			canWrite
			{upload}
			listHref="/admin/customization/branding"
			{oncreated}
		/>
	{/snippet}
</Story>

<Story name="Not found">
	{#snippet template()}
		<ThemeEditorPage
			client={createFakeLoginUiThemes()}
			id="thm_missing"
			canWrite
			{upload}
			listHref="/admin/customization/branding"
			{oncreated}
		/>
	{/snippet}
</Story>

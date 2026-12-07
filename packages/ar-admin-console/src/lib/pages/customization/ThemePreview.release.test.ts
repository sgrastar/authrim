import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/svelte';
import { i18n, t, tIn } from '#lib/i18n/i18n.svelte.js';
import ThemePreview from './ThemePreview.svelte';
import { newThemeDraft } from './theme-draft';
import type { ScreenPreviewContent } from './screens/screen-preview-content';

beforeEach(() => {
	// jsdom has no ResizeObserver; the preview measures its frame with one.
	vi.stubGlobal(
		'ResizeObserver',
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		}
	);
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

const saved: ScreenPreviewContent = {
	id: 'screen-1',
	label: 'Saved sign-in',
	canvas: 'narrow',
	rows: [],
	settings: {},
	rowSettings: {}
};

function pickRelease(container: HTMLElement) {
	const select = container.querySelector('select') as HTMLSelectElement;
	const option = [...select.options].find((item) => item.textContent === t('th.screen.release'));
	expect(option, 'the release screen is offered').toBeTruthy();
	return fireEvent.change(select, { target: { value: option?.value } });
}

describe('the information-release screen in the theme preview', () => {
	it('is offered beside the saved screens and drawn when chosen', async () => {
		i18n.set('ja');
		const draft = newThemeDraft();
		const { container, getByText } = render(ThemePreview, {
			draft,
			scheme: 'light',
			previews: [saved]
		});
		await pickRelease(container);
		// The mock speaks the language being edited, not the console's.
		expect(getByText(tIn(draft.language, 'th.preview.releaseIdentifier'))).toBeTruthy();
		expect(container.querySelectorAll('.outline__release-row')).toHaveLength(3);
		// The consent screen has no sign-in / sign-up switch, and both of its buttons.
		expect(container.querySelector('.outline__switch')).toBeNull();
		expect(getByText(tIn(draft.language, 'th.preview.deny'))).toBeTruthy();
		expect(getByText(tIn(draft.language, 'th.preview.allow'))).toBeTruthy();
	});

	it('is what the picker shows when no screen is saved yet, without a choice being made', () => {
		i18n.set('ja');
		const draft = newThemeDraft();
		const { container, getByText } = render(ThemePreview, {
			draft,
			scheme: 'light',
			previews: []
		});
		const select = container.querySelector('select') as HTMLSelectElement;
		expect(select.selectedOptions[0]?.textContent).toBe(t('th.screen.release'));
		expect(getByText(tIn(draft.language, 'th.preview.releaseEmail'))).toBeTruthy();
	});

	it('is one of the mock screens when there is no saved-screen picker', () => {
		i18n.set('ja');
		const { container } = render(ThemePreview, {
			draft: newThemeDraft(),
			scheme: 'light',
			screen: 'release'
		});
		expect(container.querySelectorAll('.outline__release-row')).toHaveLength(3);
	});
});

// @vitest-environment jsdom
import { fireEvent, render } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import ReauthView from './ReauthView.svelte';

const LABEL = { name: /use another account/i };
const base = { emailCodeEnabled: true, email: 'ada@example.com' };

describe('ReauthView: use another account', () => {
	it('offers no control without a handler', () => {
		const { queryByRole } = render(ReauthView, base);
		expect(queryByRole('button', LABEL)).toBeNull();
	});

	it('reports the press', async () => {
		const onUseAnotherAccount = vi.fn();
		const { getByRole } = render(ReauthView, { ...base, onUseAnotherAccount });
		await fireEvent.click(getByRole('button', LABEL));
		expect(onUseAnotherAccount).toHaveBeenCalledOnce();
	});

	it('is disabled while a method or the sign-out is under way', () => {
		const onUseAnotherAccount = vi.fn();
		const busy = render(ReauthView, { ...base, onUseAnotherAccount, authActionLoading: true });
		expect(busy.getByRole('button', LABEL)).toHaveProperty('disabled', true);
		busy.unmount();
		const switching = render(ReauthView, { ...base, onUseAnotherAccount, switchingAccount: true });
		expect(switching.getByRole('button', LABEL)).toHaveProperty('disabled', true);
	});
});

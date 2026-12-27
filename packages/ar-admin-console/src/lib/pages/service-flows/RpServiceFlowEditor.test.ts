import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { cleanup, render, fireEvent, waitFor } from '@testing-library/svelte';
import {
	buildLoginFlowEditor,
	defaultLoginFlowSpec
} from '@authrim/ar-lib-core/types/login-flow-graph';
import { ApiError } from '#lib/api/api-error.js';
import { t } from '#lib/i18n/i18n.svelte.js';
import type { RpServiceFlowDefinition } from '#lib/api/rp-service-flow.js';
import RpServiceFlowEditor from './RpServiceFlowEditor.svelte';
vi.mock('$app/navigation', () => ({ beforeNavigate: vi.fn(), goto: vi.fn() }));
beforeEach(() => {
	vi.stubGlobal(
		'ResizeObserver',
		class {
			observe = vi.fn();
			unobserve = vi.fn();
			disconnect = vi.fn();
		}
	);
	vi.stubGlobal(
		'matchMedia',
		vi.fn((media: string) => ({
			matches: media === '(prefers-reduced-motion: reduce)',
			media,
			addEventListener: vi.fn(),
			removeEventListener: vi.fn()
		}))
	);
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});
function setup(
	value: RpServiceFlowDefinition | null = null,
	fail = false,
	canEdit = true,
	kind: 'login' | 'registration' = 'login'
) {
	let saved = value;
	const get = vi.fn(async () => structuredClone(saved));
	const save = vi.fn(async (_id: string, editor: unknown, version: string | null) => {
		if (fail) throw new Error('offline');
		expect(version).toBe(saved?.versionId ?? null);
		saved = { editor, versionId: 'v2', active: true };
		return saved;
	});
	const props = { kind, clientId: 'rp', client: { get, save }, canRead: true, canEdit };
	return { ...render(RpServiceFlowEditor, props), get, save, props };
}
describe('RP service-flow editor', () => {
	it('authors registration independently, shows one screen selector and saves only on request', async () => {
		const view = setup(null, false, true, 'registration');
		expect(await view.findByText(t('cs.serviceFlow.registrationMissing'))).toBeVisible();
		expect(view.get).toHaveBeenCalledWith('rp', expect.any(AbortSignal), 'registration');
		expect(await view.findAllByRole('combobox', { name: t('af.field.reg.screen') })).toHaveLength(
			1
		);
		expect(view.save).not.toHaveBeenCalled();
		await fireEvent.click(view.getByRole('button', { name: t('common.save') }));
		await waitFor(() =>
			expect(view.save).toHaveBeenCalledWith(
				'rp',
				expect.objectContaining({
					nodes: expect.arrayContaining([expect.objectContaining({ type: 'registration' })])
				}),
				null,
				'registration'
			)
		);
	});

	it('shows an unconfigured RP and never creates a flow while loading; explicit Save persists the definition', async () => {
		const view = setup();
		expect(await view.findByText(t('cs.serviceFlow.missing'))).toBeVisible();
		await waitFor(() => expect(view.getByRole('button', { name: t('common.save') })).toBeEnabled());
		expect(view.save).not.toHaveBeenCalled();
		expect(view.queryByText('Standard sign-in')).toBeNull();
		await fireEvent.click(view.getByRole('button', { name: t('common.save') }));
		await waitFor(() => expect(view.save).toHaveBeenCalledTimes(1));
		await waitFor(() =>
			expect(view.getByRole('button', { name: t('common.save') })).toBeDisabled()
		);
		view.unmount();
		const reloaded = render(RpServiceFlowEditor, view.props);
		expect(await reloaded.findByRole('combobox', { name: t('cs.serviceFlow.screen') })).toHaveValue(
			'login'
		);
	});
	it('shows protected RP definitions without allowing edits or publication', async () => {
		const view = setup({
			editor: buildLoginFlowEditor(defaultLoginFlowSpec()),
			versionId: 'v1',
			active: true,
			readOnly: true
		});
		expect(await view.findByText(t('af.live.readOnly'))).toBeVisible();
		expect(view.getByRole('combobox', { name: t('af.field.login.onCancel') })).toBeDisabled();
		expect(view.getByRole('button', { name: t('common.save') })).toBeDisabled();
		expect(view.save).not.toHaveBeenCalled();
	});
	it('retains edits after a failed save', async () => {
		const view = setup(null, true);
		await waitFor(() => expect(view.getByRole('button', { name: t('common.save') })).toBeEnabled());
		await fireEvent.click(view.getByRole('button', { name: t('common.save') }));
		expect(await view.findByText(t('cs.serviceFlow.saveFailed'))).toBeVisible();
	});
	it('says why a save that would stop sign-in was refused', async () => {
		const view = setup();
		view.save.mockRejectedValueOnce(
			new ApiError(400, 'invalid_request', 'aws_admin_change_would_stop_sign_in', {
				error: 'invalid_request',
				error_description: 'aws_admin_change_would_stop_sign_in',
				reason: 'aws_login_flow_profile_unsupported'
			})
		);
		await waitFor(() => expect(view.getByRole('button', { name: t('common.save') })).toBeEnabled());
		await fireEvent.click(view.getByRole('button', { name: t('common.save') }));
		expect(await view.findByText(t('signInStop.flowUnsupported'))).toBeVisible();
		expect(view.queryByText(t('cs.serviceFlow.saveFailed'))).toBeNull();
	});
	it('cancels local edits without replacing the saved RP definition', async () => {
		const view = setup({
			editor: buildLoginFlowEditor(defaultLoginFlowSpec()),
			versionId: 'v1',
			active: true
		});
		const select = await view.findByRole('combobox', { name: t('af.field.login.onCancel') });
		expect(select).toHaveValue('stay');
		await fireEvent.change(select, { target: { value: 'error' } });
		await waitFor(() => expect(view.getByRole('button', { name: t('common.save') })).toBeEnabled());
		await fireEvent.click(view.getByRole('button', { name: t('common.cancel') }));
		expect(select).toHaveValue('stay');
		expect(view.save).not.toHaveBeenCalled();
		expect(view.getByRole('button', { name: t('common.save') })).toBeDisabled();
	});
	it('does not replace an unsupported saved graph with defaults', async () => {
		const view = setup({ editor: { nodes: [], edges: [] }, versionId: 'v1', active: true });
		expect(await view.findByText(t('cs.serviceFlow.unsupported'))).toBeVisible();
		expect(view.save).not.toHaveBeenCalled();
		expect(view.queryByRole('button', { name: t('common.save') })).toBeNull();
	});
	it('supports read-only inspection', async () => {
		const view = setup(
			{ editor: buildLoginFlowEditor(defaultLoginFlowSpec()), versionId: 'v1', active: true },
			false,
			false
		);
		expect(await view.findByRole('combobox', { name: t('cs.serviceFlow.screen') })).toBeDisabled();
		expect(view.queryByRole('button', { name: t('common.save') })).toBeNull();
	});
});

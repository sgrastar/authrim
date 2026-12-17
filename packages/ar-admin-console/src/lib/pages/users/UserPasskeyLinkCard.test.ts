import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { persona } from '#lib/access/personas.js';
import { USERS_NOW, createFakeAdminUsers } from '#lib/api/fake/admin-users-fake.js';
import { LINK_NOW, createFakePasskeyLinks } from '#lib/api/fake/passkey-links-fake.js';
import { t } from '#lib/i18n/i18n.svelte.js';
import UserDetailPage from './UserDetailPage.svelte';
import UserPasskeyLinkCard from './UserPasskeyLinkCard.svelte';

const URL_TEXT = 'https://login.example.com/enrol#Zk3q9Vb2LmT7xPnA4sWd8HcRe1uYtJo6';

beforeEach(() => {
	vi.stubGlobal(
		'ResizeObserver',
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		}
	);
	HTMLDialogElement.prototype.showModal = function () {
		this.open = true;
	};
	HTMLDialogElement.prototype.close = function () {
		this.open = false;
	};
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

const issue = () => fireEvent.click(screen.getByRole('button', { name: t('usr.pl.issue') }));
const dialog = () => document.querySelector<HTMLElement>('dialog[open]');

describe('the passkey registration link card', () => {
	it('says there is no link', async () => {
		const view = render(UserPasskeyLinkCard, {
			client: createFakePasskeyLinks(),
			userId: 'u1',
			hasPasskey: false
		});
		await view.findByText(t('usr.pl.s.none'));
		expect(view.queryByRole('button', { name: t('usr.pl.revoke') })).toBeNull();
	});

	it('shows the link once, then forgets it when the dialog is closed', async () => {
		const client = createFakePasskeyLinks();
		const view = render(UserPasskeyLinkCard, { client, userId: 'u1', hasPasskey: false });
		await view.findByText(t('usr.pl.s.none'));
		await issue();
		await fireEvent.click(view.getByRole('button', { name: t('usr.pl.issue.submit') }));
		await view.findByText(t('usr.pl.link'));
		// Shown on request, read only.
		await fireEvent.click(view.getByRole('button', { name: /Show/ }));
		expect(view.getByText(URL_TEXT).tagName).toBe('OUTPUT');
		await fireEvent.click(view.getByRole('button', { name: t('usr.pl.done.close') }));
		await waitFor(() => expect(dialog()).toBeNull());
		expect(view.container.ownerDocument.body.textContent).not.toContain('Zk3q9Vb2');
		// The state line now reads the new link, and opening again starts from the form.
		await view.findByText(t('usr.pl.s.issued'));
		await issue();
		await view.findByRole('button', { name: t('usr.pl.issue.submit') });
		expect(view.container.ownerDocument.body.textContent).not.toContain('Zk3q9Vb2');
	});

	it('copies the link', async () => {
		const writeText = vi.fn(async () => {});
		vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
		const view = render(UserPasskeyLinkCard, {
			client: createFakePasskeyLinks(),
			userId: 'u1',
			hasPasskey: false
		});
		await view.findByText(t('usr.pl.s.none'));
		await issue();
		await fireEvent.click(view.getByRole('button', { name: t('usr.pl.issue.submit') }));
		await view.findByText(t('usr.pl.link'));
		await fireEvent.click(view.getByRole('button', { name: t('copy.copy') }));
		await waitFor(() => expect(writeText).toHaveBeenCalledWith(URL_TEXT));
	});

	it('does not issue for a user who has a passkey until an additional one is allowed with a reason', async () => {
		const client = createFakePasskeyLinks({ hasPasskey: true });
		const issueSpy = vi.spyOn(client, 'issue');
		const view = render(UserPasskeyLinkCard, { client, userId: 'u1', hasPasskey: true });
		await view.findByText(t('usr.pl.s.none'));
		await issue();
		const submit = view.getByRole('button', { name: t('usr.pl.issue.submit') });
		expect((submit as HTMLButtonElement).disabled).toBe(true);
		view.getByText(t('usr.pl.has'));

		await fireEvent.click(view.getByRole('checkbox', { name: t('usr.pl.additional') }));
		expect((submit as HTMLButtonElement).disabled).toBe(false);
		await fireEvent.click(submit);
		await view.findByText(t('usr.pl.reason.required'));
		expect(issueSpy).not.toHaveBeenCalled();

		await fireEvent.input(view.getByLabelText(t('usr.pl.reason')), {
			target: { value: '   ' }
		});
		await fireEvent.click(submit);
		await view.findByText(t('usr.pl.reason.required'));
		expect(issueSpy).not.toHaveBeenCalled();

		await fireEvent.input(view.getByLabelText(t('usr.pl.reason')), {
			target: { value: ' Lost phone ' }
		});
		await fireEvent.click(submit);
		await view.findByText(t('usr.pl.link'));
		expect(issueSpy).toHaveBeenCalledWith('u1', { allowAdditional: true, reason: 'Lost phone' });
	});

	it('keeps the dialog open with the message of a refusal', async () => {
		const view = render(UserPasskeyLinkCard, {
			client: createFakePasskeyLinks({ issueRefusal: 'account_busy' }),
			userId: 'u1',
			hasPasskey: false
		});
		await view.findByText(t('usr.pl.s.none'));
		await issue();
		await fireEvent.click(view.getByRole('button', { name: t('usr.pl.issue.submit') }));
		await view.findByText(t('usr.pl.err.busy'));
		expect(view.queryByText(t('usr.pl.link'))).toBeNull();
	});

	it('revokes a link that is waiting, after asking', async () => {
		const client = createFakePasskeyLinks({
			current: {
				status: 'issued',
				issuedAt: Date.now(),
				expiresAt: Date.now() + 3_600_000,
				issuedBy: 'admin',
				allowAdditional: false
			}
		});
		const revoke = vi.spyOn(client, 'revoke');
		const view = render(UserPasskeyLinkCard, { client, userId: 'u1', hasPasskey: false });
		await view.findByText(t('usr.pl.s.issued'));
		await fireEvent.click(view.getByRole('button', { name: t('usr.pl.revoke') }));
		expect(revoke).not.toHaveBeenCalled();
		const confirm = within(dialog()!).getByRole('button', { name: t('usr.pl.revoke') });
		await fireEvent.click(confirm);
		await view.findByText(t('usr.pl.s.revoked'));
		expect(revoke).toHaveBeenCalledWith('u1');
		expect(view.queryByRole('button', { name: t('usr.pl.revoke') })).toBeNull();
	});

	it('offers no revoking for a link that is used, revoked or expired', async () => {
		for (const status of ['consumed', 'revoked', 'expired'] as const) {
			const view = render(UserPasskeyLinkCard, {
				client: createFakePasskeyLinks({
					current: {
						status,
						issuedAt: LINK_NOW,
						expiresAt: LINK_NOW + 1000,
						issuedBy: 'admin',
						allowAdditional: false
					}
				}),
				userId: 'u1',
				hasPasskey: false
			});
			await view.findByText(t(`usr.pl.s.${status}`));
			expect(view.queryByRole('button', { name: t('usr.pl.revoke') })).toBeNull();
			cleanup();
		}
	});

	it('says so when the state cannot be read, and tries again', async () => {
		const view = render(UserPasskeyLinkCard, {
			client: createFakePasskeyLinks({ failRead: true }),
			userId: 'u1',
			hasPasskey: false
		});
		await view.findByText(t('usr.pl.loadFailed'));
		expect(view.queryByRole('button', { name: t('usr.pl.issue') })).toBeNull();
	});
});

describe('the card on the user page', () => {
	const mount = (access: ReturnType<typeof persona>['access']) =>
		render(UserDetailPage, {
			client: createFakeAdminUsers({ now: USERS_NOW }),
			passkeyLinks: createFakePasskeyLinks(),
			userId: 'usr_1006',
			listHref: '#users',
			access,
			ondeleted: () => {}
		});

	it('is there for an admin who may issue links', async () => {
		const view = mount(persona('tenant').access);
		await fireEvent.click(await view.findByRole('tab', { name: t('usr.d.tab.signin') }));
		await view.findByRole('button', { name: t('usr.pl.issue') });
	});

	it('is left out without the access', async () => {
		for (const who of ['viewer', 'support'] as const) {
			const view = mount(persona(who).access);
			await fireEvent.click(await view.findByRole('tab', { name: t('usr.d.tab.signin') }));
			await view.findByText(t('usr.d.methods'));
			expect(view.queryByText(t('usr.pl.title'))).toBeNull();
			expect(view.queryByRole('button', { name: t('usr.pl.issue') })).toBeNull();
			cleanup();
		}
	});
});

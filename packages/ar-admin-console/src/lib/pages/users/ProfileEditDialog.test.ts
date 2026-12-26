import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { createFakeAdminUsers } from '#lib/api/fake/admin-users-fake.js';
import type { AdminUserProfile, UserProfileField } from '#lib/api/admin-users.js';
import { ApiError } from '#lib/api/api-error.js';
import { t } from '#lib/i18n/i18n.svelte.js';
import Harness from './ProfileEditHarness.test.svelte';
import UserAttributesCard from './UserAttributesCard.svelte';
import UserBasicCard from './UserBasicCard.svelte';

function field(key: string, overrides: Partial<UserProfileField> = {}): UserProfileField {
	return {
		field_key: key,
		display_label: key,
		field_type: 'string',
		cardinality: 'single',
		is_required: false,
		is_pii: false,
		read_only: false,
		validation_rules: null,
		description: null,
		value: null,
		...overrides
	};
}
beforeEach(() => {
	HTMLDialogElement.prototype.showModal = function () {
		this.open = true;
	};
	HTMLDialogElement.prototype.close = function () {
		this.open = false;
	};
});
afterEach(cleanup);

describe('editing an end user using its tenant schema', () => {
	it('loads on edit, renders typed controls, saves email/custom data and reloads saved values', async () => {
		const client = createFakeAdminUsers({ delay: 0 });
		const user = (await client.list({})).users.find((u) => u.pii_status === 'active')!;
		let profile: AdminUserProfile = {
			fields: [
				field('email', { value: user.email }),
				field('quota', { field_type: 'number', value: 0 }),
				field('enabled', { field_type: 'boolean', value: false }),
				field('tier', {
					field_type: 'enum',
					value: 'basic',
					validation_rules: { enum_values: ['basic', 'pro'] }
				}),
				field('birthday', { field_type: 'date', value: '2000-01-01' }),
				field('tags', { cardinality: 'multi', value: ['a,b'] })
			]
		};
		client.profile = vi.fn(async () => structuredClone(profile));
		client.update = vi.fn(async (_id, change) => {
			profile = {
				fields: profile.fields.map((f) => ({ ...f, value: change[f.field_key] ?? f.value }))
			};
			return user;
		});
		const saved = vi.fn();
		const view = render(Harness, { client, userId: user.id, onsaved: saved });
		await fireEvent.click(view.getByRole('button', { name: t('usr.d.edit') }));
		await fireEvent.input(await view.findByLabelText('email'), {
			target: { value: 'new@example.test' }
		});
		await fireEvent.input(view.getByLabelText('quota'), { target: { value: '42' } });
		await fireEvent.change(view.getByLabelText('enabled'), { target: { value: 'true' } });
		await fireEvent.change(view.getByLabelText('tier'), { target: { value: 'pro' } });
		await fireEvent.click(view.getByRole('button', { name: t('usr.d.edit.addValue') }));
		await fireEvent.input(view.getByLabelText('tags (2)'), { target: { value: 'next' } });
		await fireEvent.click(view.getByRole('button', { name: t('usr.d.edit.save') }));
		await waitFor(() => expect(saved).toHaveBeenCalledOnce());
		expect(client.update).toHaveBeenCalledWith(
			user.id,
			{ email: 'new@example.test', quota: 42, enabled: true, tier: 'pro', tags: ['a,b', 'next'] },
			expect.any(String)
		);
		await fireEvent.click(view.getByRole('button', { name: t('usr.d.edit') }));
		expect(await view.findByLabelText('email')).toHaveValue('new@example.test');
		expect(view.getByLabelText('quota')).toHaveValue('42');
	});

	it('does not load the schema or expose editing without permission', async () => {
		const client = createFakeAdminUsers({ delay: 0 });
		const user = (await client.list({})).users[0]!;
		client.profile = vi.fn();
		const view = render(UserBasicCard, { client, user, canEdit: false, onsaved: vi.fn() });
		expect(view.queryByRole('button', { name: t('usr.d.edit') })).toBeNull();
		expect(client.profile).not.toHaveBeenCalled();
	});

	it('keeps edits after a rejected save and offers retry after a schema load failure', async () => {
		const client = createFakeAdminUsers({ delay: 0 });
		const user = (await client.list({})).users[0]!;
		client.profile = vi
			.fn()
			.mockRejectedValueOnce(new Error('offline'))
			.mockResolvedValue({ fields: [field('email', { value: user.email })] });
		client.update = vi
			.fn()
			.mockRejectedValue(new ApiError(409, 'conflict', 'Email address is already in use'));
		const view = render(Harness, { client, userId: user.id, onsaved: vi.fn() });
		await fireEvent.click(view.getByRole('button', { name: t('usr.d.edit') }));
		await view.findByText(t('usr.d.edit.schemaFailed'));
		expect(view.getByRole('button', { name: t('usr.d.edit.save') })).toBeDisabled();
		await fireEvent.click(view.getByRole('button', { name: t('common.retry') }));
		await fireEvent.input(await view.findByLabelText('email'), {
			target: { value: 'taken@example.test' }
		});
		await fireEvent.click(view.getByRole('button', { name: t('usr.d.edit.save') }));
		await view.findByText('Email address is already in use');
		expect(view.getByLabelText('email')).toHaveValue('taken@example.test');
		const key = vi.mocked(client.update).mock.calls[0][2];
		await fireEvent.click(view.getByRole('button', { name: t('usr.d.edit.save') }));
		await waitFor(() => expect(client.update).toHaveBeenCalledTimes(2));
		expect(vi.mocked(client.update).mock.calls[1][2]).toBe(key);
	});

	it('says in words what this environment cannot change', async () => {
		const client = createFakeAdminUsers({ delay: 0 });
		const user = (await client.list({})).users[0]!;
		client.profile = vi.fn().mockResolvedValue({ fields: [field('email', { value: user.email })] });
		const code = 'aws_admin_user_email_change_unsupported';
		client.update = vi
			.fn()
			.mockRejectedValue(new ApiError(400, 'invalid_request', code, { error_description: code }));
		const view = render(Harness, { client, userId: user.id, onsaved: vi.fn() });
		await fireEvent.click(view.getByRole('button', { name: t('usr.d.edit') }));
		await fireEvent.input(await view.findByLabelText('email'), {
			target: { value: 'new@example.test' }
		});
		await fireEvent.click(view.getByRole('button', { name: t('usr.d.edit.save') }));
		await view.findByText(t('unsupportedChange.userEmail'));
		expect(view.queryByText(code)).toBeNull();
	});
});

describe('the basic card and the attribute table edit disjoint fields', () => {
	it('shows only non-basic attributes, two to a row, and edits only those', async () => {
		const client = createFakeAdminUsers({ delay: 0 });
		const user = (await client.list({})).users.find((u) => u.pii_status === 'active')!;
		client.profile = vi.fn(async () => ({
			fields: [
				field('email', { value: user.email }),
				field('name', { value: 'N' }),
				field('quota', { field_type: 'number', value: 7 }),
				field('enabled', { field_type: 'boolean', value: true })
			]
		}));
		client.update = vi.fn(async () => user);
		const saved = vi.fn();
		const view = render(UserAttributesCard, {
			client,
			userId: user.id,
			canEdit: true,
			onsaved: saved
		});
		await view.findByText('quota');
		expect(view.queryByText('email')).toBeNull();
		expect(view.getByText('7')).toBeTruthy();
		expect(view.getByText(t('usr.d.edit.true'))).toBeTruthy();
		await fireEvent.click(view.getByRole('button', { name: t('usr.d.attrs.edit') }));
		await fireEvent.input(await view.findByLabelText('quota'), { target: { value: '9' } });
		expect(view.queryByLabelText('email')).toBeNull();
		await fireEvent.click(view.getByRole('button', { name: t('usr.d.edit.save') }));
		await waitFor(() => expect(saved).toHaveBeenCalledOnce());
		expect(client.update).toHaveBeenCalledWith(user.id, { quota: 9 });
	});

	it('shows the inquiry ID with a copy button in the basic card', async () => {
		const client = createFakeAdminUsers({ delay: 0 });
		const user = (await client.list({})).users.find((u) => u.pii_status === 'active')!;
		const view = render(UserBasicCard, { client, user, canEdit: false, onsaved: vi.fn() });
		expect(view.getByText(t('usr.d.id'))).toBeTruthy();
		expect(view.getByText(user.id)).toBeTruthy();
		expect(view.getByRole('button', { name: t('usr.d.copyId') })).toBeTruthy();
	});
});

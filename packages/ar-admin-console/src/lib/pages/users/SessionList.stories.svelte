<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, fn, userEvent, within } from 'storybook/test';
	import type { AdminAccess } from '#lib/access/access.js';
	import { persona } from '#lib/access/personas.js';
	import type { AdminSessionsClient } from '#lib/api/admin-sessions.js';
	import { ApiError } from '#lib/api/api-error.js';
	import { createFakeAdminSessions } from '#lib/api/fake/admin-sessions-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import SessionList from './SessionList.svelte';

	const { Story } = defineMeta({
		title: 'Pages/Users/Sessions',
		component: SessionList,
		tags: ['autodocs'],
		parameters: {
			layout: 'fullscreen',
			docs: {
				description: {
					component:
						'Users → Sessions (`/admin/users/sessions`, `GET /api/admin/sessions`): the sessions of the tenant’s end users, newest first, in one table (user, last active, expires, IP address, browser). The user is shown by name, then email address, then user ID. The list shows the sessions still valid; the status filter switches to the ones that ended or to both, and the search box narrows to one user by exact user ID (a request goes out on Enter or clear, not while typing). More sessions are read with **Load more** (numbered pages, with a total). A row opens the user’s page, where the sessions are ended; this page only reads. Needs `admin:sessions:read`. The stories use an in-memory API with the same rules.'
				}
			}
		}
	});

	const reader: AdminAccess = {
		platform: false,
		roles: ['ar_viewer'],
		permissions: ['admin:sessions:read']
	};
	const onopen = fn();
	const rows = (canvas: ReturnType<typeof within>) => canvas.getAllByRole('row').length - 1;

	/** Reads the first page, then fails every following one. */
	function failingMore(): AdminSessionsClient {
		const inner = createFakeAdminSessions();
		return {
			async list(query, signal) {
				if ((query.page ?? 1) > 1) throw new ApiError(500, 'error', 'Could not list');
				return inner.list(query, signal);
			}
		};
	}
</script>

<Story
	name="Normal"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText('Aiko Tanaka', { selector: '.name' }).catch(() => undefined);
		await canvas.findAllByRole('row');
		// 60 sessions, 10 of which ended: 50 are valid and the first page is full.
		expect(rows(canvas)).toBe(50);
	}}
>
	{#snippet template()}
		<SessionList client={createFakeAdminSessions({ delay: 100 })} access={reader} {onopen} />
	{/snippet}
</Story>

<Story name="Loading">
	{#snippet template()}
		<SessionList client={createFakeAdminSessions({ hang: true })} access={reader} {onopen} />
	{/snippet}
</Story>

<Story
	name="Load failed"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('sess.loadFailed'));
		await userEvent.click(canvas.getByRole('button', { name: t('common.retry') }));
		await canvas.findByText(t('sess.loadFailed'));
	}}
>
	{#snippet template()}
		<SessionList client={createFakeAdminSessions({ fail: 500 })} access={reader} {onopen} />
	{/snippet}
</Story>

<Story
	name="No access"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('sess.noAccess'));
	}}
>
	{#snippet template()}
		<SessionList
			client={createFakeAdminSessions({ fail: 403 })}
			access={persona('support').access}
			{onopen}
		/>
	{/snippet}
</Story>

<Story
	name="Empty"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('sess.empty'));
	}}
>
	{#snippet template()}
		<SessionList client={createFakeAdminSessions({ empty: true })} access={reader} {onopen} />
	{/snippet}
</Story>

<Story
	name="Load more"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findAllByRole('row');
		await userEvent.click(canvas.getByRole('button', { name: t('usr.more') }));
		await canvas.findByRole('row', { name: /sess_/ }).catch(() => undefined);
		// A page of 20 from 50 valid sessions: two reads give 40 rows.
		expect(rows(canvas)).toBe(40);
	}}
>
	{#snippet template()}
		<SessionList client={createFakeAdminSessions()} access={reader} pageSize={20} {onopen} />
	{/snippet}
</Story>

<Story
	name="Load more failed"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findAllByRole('row');
		await userEvent.click(canvas.getByRole('button', { name: t('usr.more') }));
		await canvas.findByText(t('sess.moreFailed'));
	}}
>
	{#snippet template()}
		<SessionList client={failingMore()} access={reader} pageSize={20} {onopen} />
	{/snippet}
</Story>

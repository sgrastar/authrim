import { afterEach, describe, expect, it, vi } from 'vitest';
import { en } from '#lib/i18n/messages/en.js';
import { ja } from '#lib/i18n/messages/ja.js';
import type { MessageKey } from '#lib/i18n/i18n.svelte.js';
import type { StepUpApproval, StepUpApprovalWait } from '#lib/api/admin-step-up-approval.js';
import {
	stepUpApprovalAsker,
	stepUpAsker,
	stepUpOperationName,
	stepUpPromptBody,
	type StepUpApprovalView
} from './step-up-prompt';

const translator =
	(messages: Record<string, string>) =>
	(key: MessageKey, params?: Record<string, string | number>) =>
		messages[key].replace(/\{(\w+)\}/g, (_match, name: string) => String(params?.[name] ?? ''));

describe('stepUpPromptBody', () => {
	it('names the level and each check once, in the order they are made', () => {
		expect(
			stepUpPromptBody({ level: 'L2', factors: ['second_factor', 'passkey'] }, translator(ja))
		).toBe(
			'この操作には強い本人確認が必要です。パスキー認証が 1 回、2 つ目の要素（セキュリティキー、Keyring、認証アプリのいずれか）の確認が 1 回必要です。実施しますか？'
		);
		expect(stepUpPromptBody({ level: 'L1', factors: ['passkey'] }, translator(en))).toBe(
			'This operation needs identity verification. It takes one passkey verification. Continue?'
		);
	});

	it('says that another admin is asked next, or has approved (L3)', () => {
		const request = { level: 'L3', factors: ['passkey'] } as const;
		const body = (approved?: boolean) =>
			stepUpPromptBody({ ...request, factors: [...request.factors], approved }, translator(ja));
		expect(body()).toContain('2 人承認が必要です');
		expect(body()).toContain('別の管理者に承認を申請します');
		expect(body(true)).toContain('別の管理者が承認しました');
	});

	it('names an operation, or shows the API name of one it does not know', () => {
		const has = (key: string) => key in ja;
		expect(stepUpOperationName('tenant.backup.export', translator(ja), has)).toBe(
			'テナントのバックアップを作成する'
		);
		expect(stepUpOperationName('webhook.destination.update', translator(ja), has)).toBe(
			'webhook.destination.update'
		);
	});
});

describe('stepUpAsker', () => {
	const request = { level: 'L1', factors: ['passkey'] } as const;

	it('shows a request and resolves with the answer', async () => {
		const shown: unknown[] = [];
		const asker = stepUpAsker((next) => shown.push(next));
		const answer = asker.ask({ ...request, factors: [...request.factors] });
		asker.settle(true);
		await expect(answer).resolves.toBe(true);
		expect(shown).toEqual([{ level: 'L1', factors: ['passkey'] }, null]);
	});

	it('declines a request still open when a newer one comes', async () => {
		const asker = stepUpAsker(() => {});
		const older = asker.ask({ ...request, factors: ['passkey'] });
		const newer = asker.ask({ level: 'L2', factors: ['second_factor'] });
		await expect(older).resolves.toBe(false);
		asker.settle(true);
		await expect(newer).resolves.toBe(true);
	});

	it('declines what is open, and whatever asks later, once the dialog is gone', async () => {
		const asker = stepUpAsker(() => {});
		const open = asker.ask({ ...request, factors: ['passkey'] });
		asker.close();
		await expect(open).resolves.toBe(false);
		await expect(asker.ask({ ...request, factors: ['passkey'] })).resolves.toBe(false);
	});
});

describe('stepUpApprovalAsker', () => {
	afterEach(() => vi.useRealTimers());

	const approval = (status: StepUpApproval['status']): StepUpApproval => ({
		requestId: 'apr_1',
		status,
		operation: 'client.trust.activate',
		expiresAt: 1000,
		decidedAt: null,
		useBefore: null,
		form: null,
		approver: status === 'denied' ? { id: 'adm_2', email: 'ken@example.com' } : null
	});
	function setup(statuses: (StepUpApproval['status'] | 'error')[]) {
		vi.useFakeTimers();
		const views: (StepUpApprovalView | null)[] = [];
		const asker = stepUpApprovalAsker((view) => views.push(view), 1000);
		const read = vi.fn(async () => {
			const next = statuses.length > 1 ? statuses.shift()! : statuses[0];
			if (next === 'error') throw new Error('offline');
			return approval(next);
		});
		const cancel = vi.fn(async () => {});
		const info: StepUpApprovalWait = {
			requestId: 'apr_1',
			expiresAt: null,
			form: null,
			read,
			cancel
		};
		return { asker, views, read, cancel, info, last: () => views.at(-1) };
	}
	const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

	it('asks with the earlier note, and sends the one typed', async () => {
		const { asker, last } = setup(['pending']);
		const answer = asker.ui.ask({ note: 'before' });
		expect(last()).toEqual({ kind: 'ask', operation: undefined, note: 'before' });
		asker.submit('after');
		await expect(answer).resolves.toEqual({ note: 'after' });
		expect(last()).toBeNull();
		const declined = asker.ui.ask({ note: '' });
		asker.dismiss();
		await expect(declined).resolves.toBeNull();
	});

	it('reads until approved, past a read that fails', async () => {
		const { asker, info, read, last } = setup(['pending', 'error', 'approved']);
		const outcome = asker.ui.wait(info);
		await tick();
		expect(last()).toMatchObject({ kind: 'waiting', expiresAt: 1000, unread: false });
		await tick(1000);
		expect(last()).toMatchObject({ kind: 'waiting', unread: true });
		await tick(1000);
		await expect(outcome).resolves.toBe('approved');
		await tick(5000);
		expect(read).toHaveBeenCalledTimes(3);
	});

	it.each(['denied', 'expired', 'cancelled', 'used'] as const)(
		'shows a %s request until it is closed',
		async (status) => {
			const { asker, info, read, last } = setup([status]);
			const outcome = asker.ui.wait(info);
			await tick();
			expect(last()).toMatchObject({ kind: 'ended', outcome: status });
			await tick(5000);
			expect(read).toHaveBeenCalledOnce();
			asker.dismiss();
			await expect(outcome).resolves.toBe('left');
		}
	);

	it('stops reading when left, and keeps the request', async () => {
		const { asker, info, read, cancel } = setup(['pending']);
		const outcome = asker.ui.wait(info);
		await tick();
		asker.dismiss();
		await expect(outcome).resolves.toBe('left');
		await tick(5000);
		expect(read).toHaveBeenCalledOnce();
		expect(cancel).not.toHaveBeenCalled();
	});

	it('withdraws the request, and reads again when that is refused', async () => {
		const { asker, info, cancel, last } = setup(['pending', 'approved']);
		cancel.mockRejectedValueOnce(new Error('decided meanwhile'));
		const outcome = asker.ui.wait(info);
		await tick();
		await asker.withdraw();
		await expect(outcome).resolves.toBe('approved');

		const second = setup(['pending']);
		const left = second.asker.ui.wait(second.info);
		await tick();
		await second.asker.withdraw();
		expect(second.last()).toMatchObject({ kind: 'ended', outcome: 'cancelled' });
		second.asker.dismiss();
		await expect(left).resolves.toBe('left');
		expect(last()).toBeNull();
	});

	it('leaves everything once the dialog is gone', async () => {
		const { asker, info, read } = setup(['pending']);
		const outcome = asker.ui.wait(info);
		asker.close();
		await expect(outcome).resolves.toBe('left');
		await expect(asker.ui.ask({ note: '' })).resolves.toBeNull();
		await tick(5000);
		expect(read).toHaveBeenCalledOnce();
	});
});

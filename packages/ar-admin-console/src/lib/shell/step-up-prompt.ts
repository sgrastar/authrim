import type { StepUpPromptRequest } from '#lib/api/admin-step-up.js';
import type {
	StepUpApproval,
	StepUpApprovalNotice,
	StepUpApprovalUi,
	StepUpApprovalWait
} from '#lib/api/admin-step-up-approval.js';
import type { MessageKey } from '#lib/i18n/i18n.svelte.js';

type Translate = (key: MessageKey, params?: Record<string, string | number>) => string;

/**
 * What the step-up dialog says: "This operation needs identity verification. It takes one passkey
 * verification. Continue?", naming the level and each check once, in the order they are made.
 */
export function stepUpPromptBody(request: StepUpPromptRequest, translate: Translate): string {
	if (request.blocked) return translate(`stepUp.${request.blocked}.body`);
	const factors = (['passkey', 'second_factor'] as const)
		.filter((factor) => request.factors.includes(factor))
		.map((factor) => translate(`stepUp.factor.${factor}`))
		.join(translate('stepUp.factorJoin'));
	if (request.level === 'L3') {
		return translate(request.approved ? 'stepUp.body.approved' : 'stepUp.body.approvalNext', {
			level: translate('stepUp.level.L3'),
			factors
		});
	}
	return translate('stepUp.body', { level: translate(`stepUp.level.${request.level}`), factors });
}

/** The operation's name, or the API's own where the console has none for it. */
export function stepUpOperationName(
	operation: string,
	translate: Translate,
	has: (key: string) => boolean
): string {
	const key = `stepUp.op.${operation}`;
	return has(key) ? translate(key as MessageKey) : operation;
}

export interface StepUpAsker {
	/** The prompt to register: shows the request and resolves with the admin's answer. */
	ask: (request: StepUpPromptRequest) => Promise<boolean>;
	/** The admin answered (true to go on). */
	settle: (go: boolean) => void;
	/** The dialog is gone: what is open is declined, and so is whatever asks later. */
	close: () => void;
}

/**
 * The dialog's queue of one: a newer request declines one still open, and once the dialog is
 * gone every request is declined, so that no step-up waits on a dialog nobody can see.
 */
export function stepUpAsker(show: (request: StepUpPromptRequest | null) => void): StepUpAsker {
	let answer: ((go: boolean) => void) | null = null;
	let gone = false;
	const settle = (go: boolean) => {
		const resolve = answer;
		answer = null;
		show(null);
		resolve?.(go);
	};
	return {
		ask(request) {
			if (gone) return Promise.resolve(false);
			return new Promise<boolean>((resolve) => {
				answer?.(false);
				answer = resolve;
				show(request);
			});
		},
		settle,
		close() {
			gone = true;
			settle(false);
		}
	};
}

/** What the dialog of the L3 states shows. */
export type StepUpApprovalView =
	| { kind: 'ask'; operation?: string; note: string }
	| {
			kind: 'waiting';
			operation?: string;
			expiresAt: number | null;
			/** Leaving gives the approval up: the operation cannot be sent the same way again. */
			keepOpen?: boolean;
			/** The last read did not answer; the next one is still made. */
			unread: boolean;
			withdrawing: boolean;
			withdrawFailed: boolean;
	  }
	| {
			kind: 'ended';
			outcome: 'denied' | 'expired' | 'cancelled' | 'used';
			operation?: string;
			/** Who decided, when the API says. */
			approver: string | null;
	  }
	| { kind: 'notice'; notice: StepUpApprovalNotice };

export interface StepUpApprovalAsker {
	/** What to register with `setStepUpApprovalUi`. */
	ui: StepUpApprovalUi;
	/** The request is to be sent, with this note. */
	submit: (note: string) => void;
	/** Close what is shown: not asking, leaving the wait, or having read the outcome. */
	dismiss: () => void;
	/** Withdraw the waiting request. */
	withdraw: () => Promise<void>;
	/** The dialog is gone: everything is left, and nothing more is read. */
	close: () => void;
}

/** How often a waiting request is read again. */
export const APPROVAL_POLL_MS = 5_000;

export function stepUpApprovalAsker(
	show: (view: StepUpApprovalView | null) => void,
	pollMs: number = APPROVAL_POLL_MS
): StepUpApprovalAsker {
	let view: StepUpApprovalView | null = null;
	/** Ends what is open, as left or declined. */
	let leave: (() => void) | null = null;
	let send: ((note: string) => void) | null = null;
	let withdrawNow: (() => Promise<void>) | null = null;
	let gone = false;

	const present = (next: StepUpApprovalView | null) => {
		view = next;
		show(next);
	};
	/** Only one thing is shown: a newer one leaves what is open. */
	function open<T>(left: T, run: (done: (value: T) => void) => () => void): Promise<T> {
		if (gone) return Promise.resolve(left);
		leave?.();
		return new Promise<T>((resolve) => {
			let over = false;
			const done = (value: T) => {
				if (over) return;
				over = true;
				stop();
				leave = send = withdrawNow = null;
				present(null);
				resolve(value);
			};
			leave = () => done(left);
			const stop = run(done);
		});
	}

	function wait(info: StepUpApprovalWait): Promise<'approved' | 'left'> {
		return open<'approved' | 'left'>('left', (done) => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			let stopped = false;
			const waiting: StepUpApprovalView = {
				kind: 'waiting',
				operation: info.operation,
				expiresAt: info.expiresAt,
				...(info.keepOpen ? { keepOpen: true } : {}),
				unread: false,
				withdrawing: false,
				withdrawFailed: false
			};
			let current = waiting;
			const update = (changes: Partial<typeof waiting>) => {
				current = { ...current, ...changes } as typeof waiting;
				present(current);
			};
			const end = (
				outcome: 'denied' | 'expired' | 'cancelled' | 'used',
				approval: StepUpApproval | null
			) => {
				stopped = true;
				clearTimeout(timer);
				withdrawNow = null;
				present({
					kind: 'ended',
					outcome,
					operation: current.operation,
					approver: approval?.approver?.email ?? null
				});
			};
			/** Reads are numbered: an answer overtaken by a later read is dropped. */
			let latest = 0;
			const read = async () => {
				clearTimeout(timer);
				const mine = ++latest;
				try {
					const approval = await info.read();
					if (stopped || mine !== latest) return;
					if (approval.status === 'approved') return done('approved');
					if (approval.status !== 'pending') return end(approval.status, approval);
					update({
						operation: approval.operation || current.operation,
						expiresAt: approval.expiresAt ?? current.expiresAt,
						unread: false
					});
				} catch {
					if (stopped || mine !== latest) return;
					update({ unread: true });
				}
				timer = setTimeout(() => void read(), pollMs);
			};
			withdrawNow = async () => {
				if (current.withdrawing) return;
				update({ withdrawing: true, withdrawFailed: false });
				try {
					await info.cancel();
					if (!stopped) end('cancelled', null);
				} catch {
					if (stopped) return;
					// It may have been decided meanwhile: read it at once.
					update({ withdrawing: false, withdrawFailed: true });
					await read();
				}
			};
			present(current);
			void read();
			return () => {
				stopped = true;
				clearTimeout(timer);
			};
		});
	}

	return {
		ui: {
			ask: ({ operation, note }) =>
				open<{ note: string } | null>(null, (done) => {
					send = (typed) => done({ note: typed });
					present({ kind: 'ask', operation, note });
					return () => {};
				}),
			wait,
			tell: (notice) =>
				open<void>(undefined, () => {
					present({ kind: 'notice', notice });
					return () => {};
				})
		},
		submit(note) {
			if (view?.kind === 'ask') send?.(note);
		},
		dismiss: () => leave?.(),
		withdraw: () => withdrawNow?.() ?? Promise.resolve(),
		close() {
			gone = true;
			leave?.();
		}
	};
}

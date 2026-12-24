import { describe, expect, it } from 'vitest';
import { ApiError } from '#lib/api/api-error.js';
import { StepUpCancelledError } from '#lib/api/admin-step-up.js';
import {
	backupAccess,
	backupErrorKey,
	canDownload,
	canStop,
	defaultSelection,
	passphraseProblem,
	selectedParts
} from './backup-model';

const access = (...permissions: string[]) =>
	backupAccess({ platform: false, roles: [], permissions });

describe('backup model', () => {
	const R = 'admin:backups:read';
	const M = 'admin:backups:manage';
	const E = 'admin:backups:export';
	const S = 'admin:backups:sensitive';
	const backup = (sensitive = false, kind: 'export' | 'import' = 'export') => ({
		kind,
		state: 'running' as const,
		selection: {
			...defaultSelection(),
			logs: { ...defaultSelection().logs, sensitive }
		}
	});

	it('needs read and export to download, and manage as well to start or stop', () => {
		const downloader = access(R, E);
		expect(canDownload(downloader, backup())).toBe(true);
		expect(downloader.start).toBe(false);
		expect(canStop(downloader, backup())).toBe(false);

		const operator = access(R, M, E);
		expect(operator.start).toBe(true);
		expect(canStop(operator, backup())).toBe(true);
		expect(canDownload(operator, backup())).toBe(true);

		expect(canDownload(access(R, M), backup())).toBe(false);
		expect(canDownload(access(E, M), backup())).toBe(false);
		expect(access(R, M).start).toBe(false);
	});

	it('needs the sensitive permission for a backup with sensitive log details', () => {
		expect(canDownload(access(R, E), backup(true))).toBe(false);
		expect(canDownload(access(R, E, S), backup(true))).toBe(true);
		expect(canStop(access(R, M, E), backup(true))).toBe(false);
		expect(canStop(access(R, M, E, S), backup(true))).toBe(true);
	});

	it('never lets a restore be stopped or downloaded from here', () => {
		const all = access(R, M, E, S);
		expect(canStop(all, backup(false, 'import'))).toBe(false);
		expect(canDownload(all, backup(false, 'import'))).toBe(false);
		expect(canStop(all, { ...backup(), state: 'completed' })).toBe(false);
	});

	it('leaves sensitive log details out unless chosen', () => {
		expect(selectedParts(defaultSelection())).not.toContain('pinf.bk.part.sensitive');
	});

	it('checks the passphrase', () => {
		expect(passphraseProblem('short', 'short')).toBe('length');
		expect(passphraseProblem('a'.repeat(16), 'b'.repeat(16))).toBe('mismatch');
		expect(passphraseProblem('a'.repeat(16), 'a'.repeat(16))).toBeNull();
	});

	it('says why something did not go through', () => {
		expect(backupErrorKey(new StepUpCancelledError())).toBe('pinf.bk.error.cancelled');
		expect(backupErrorKey(new ApiError(409, 'x', 'x'))).toBe('pinf.bk.error.conflict');
		expect(backupErrorKey(new Error('x'))).toBe('pinf.bk.error.generic');
	});
});

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import {
  DELTA,
  baseline,
  delta,
  graphState,
  sourceResult,
} from '../../../ar-lib-core/src/services/control-plane/__tests__/mapping-graph-delta-fixture.js';

const execaMock = vi.hoisted(() => vi.fn());
vi.mock('execa', () => ({ execa: execaMock }));

import { executeD1Migration, type LocalWranglerTarget } from '../core/cloudflare.js';

/** Wrangler's `d1 execute` on SQLite: `--command ... --json` reads rows, `--file` runs a file. */
function wranglerOn(db: DatabaseSync) {
  execaMock.mockImplementation(async (_bin: string, args: string[]) => {
    const command = args.indexOf('--command');
    if (command >= 0) {
      const results = db.prepare(args[command + 1]!).all();
      return { exitCode: 0, stdout: JSON.stringify([{ results, success: true }]), stderr: '' };
    }
    const file = args.indexOf('--file');
    if (file >= 0) db.exec(await readFile(args[file + 1]!, 'utf8'));
    return { exitCode: 0, stdout: '[]', stderr: '' };
  });
}

describe('executeD1Migration: 0.5.1 admin delta on a 0.5.0 database with stored mapping sets', () => {
  it('recompiles the mapping graphs exactly as the source 023 file does', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'authrim-delta-'));
    try {
      const path = join(directory, DELTA);
      await writeFile(path, delta);
      const db = baseline();
      wranglerOn(db);
      const target: LocalWranglerTarget = {
        configPath: 'w.toml',
        persistTo: directory,
        cwd: directory,
      };
      await expect(executeD1Migration('admin-db', path, undefined, { target })).resolves.toEqual({
        success: true,
      });

      const state = graphState(db);
      expect(state.snapshots[0]).toMatchObject({ artifact_ref: null, lifecycle_state: 'active' });
      expect(state.snapshots[0]?.snapshot_hash).not.toBe('old-hash');
      expect(state.dependencies).toHaveLength(1);
      expect(state).toEqual(graphState(await sourceResult()));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

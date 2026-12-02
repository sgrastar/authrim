import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { downloadTarball } from '../core/source';

/** A real .tar.gz shaped like a GitHub archive: one root directory holding the files. */
function archive(root: string, files: Record<string, string>): Buffer {
  const work = mkdtempSync(join(tmpdir(), 'authrim-tar-src-'));
  try {
    for (const [name, content] of Object.entries(files)) {
      const path = join(work, root, name);
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, content);
    }
    const out = join(work, 'out.tar.gz');
    execFileSync('tar', ['-czf', out, '-C', work, root], {
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    });
    return readFileSync(out);
  } finally {
    // the archive bytes are returned before cleanup
    queueMicrotask(() => rmSync(work, { recursive: true, force: true }));
  }
}

describe('downloadTarball extraction (tar)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'authrim-tar-dst-'));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  });

  const stubFetch = (body: Buffer | string) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        String(url).includes('/archive/')
          ? new Response(body, { status: 200 })
          : new Response('{}', { status: 404 })
      )
    );

  it('extracts the single archive root into the target directory', async () => {
    stubFetch(archive('authrim-main', { 'package.json': '{"name":"x"}', 'src/a.txt': 'hello' }));
    const target = join(dir, 'source');
    const info = await downloadTarball({ targetDir: target, repository: 'o/r', gitRef: 'main' });
    expect(info).toMatchObject({ repository: 'o/r', gitRef: 'main', method: 'tarball' });
    expect(readFileSync(join(target, 'package.json'), 'utf8')).toBe('{"name":"x"}');
    expect(readFileSync(join(target, 'src', 'a.txt'), 'utf8')).toBe('hello');
  });

  it('rejects data that is not a gzip tarball and leaves no target behind', async () => {
    stubFetch('not a tarball');
    const target = join(dir, 'source');
    await expect(
      downloadTarball({ targetDir: target, repository: 'o/r', gitRef: 'main' })
    ).rejects.toThrow('Failed to download tarball');
    expect(existsSync(target)).toBe(false);
  });

  it('rejects an archive whose gzip trailer is missing even though the tar data is complete', async () => {
    const whole = archive('authrim-main', { 'package.json': '{}' });
    stubFetch(whole.subarray(0, whole.length - 8));
    const target = join(dir, 'source');
    await expect(
      downloadTarball({ targetDir: target, repository: 'o/r', gitRef: 'main' })
    ).rejects.toThrow('Failed to download tarball');
    expect(existsSync(target)).toBe(false);
  });

  it('rejects an archive whose gzip trailer is corrupted', async () => {
    const whole = Buffer.from(archive('authrim-main', { 'package.json': '{}' }));
    whole[whole.length - 8] ^= 0xff; // CRC32
    stubFetch(whole);
    const target = join(dir, 'source');
    await expect(
      downloadTarball({ targetDir: target, repository: 'o/r', gitRef: 'main' })
    ).rejects.toThrow('Failed to download tarball');
    expect(existsSync(target)).toBe(false);
  });
});

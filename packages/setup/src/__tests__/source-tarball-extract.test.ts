import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SOURCE_DOWNLOAD_IDLE_TIMEOUT_MS,
  SOURCE_DOWNLOAD_TOTAL_TIMEOUT_MS,
  downloadTarball,
} from '../core/source';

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
  describe('body timeouts', () => {
    beforeEach(() => {
      // Only the timers: the extraction itself still needs real file I/O and immediates.
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
      });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    /** Sends `first`, then `drip` one byte at a time every `dripMs`, and never ends. */
    const slowBody = (first: Uint8Array, drip: Uint8Array = new Uint8Array(), dripMs = 0) => {
      let timer: ReturnType<typeof setInterval> | undefined;
      let sent = 0;
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(first);
          if (drip.length > 0) {
            timer = setInterval(() => {
              if (sent < drip.length) controller.enqueue(drip.subarray(sent, ++sent));
            }, dripMs);
          }
        },
        cancel() {
          clearInterval(timer);
        },
      });
    };

    const run = (body: ReadableStream<Uint8Array>) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) =>
          String(url).includes('/archive/')
            ? new Response(body, { status: 200 })
            : new Response('{}', { status: 404 })
        )
      );
      const target = join(dir, 'source');
      let settled = false;
      const result = downloadTarball({ targetDir: target, repository: 'o/r', gitRef: 'main' });
      result.then(
        () => (settled = true),
        () => (settled = true)
      );
      return { target, result, isSettled: () => settled };
    };

    /** Move the fake clock forward in steps, letting real I/O and immediates run in between. */
    /**
     * Moves the fake clock a second at a time until the download settles. The extraction does
     * real file I/O, so on a busy machine a chunk can still be in flight when the fake clock has
     * already passed `maxMs`: the idle timer is then armed late and needs the clock to keep
     * moving. The bound is therefore on real time, not on the fake clock.
     */
    async function advanceUntilSettled(isSettled: () => boolean, maxMs: number) {
      const realDeadline = performance.now() + 10_000;
      while (!isSettled() && performance.now() < realDeadline) {
        await vi.advanceTimersByTimeAsync(1000);
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      if (!isSettled()) {
        throw new Error(
          `download did not settle within 10 s of real time (fake budget ${maxMs} ms)`
        );
      }
    }

    const archiveBytes = () => new Uint8Array(archive('authrim-main', { 'a.txt': 'hello' }));

    it('aborts a download that stops sending data', async () => {
      const bytes = archiveBytes();
      // everything but the gzip trailer: the stream never completes
      const { target, result, isSettled } = run(slowBody(bytes.subarray(0, bytes.length - 8)));
      const assertion = expect(result).rejects.toThrow(/stalled/);
      await advanceUntilSettled(isSettled, SOURCE_DOWNLOAD_IDLE_TIMEOUT_MS * 2);
      await assertion;
      expect(existsSync(target)).toBe(false);
    });

    it('aborts a download that keeps dripping past the total limit', async () => {
      const bytes = archiveBytes();
      // a valid archive, one byte every half idle period: it never goes idle, but never ends in time
      const dripMs = SOURCE_DOWNLOAD_IDLE_TIMEOUT_MS / 2;
      expect(bytes.length * dripMs).toBeGreaterThan(SOURCE_DOWNLOAD_TOTAL_TIMEOUT_MS);
      const { target, result, isSettled } = run(slowBody(new Uint8Array(), bytes, dripMs));
      const assertion = expect(result).rejects.toThrow(/maximum duration/);
      await advanceUntilSettled(isSettled, SOURCE_DOWNLOAD_TOTAL_TIMEOUT_MS * 2);
      await assertion;
      expect(existsSync(target)).toBe(false);
    });
  });
});

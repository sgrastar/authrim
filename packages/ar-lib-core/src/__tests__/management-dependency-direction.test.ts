import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// ar-management depends on ar-lib-core, never the other way: the account store, key and event
// target ports are declared here and implemented by each runtime.
const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sourceExtension = /\.(?:js|mjs|cjs|ts|tsx|mts|cts)$/u;
const specifierPatterns = [
  /\bfrom\s*(['"])([^'"]+)\1/gu,
  /\bimport\s*(['"])([^'"]+)\1/gu,
  /\bimport\s*\(\s*(['"])([^'"]+)\1\s*\)/gu,
  /\brequire\s*\(\s*(['"])([^'"]+)\1\s*\)/gu,
];

async function listSourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) return listSourceFiles(fullPath);
      if (entry.isFile() && sourceExtension.test(entry.name)) return [fullPath];
      return [];
    })
  );
  return nested.flat();
}

function namesManagement(file: string, specifier: string): boolean {
  if (/^@authrim\/ar-management(?:\/|$)/u.test(specifier)) return true;
  if (!specifier.startsWith('.')) return false;
  const resolved = path.resolve(path.dirname(file), specifier);
  return resolved.split(path.sep).includes('ar-management');
}

describe('ar-lib-core dependency direction', () => {
  it('never imports ar-management', async () => {
    const files = await listSourceFiles(sourceRoot);
    expect(files.length).toBeGreaterThan(100);
    const violations: string[] = [];
    await Promise.all(
      files.map(async (file) => {
        const source = await readFile(file, 'utf8');
        for (const pattern of specifierPatterns) {
          for (const match of source.matchAll(pattern)) {
            if (namesManagement(file, match[2])) {
              violations.push(`${path.relative(sourceRoot, file)}: ${match[2]}`);
            }
          }
        }
      })
    );
    expect(violations.sort()).toEqual([]);
  });
});

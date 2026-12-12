import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cfNotInstalledMessage } from '../core/cf-cli.js';
import {
  cfUnavailableGuidance,
  nvmInstalledNodeVersions,
} from '../core/cf-unavailable-guidance.js';

const unsupported = '24.11.1';
const error = new Error(cfNotInstalledMessage(unsupported));

describe('cfUnavailableGuidance', () => {
  it('names an installed Node.js that cf supports and the commands to run again', () => {
    const text = cfUnavailableGuidance({
      error,
      locale: 'ja',
      nodeVersion: unsupported,
      env: { NVM_DIR: '/nvm', npm_lifecycle_event: 'setup:status', INIT_CWD: '/repo' },
      cwd: '/repo',
      args: ['status', '--env', 'my env'],
      installedNodeVersions: ['24.11.1', '22.23.5', '22.23.4'],
    });
    expect(text).toContain('この Node.js (24.11.1) では cf CLI が動きません');
    expect(text).toContain('nvm use 22.23.5');
    expect(text).toContain('pnpm install');
    expect(text).toContain("AUTHRIM_CLOUDFLARE_CLI=wrangler pnpm run setup status --env 'my env'");
    expect(text).not.toContain('cf_cli_not_installed');
  });

  it('offers an install when nvm has no supported Node.js', () => {
    const text = cfUnavailableGuidance({
      error,
      locale: 'en',
      nodeVersion: unsupported,
      env: { NVM_DIR: '/nvm' },
      installedNodeVersions: ['24.11.1', '22.12.0'],
    });
    expect(text).toContain('nvm install 22');
    expect(text).toContain('export AUTHRIM_CLOUDFLARE_CLI=wrangler');
    expect(text).toContain('(run the same command again)');
    expect(text).not.toContain('pnpm install');
  });

  it('gives no nvm command without nvm', () => {
    const text = cfUnavailableGuidance({
      error,
      locale: 'en',
      nodeVersion: unsupported,
      env: {},
      installedNodeVersions: [],
    });
    expect(text).toContain('Install a supported Node.js');
    expect(text).not.toContain('nvm ');
  });

  it('asks for a reinstall when Node.js is supported and cf is missing', () => {
    const text = cfUnavailableGuidance({
      error: new Error(cfNotInstalledMessage('22.23.5')),
      locale: 'en',
      nodeVersion: '22.23.5',
      env: { npm_lifecycle_event: 'setup' },
      cwd: '/repo',
      args: [],
    });
    expect(text).toContain('the cf CLI is not installed');
    expect(text).toContain('pnpm install');
    expect(text).not.toContain('nvm');
  });

  it('names the checkout when the run did not start in it', () => {
    const text = cfUnavailableGuidance({
      error,
      locale: 'en',
      nodeVersion: unsupported,
      env: { npm_lifecycle_event: 'setup', INIT_CWD: '/work' },
      cwd: '/work/authrim',
      args: [],
      installedNodeVersions: [],
    });
    expect(text).toContain('pnpm --dir /work/authrim install');
    expect(text).not.toContain('pnpm run setup');
  });

  it('leaves other errors to the caller', () => {
    expect(
      cfUnavailableGuidance({ error: new Error('cf_not_logged_in'), locale: 'en' })
    ).toBeNull();
  });
});

describe('nvmInstalledNodeVersions', () => {
  let dir: string | null = null;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  it('lists nvm versions newest first and ignores other entries', () => {
    dir = mkdtempSync(join(tmpdir(), 'nvm-'));
    for (const name of ['v22.23.4', 'v24.11.1', 'v22.23.5', 'notes']) {
      mkdirSync(join(dir, 'versions', 'node', name), { recursive: true });
    }
    expect(nvmInstalledNodeVersions({ NVM_DIR: dir })).toEqual(['24.11.1', '22.23.5', '22.23.4']);
  });

  it('is empty without nvm', () => {
    expect(nvmInstalledNodeVersions({})).toEqual([]);
  });
});

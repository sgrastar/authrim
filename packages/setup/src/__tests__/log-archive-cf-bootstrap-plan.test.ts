import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ pending: vi.fn(), evidence: vi.fn() }));

vi.mock('../core/pending-control-bootstrap.js', async (original) => ({
  ...(await original<typeof import('../core/pending-control-bootstrap.js')>()),
  loadPendingBootstrap: mocks.pending,
}));
vi.mock('../core/log-archive-secrets.js', async (original) => ({
  ...(await original<typeof import('../core/log-archive-secrets.js')>()),
  loadStagedLogArchiveEvidence: mocks.evidence,
}));

const { planSetupIssuedLogArchiveBootstrap } =
  await import('../core/log-archive-token-issuance.js');

const input = { baseDir: '/base', environment: 'prod', keysDir: '/keys' };

beforeEach(() => {
  mocks.pending.mockReset().mockResolvedValue(null);
  mocks.evidence.mockReset().mockResolvedValue(null);
});

describe('planSetupIssuedLogArchiveBootstrap', () => {
  it('issues for a first round', async () => {
    await expect(planSetupIssuedLogArchiveBootstrap(input)).resolves.toEqual({ kind: 'issue' });
    expect(mocks.evidence).toHaveBeenCalledWith('/base', 'prod', '/keys');
  });

  it('refuses when staged tokens exist without a pending round', async () => {
    mocks.evidence.mockResolvedValue({ bootstrapRevoked: true });
    await expect(planSetupIssuedLogArchiveBootstrap(input)).resolves.toEqual({ kind: 'refuse' });
  });

  it('reuses the stored token for a revoked round that only needs its local finish', async () => {
    mocks.pending.mockResolvedValue({
      phase: 'issued',
      bootstrapRevoked: true,
      bootstrapToken: 'stored-bootstrap',
      recoveryToken: null,
    });
    await expect(planSetupIssuedLogArchiveBootstrap(input)).resolves.toEqual({
      kind: 'reuse',
      token: 'stored-bootstrap',
    });
    mocks.pending.mockResolvedValue({
      phase: 'issued',
      bootstrapRevoked: false,
      bootstrapToken: 'stored-bootstrap',
      recoveryToken: { token: 'stored-recovery', tokenId: 'r' },
    });
    mocks.evidence.mockResolvedValue({ bootstrapRevoked: true });
    await expect(planSetupIssuedLogArchiveBootstrap(input)).resolves.toEqual({
      kind: 'reuse',
      token: 'stored-recovery',
    });
  });

  it('issues a recovery token for an interrupted round', async () => {
    mocks.pending.mockResolvedValue({
      phase: 'creating',
      bootstrapRevoked: false,
      bootstrapToken: 'stored-bootstrap',
      recoveryToken: null,
    });
    mocks.evidence.mockResolvedValue({ bootstrapRevoked: false });
    await expect(planSetupIssuedLogArchiveBootstrap(input)).resolves.toEqual({ kind: 'issue' });
    mocks.pending.mockResolvedValue({
      phase: 'issued',
      bootstrapRevoked: false,
      bootstrapToken: 'stored-bootstrap',
      recoveryToken: null,
    });
    await expect(planSetupIssuedLogArchiveBootstrap(input)).resolves.toEqual({ kind: 'issue' });
  });
});

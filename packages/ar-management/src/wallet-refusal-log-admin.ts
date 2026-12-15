/**
 * The record of refused wallet attestations, a diagnostic for adding a wallet type to the
 * allowlist. Served beside the administrator's own wallet credentials, for their home tenant:
 * - GET    /api/admin/me/wallet-credentials/refusals         : the record
 * - POST   /api/admin/me/wallet-credentials/refusals/capture : open a capture window
 * - DELETE /api/admin/me/wallet-credentials/refusals         : close it and forget
 *
 * The route gate asks for admin:settings:read to read and admin:settings:write to change; the
 * caller (the wallet credential router) resolves and verifies the home tenant. The record holds
 * what unauthenticated requests said about themselves; it is shown as data and decides nothing.
 * Opening a window is audited: it makes the tenant keep such data for a while.
 */
import type { Context } from 'hono';
import type { Env, WalletRefusalLog } from '@authrim/ar-lib-core';
import {
  clearWalletRefusalLog,
  getLogger,
  loadWalletRefusalLog,
  startWalletRefusalCapture,
} from '@authrim/ar-lib-core';
import { writeAdminAuditLog } from './admin-shared';

// Any route context of this Worker: the wallet credential router adds its own variables.
type WorkerEnv = { Bindings: Env };

/** The logger reads only the bindings; the router's own variables do not matter to it. */
function logOf<E extends WorkerEnv>(c: Context<E>) {
  return getLogger(c as unknown as Context<WorkerEnv>).module('WALLET_ALLOWLIST');
}

export interface WalletRefusalScope {
  tenantId: string;
  /** Whether the caller may open a window and clear the record (the console hides the buttons). */
  canManage: boolean;
}

function view(log: WalletRefusalLog, scope: WalletRefusalScope, now: number) {
  return {
    can_manage: scope.canManage,
    capturing: log.captureUntil > now,
    capture_until: log.captureUntil,
    items: log.items.map((item) => ({
      at: item.at,
      endpoint: item.endpoint,
      reason: item.reason,
      client_id: item.clientId,
      ...(item.redirectUri ? { redirect_uri: item.redirectUri } : {}),
      ...(item.userAgent ? { user_agent: item.userAgent } : {}),
      ...(item.attestation
        ? {
            attestation: {
              ...(item.attestation.alg ? { alg: item.attestation.alg } : {}),
              ...(item.attestation.typ ? { typ: item.attestation.typ } : {}),
              ...(item.attestation.iss ? { iss: item.attestation.iss } : {}),
              ...(item.attestation.sub ? { sub: item.attestation.sub } : {}),
              x5c_count: item.attestation.x5cCount,
              certificates: item.attestation.certificates.map((certificate) => ({
                sha256: certificate.sha256,
                certificate: certificate.certificate,
                subject_common_names: certificate.subjectCommonNames,
                is_ca: certificate.isCA,
                self_issued: certificate.selfIssued,
                not_after: certificate.notAfter,
              })),
            },
          }
        : {}),
    })),
  };
}

function answer<E extends WorkerEnv>(
  c: Context<E>,
  log: WalletRefusalLog,
  scope: WalletRefusalScope
) {
  c.header('Cache-Control', 'no-store');
  return c.json(view(log, scope, Date.now()));
}

export async function walletRefusalLogGet<E extends WorkerEnv>(
  c: Context<E>,
  scope: WalletRefusalScope
) {
  try {
    return answer(c, await loadWalletRefusalLog(c.env, scope.tenantId), scope);
  } catch (error) {
    logOf(c).error('Failed to read the refusal record', { action: 'read' }, error as Error);
    // Not "nothing recorded": the console keeps what it shows and reads again.
    return c.json(
      { error: 'temporarily_unavailable', error_description: 'The record cannot be read' },
      503
    );
  }
}

export async function walletRefusalCaptureStart<E extends WorkerEnv>(
  c: Context<E>,
  scope: WalletRefusalScope
) {
  const log = logOf(c);
  try {
    const started = await startWalletRefusalCapture(c.env, scope.tenantId);
    await writeAdminAuditLog(c, {
      action: 'wallet_allowlist.refusal_capture_started',
      resourceType: 'wallet_allowlist',
      resourceId: scope.tenantId,
      result: 'success',
      metadata: { captureUntil: started.captureUntil },
    });
    return answer(c, started, scope);
  } catch (error) {
    log.error('Failed to open the refusal capture window', { action: 'capture' }, error as Error);
    return c.json(
      { error: 'server_error', error_description: 'The record cannot be written' },
      500
    );
  }
}

export async function walletRefusalLogClear<E extends WorkerEnv>(
  c: Context<E>,
  scope: WalletRefusalScope
) {
  const log = logOf(c);
  try {
    await clearWalletRefusalLog(c.env, scope.tenantId);
    await writeAdminAuditLog(c, {
      action: 'wallet_allowlist.refusal_log_cleared',
      resourceType: 'wallet_allowlist',
      resourceId: scope.tenantId,
      result: 'success',
      metadata: {},
    });
    return answer(c, { version: 1, captureUntil: 0, items: [] }, scope);
  } catch (error) {
    log.error('Failed to clear the refusal record', { action: 'clear' }, error as Error);
    return c.json(
      { error: 'server_error', error_description: 'The record cannot be written' },
      500
    );
  }
}

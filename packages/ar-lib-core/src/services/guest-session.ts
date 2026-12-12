import type { Context } from 'hono';
import type { Env } from '../types/env';
import type { Session } from '../durable-objects/SessionStore';
import { getTenantIdFromContext } from '../middleware/request-context';
import { resolveAccountDataContextFromHono } from './runtime-data-context';
import { createAccountAuthContextFromHono } from '../context/hono-context';
import { derivePrimaryGuestDevice, parseGuestDevicesJson } from '../repositories/guest-lifecycle';

export const GUEST_RESUME_COOKIE = 'authrim_guest_resume';

/** Revoke the stored bearer credential before deleting its session. Natural expiry never calls this. */
export async function revokeGuestResumeForSession(
  c: Context<{ Bindings: Env }>,
  session: Session | null
): Promise<void> {
  if (session?.data?.guest_resume_credential !== true) return;
  try {
    const tenantId = getTenantIdFromContext(c);
    const hash = session.data.guest_resume_credential_hash;
    if (
      session.tenantId !== tenantId ||
      !session.userId ||
      typeof hash !== 'string' ||
      !/^[a-f0-9]{64}$/.test(hash)
    ) {
      throw new Error('guest_resume_session_invalid');
    }
    await resolveAccountDataContextFromHono(c, session.userId);
    const { coreAdapter } = createAccountAuthContextFromHono(c, tenantId);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const current = await coreAdapter.queryOne<{
        phase: string;
        primary_device_id: string | null;
        primary_resume_credential_hash: string | null;
        devices_json: string;
        created_at: number | string;
        updated_at: number | string;
      }>(
        `SELECT phase, primary_device_id, primary_resume_credential_hash, devices_json, created_at, updated_at
           FROM guest_accounts
          WHERE tenant_id = ? AND user_id = ?`,
        [tenantId, session.userId],
        { consistencyClass: 'primary_required' }
      );
      if (!current || ['deleting', 'deleted'].includes(current.phase)) return;
      const devices = parseGuestDevicesJson(current.devices_json, current);
      const changed = devices.some((d) => d.resume_credential_hash === hash && d.is_active === 1);
      if (!changed && current.primary_resume_credential_hash !== hash) return;
      const nextDevices = devices.map((d) =>
        d.resume_credential_hash === hash ? { ...d, is_active: 0 as const } : d
      );
      const { primaryDeviceId, primaryResumeCredentialHash } =
        derivePrimaryGuestDevice(nextDevices);
      const prevPrimaryClause =
        current.primary_resume_credential_hash === null
          ? 'primary_resume_credential_hash IS NULL'
          : 'primary_resume_credential_hash = ?';
      const updated = await coreAdapter.execute(
        `UPDATE guest_accounts
            SET devices_json = ?,
                primary_device_id = ?,
                primary_resume_credential_hash = ?
          WHERE tenant_id = ? AND user_id = ?
            AND phase NOT IN ('deleting', 'deleted')
            AND devices_json = ?
            AND ${prevPrimaryClause}`,
        [
          JSON.stringify(nextDevices),
          primaryDeviceId,
          primaryResumeCredentialHash,
          tenantId,
          session.userId,
          current.devices_json,
          ...(current.primary_resume_credential_hash === null
            ? []
            : [current.primary_resume_credential_hash]),
        ]
      );
      if (updated.rowsAffected === 1) return;
    }
    throw new Error('guest_resume_revocation_conflict');
  } catch {
    throw new Error('guest_resume_revocation_failed');
  }
}

/**
 * The admin step-up gate of the management routes: the shared gate in ar-lib-core with the hooks
 * that find, record and report two-person approvals (L3). The hooks live in ar-lib-core too, so
 * ar-saml's routes use the very same ones (this package depends on ar-saml, not the reverse).
 */
import {
  createAdminStepUpGateHooks,
  requireAdminStepUp as requireSharedAdminStepUp,
  type AdminStepUpGateContext,
  type AdminStepUpOperationDescriptor,
} from '@authrim/ar-lib-core';

export { refuseAdminFreshAuth } from '@authrim/ar-lib-core';

/** Returns null when the request may go ahead, or the response refusing it. */
export function requireAdminStepUp(
  c: AdminStepUpGateContext,
  descriptor: AdminStepUpOperationDescriptor,
  now: number = Date.now()
): Promise<Response | null> {
  return requireSharedAdminStepUp(c, descriptor, now, createAdminStepUpGateHooks());
}

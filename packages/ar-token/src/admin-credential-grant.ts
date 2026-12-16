/**
 * The administrator credential grant is the `admin_credential` case of the wallet credential grant
 * (`wallet-credential-grant.ts`). These names stay so no importer changes path.
 */
import type { Context } from 'hono';
import type { Env } from '@authrim/ar-lib-core';
import {
  issueWalletCredentialGrantToken,
  type WalletCredentialGrantInput,
  type WalletCredentialGrantResult,
} from './wallet-credential-grant';

export {
  ADMIN_CREDENTIAL_GRANT_SCOPE,
  isAdminCredentialGrantScope,
} from './wallet-credential-grant';

export type AdminCredentialGrantInput = Omit<WalletCredentialGrantInput, 'purpose' | 'subjectType'>;
export type AdminCredentialGrantResult = WalletCredentialGrantResult;

export function issueAdminCredentialGrantToken(
  c: Context<{ Bindings: Env }>,
  input: AdminCredentialGrantInput
): Promise<AdminCredentialGrantResult> {
  return issueWalletCredentialGrantToken(c, {
    ...input,
    purpose: 'admin_credential',
    subjectType: 'admin_user',
  });
}

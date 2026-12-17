/**
 * Credential Enrolment Settings Category
 *
 * Platform- and tenant-scoped settings for the single-use links an administrator issues so an
 * existing end user can register a passkey.
 * API: GET/PATCH /api/admin/tenants/:tenantId/settings/credential-enrolment
 */

import type { CategoryMeta, SettingMeta } from '../../utils/settings-manager';

export interface CredentialEnrolmentSettings {
  'credential-enrolment.link_ttl_seconds': number;
  'credential-enrolment.min_issued_at_ms': number;
}

export const CREDENTIAL_ENROLMENT_SETTINGS_META: Record<
  keyof CredentialEnrolmentSettings,
  SettingMeta
> = {
  'credential-enrolment.link_ttl_seconds': {
    key: 'credential-enrolment.link_ttl_seconds',
    type: 'number',
    default: 86400,
    envKey: 'CREDENTIAL_ENROLMENT_LINK_TTL_SECONDS',
    envNumber: 'strict-in-range',
    label: 'Enrolment Link Lifetime',
    description:
      'Seconds a passkey enrolment link stays usable after an administrator issues it. Shorter is safer.',
    min: 300,
    max: 604800,
    integer: true,
    unit: 's',
    visibility: 'admin',
  },
  'credential-enrolment.min_issued_at_ms': {
    key: 'credential-enrolment.min_issued_at_ms',
    type: 'number',
    default: 0,
    envKey: 'CREDENTIAL_ENROLMENT_MIN_ISSUED_AT_MS',
    envNumber: 'strict-in-range',
    label: 'Refuse Links Issued Before',
    description:
      'Passkey enrolment links issued before this instant (milliseconds since the Unix epoch) are refused. Raise it after moving to another data centre so links issued by the previous one stop working. 0 refuses none.',
    min: 0,
    integer: true,
    unit: 'ms',
    visibility: 'admin',
  },
};

export const CREDENTIAL_ENROLMENT_CATEGORY_META: CategoryMeta = {
  category: 'credential-enrolment',
  label: 'Credential Enrolment',
  description: 'Passkey enrolment links issued by administrators',
  settings: CREDENTIAL_ENROLMENT_SETTINGS_META,
};

export const CREDENTIAL_ENROLMENT_DEFAULTS: CredentialEnrolmentSettings = {
  'credential-enrolment.link_ttl_seconds': 86400,
  'credential-enrolment.min_issued_at_ms': 0,
};

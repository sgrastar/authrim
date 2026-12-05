import { describe, expect, it } from 'vitest';
import {
  OPTIONAL_DEPLOY_SECRET_NAMES,
  SECRET_KEY_FILES,
  getMissingRequiredDeploySecrets,
  getSecretNamesForWorker,
} from '../core/secrets.js';

const NAME = 'LOG_ARCHIVE_R2_SQL_READ_TOKEN';

describe('R2 SQL read token distribution', () => {
  it('is an optional secret with its own key file, delivered to ar-management only', () => {
    expect(OPTIONAL_DEPLOY_SECRET_NAMES).toContain(NAME);
    expect(SECRET_KEY_FILES[NAME]).toBe('log_archive_r2_sql_read_token.txt');
    expect(getSecretNamesForWorker('ar-management')).toContain(NAME);
    expect(getSecretNamesForWorker('ar-auth')).not.toContain(NAME);
  });

  it('is never a missing required secret, so a deploy without it stays valid', () => {
    expect(getMissingRequiredDeploySecrets({}, ['ar-management'])).not.toContain(NAME);
  });
});

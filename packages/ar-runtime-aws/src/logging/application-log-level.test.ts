import { getLoggerConfig, setLoggerConfig } from '@authrim/ar-lib-core/utils/logger';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyServingApplicationLogLevel,
  servingApplicationLogLevel,
} from './application-log-level';

describe('the application log level of a serving function', () => {
  const before = getLoggerConfig();
  afterEach(() => setLoggerConfig(before));

  it('is warn unless LOG_LEVEL names a level', () => {
    expect(servingApplicationLogLevel({})).toBe('warn');
    expect(servingApplicationLogLevel({ LOG_LEVEL: '' })).toBe('warn');
    expect(servingApplicationLogLevel({ LOG_LEVEL: 'INFO' })).toBe('warn');
    expect(servingApplicationLogLevel({ LOG_LEVEL: 'verbose' })).toBe('warn');
  });

  it('follows LOG_LEVEL when it names a level', () => {
    for (const level of ['debug', 'info', 'warn', 'error'] as const)
      expect(servingApplicationLogLevel({ LOG_LEVEL: level })).toBe(level);
  });

  it('sets the logger and leaves its other settings alone', () => {
    setLoggerConfig({ level: 'info', hashUserId: false });
    applyServingApplicationLogLevel({});
    expect(getLoggerConfig()).toMatchObject({ level: 'warn', hashUserId: false });
  });
});

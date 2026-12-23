import { getLoggerConfig, setLoggerConfig, type LogLevel } from '@authrim/ar-lib-core/utils/logger';

const LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];

/** The application logger's level on a serving function when `LOG_LEVEL` does not name one. */
export const SERVING_APPLICATION_LOG_LEVEL: LogLevel = 'warn';

/**
 * The level Lambda lets through on a serving function (`ApplicationLogLevel` in its template).
 *
 * The request line is written at this level, so the function's own filter has to admit it: Lambda
 * drops a JSON line whose `level` is below the function's `ApplicationLogLevel` before it reaches
 * the log group. The application logger is held at `SERVING_APPLICATION_LOG_LEVEL` in the
 * function itself instead, which keeps its output what it was under a `WARN` filter.
 */
export const SERVING_LAMBDA_LOG_LEVEL = 'INFO';

/** `LOG_LEVEL` when it names a level, else the serving default (an unknown value is not a level). */
export function servingApplicationLogLevel(environment: {
  LOG_LEVEL?: string | undefined;
}): LogLevel {
  const requested = environment.LOG_LEVEL;
  return LEVELS.find((level) => level === requested) ?? SERVING_APPLICATION_LOG_LEVEL;
}

/**
 * Hold the application logger of a serving function at its level. `setLoggerConfig` starts from
 * the defaults, so the current settings are passed back with the level.
 */
export function applyServingApplicationLogLevel(environment: {
  LOG_LEVEL?: string | undefined;
}): void {
  setLoggerConfig({ ...getLoggerConfig(), level: servingApplicationLogLevel(environment) });
}

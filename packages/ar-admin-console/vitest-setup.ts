import '@testing-library/jest-dom/vitest';
import { beforeEach } from 'vitest';
import { FULL_API_SURFACE, resetApiSurface } from './src/lib/api/api-surface';
import { resetRequestSchedule } from './src/lib/api/request-schedule';

// Each test starts with the whole Admin API served (so no test has to answer the read of the
// served routes) and with no request of an earlier test still holding a place.
beforeEach(() => {
	resetApiSurface(FULL_API_SURFACE);
	resetRequestSchedule();
});

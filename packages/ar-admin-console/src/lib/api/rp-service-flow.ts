import { adminFetch, API_BASE_URL } from './admin-request';
import { createRpServiceFlowClient } from './rp-service-flow-client';
export type { RpServiceFlowClient, RpServiceFlowDefinition } from './rp-service-flow-client';
export const httpRpServiceFlow = createRpServiceFlowClient(adminFetch, API_BASE_URL);

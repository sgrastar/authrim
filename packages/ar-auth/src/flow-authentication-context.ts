import type { Session } from '@authrim/ar-lib-core';

export const FLOW_AUTHORIZATION_HEADER = 'X-Authrim-Flow-Authorization';
export const FLOW_SESSION_CONTEXT = 'serviceFlowSession';

declare module 'hono' {
  interface ContextVariableMap {
    serviceFlowSession: Session | undefined;
  }
}

export type RuntimeChallengeStore = Pick<
  import('@authrim/ar-lib-core/durable-objects/ChallengeStore').ChallengeStore,
  'getChallengeRpc' | 'storeChallengeRpc' | 'consumeChallengeRpc' | 'deleteChallengeRpc'
>;

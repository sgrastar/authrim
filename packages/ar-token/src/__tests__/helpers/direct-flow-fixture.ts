import { createHash } from 'node:crypto';
/** A saved RP login definition and its completed interaction for token-grant unit fixtures. */
export function directFlowFixtureRow(sql: string, clientId = 'public-client-001') {
  if (!sql.includes('FROM flow_assignments') && !sql.includes('FROM flow_interactions'))
    return null;
  return {
    runtime_snapshot_json: JSON.stringify({
      flow_kind: 'login',
      ui: {
        steps: [
          {
            component: 'authentication_method_selector',
            config: { authentication_profile_ref: 'default', session_profile_ref: 'default' },
          },
        ],
      },
    }),
    kind: 'login',
    state: 'completed',
    expires_at: Math.floor(Date.now() / 1000) + 600,
    user_id: 'user-001',
    context_json: JSON.stringify({
      completed_result: {
        session_hash: createHash('sha256')
          .update('default:direct-flow:flow-session')
          .digest('base64url'),
      },
    }),
    client_id: clientId,
    saml_sp_id: null,
  };
}

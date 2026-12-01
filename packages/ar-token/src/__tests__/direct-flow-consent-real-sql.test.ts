import { createHash } from 'node:crypto';
import {
  mocks,
  resetHarness,
  useCodeStore,
  postToken,
  pkceChallenge,
  DIRECT_AUTH_GRANT_TYPE,
  DIRECT_AUTH_REDIRECT_URI,
  VERIFIER,
} from './helpers/mut-authcode-harness';
import { expect, it } from 'vitest';
import { createAuthCodeData, createPublicClient } from './helpers/fixtures';
import { migrate, type SqliteDatabase } from './helpers/real-sql';
it('rejects direct tokens before required consent completes', async () => {
  const env = resetHarness();
  const client = createPublicClient();
  const raw = migrate('core') as SqliteDatabase & { close(): void };
  try {
    const source = raw
      .prepare(
        `SELECT a.flow_id,f.published_version_id AS version,v.runtime_snapshot_json FROM flow_assignments a JOIN flows f ON f.id=a.flow_id JOIN flow_versions v ON v.id=f.published_version_id WHERE a.tenant_id='default' AND a.target_type='tenant' AND a.flow_kind='login'`
      )
      .get() as { flow_id: string; version: string; runtime_snapshot_json: string };
    const { buildLoginFlowEditor, defaultLoginFlowSpec } = await import('@authrim/ar-lib-core');
    const compiler = new URL('../../../ar-management/src/admin-flows.ts', import.meta.url).pathname;
    const { buildRuntimeFromEditor } = (await import(compiler)) as {
      buildRuntimeFromEditor(
        id: string,
        kind: 'login',
        editor: import('@authrim/ar-lib-core').FlowEditorState
      ): import('@authrim/ar-lib-core').FlowRuntimeContract;
    };
    const editor = buildLoginFlowEditor({
      ...defaultLoginFlowSpec(),
      consents: [{ statements: [{ statement_id: 'review-terms', required: true }] }],
    });
    const runtime = buildRuntimeFromEditor(source.flow_id, 'login', editor);
    const consentNode = editor.nodes.find(
      (node: { type: string; id: string }) =>
        node.type === 'consent' && String(node.id).includes('oidc')
    );
    if (!consentNode) throw new Error('Missing compiled consent node');
    const pendingStep = consentNode.id + ':step';
    raw
      .prepare(
        `INSERT INTO consent_statements(id,tenant_id,slug,category,created_at,updated_at) VALUES ('review-terms','default','review-terms','terms_of_service',1,1)`
      )
      .run();
    raw
      .prepare(
        `INSERT INTO consent_statement_versions(id,tenant_id,statement_id,version,effective_at,is_current,status,created_at,updated_at) VALUES ('review-terms-v1','default','review-terms','1',1,1,'active',1,1)`
      )
      .run();
    raw
      .prepare('UPDATE flow_versions SET runtime_snapshot_json=?,editor_snapshot_json=? WHERE id=?')
      .run(JSON.stringify(runtime), JSON.stringify(editor), source.version);
    raw
      .prepare(
        `INSERT INTO flow_assignments(id,tenant_id,target_type,target_id,flow_kind,flow_id,enabled,created_at,updated_at) VALUES ('review-assignment','default','oidc_client',?,'login',?,1,1,1)`
      )
      .run(client.client_id, source.flow_id);
    raw
      .prepare(
        `INSERT INTO flow_interactions(id,tenant_id,flow_id,flow_version_id,client_id,state,current_step_id,contract_hash,signature,expires_at,created_at,updated_at,context_json) VALUES ('review-token','default',?,?,?,'active','required-consent','hash','sig',?,1,1,'{}')`
      )
      .run(source.flow_id, source.version, client.client_id, Math.floor(Date.now() / 1000) + 600);
    raw
      .prepare("UPDATE flow_interactions SET current_step_id=? WHERE id='review-token'")
      .run(pendingStep);
    const d1 = {
      prepare(sql: string) {
        let params: unknown[] = [];
        const statement = {
          bind(...p: unknown[]) {
            params = p;
            return statement;
          },
          async first() {
            return raw.prepare(sql).get(...params) ?? null;
          },
          async all() {
            return { success: true, results: raw.prepare(sql).all(...params) };
          },
          async run() {
            return {
              success: true,
              meta: { changes: Number(raw.prepare(sql).run(...params).changes) },
            };
          },
        };
        return statement;
      },
    };
    env.TDB_TEST_CORE = d1 as never;
    mocks.getClientCached.mockResolvedValue(client);
    mocks.extractDPoPProof.mockReturnValue('proof');
    mocks.validateDPoPProof.mockResolvedValue({ valid: true, jkt: 'browser-jkt' });
    let sessionId = 'flow-session';
    let proofUserId = 'user-001';
    mocks.getChallengeStoreByChallengeId.mockResolvedValue({
      consumeChallengeRpc: async () => ({
        challenge: await pkceChallenge(VERIFIER),
        userId: proofUserId,
        metadata: {
          client_id: client.client_id,
          channel: 'browser',
          method: 'passkey',
          flow_final_artifact: true,
          flow_session_id: sessionId,
          runtime_interaction_id: 'review-token',
        },
      }),
    });
    useCodeStore(env, createAuthCodeData({ redirectUri: DIRECT_AUTH_REDIRECT_URI }));
    const result = await postToken(
      env,
      {
        grant_type: DIRECT_AUTH_GRANT_TYPE,
        direct_auth_artifact: 'review-artifact',
        client_id: client.client_id,
        code_verifier: VERIFIER,
        channel: 'browser',
      },
      { DPoP: 'proof' }
    );
    expect(mocks.createAccessToken).not.toHaveBeenCalled();
    raw.prepare("UPDATE flow_interactions SET state='expired' WHERE id='review-token'").run();
    mocks.createAccessToken.mockClear();
    const expired = await postToken(
      env,
      {
        grant_type: DIRECT_AUTH_GRANT_TYPE,
        direct_auth_artifact: 'review-artifact',
        client_id: client.client_id,
        code_verifier: VERIFIER,
        channel: 'browser',
      },
      { DPoP: 'proof' }
    );
    expect(expired.response.status).toBe(403);

    expect(result.response.status).toBe(403);
    expect(mocks.createAccessToken).not.toHaveBeenCalled();
    raw
      .prepare(
        "UPDATE flow_interactions SET state='completed',user_id='user-001',context_json=? WHERE id='review-token'"
      )
      .run(
        JSON.stringify({
          completed_result: {
            session_hash: createHash('sha256')
              .update('default:review-token:flow-session')
              .digest('base64url'),
          },
        })
      );
    const body = {
      grant_type: DIRECT_AUTH_GRANT_TYPE,
      direct_auth_artifact: 'review-artifact',
      client_id: client.client_id,
      code_verifier: VERIFIER,
      channel: 'browser',
    };
    const completed = await postToken(env, body, { DPoP: 'proof' });
    expect(completed.response.status).toBe(200);
    mocks.createAccessToken.mockClear();
    sessionId = 'different-session-of-the-same-user';
    expect((await postToken(env, body, { DPoP: 'proof' })).response.status).toBe(403);
    sessionId = 'flow-session';
    proofUserId = 'different-user';
    expect((await postToken(env, body, { DPoP: 'proof' })).response.status).toBe(403);
    expect(mocks.createAccessToken).not.toHaveBeenCalled();
  } finally {
    raw.close();
  }
});

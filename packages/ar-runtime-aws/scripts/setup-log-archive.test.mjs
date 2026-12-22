import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { parse } from 'yaml';
import {
  isLogArchiveEnabled,
  logArchiveAdminTaskRolesParameters,
  logArchiveFoundationParameters,
  logArchiveWorkloadParameters,
  normalizeSetupLogArchive,
} from './setup-log-archive.mjs';

const customTags = [
  ...['Ref', 'Sub', 'Condition', 'GetAZs'].map((name) => ({
    tag: `!${name}`,
    resolve: (value) => ({
      [name === 'Ref' || name === 'Condition' ? name : `Fn::${name}`]: value,
    }),
  })),
  { tag: '!GetAtt', resolve: (value) => ({ 'Fn::GetAtt': value.split('.') }) },
  ...['If', 'Not', 'Equals', 'And', 'Or', 'Select', 'Join'].map((name) => ({
    tag: `!${name}`,
    collection: 'seq',
    resolve: (value) => ({ [`Fn::${name}`]: value.toJSON() }),
  })),
];

async function loadTemplate(name) {
  const body = await readFile(new URL(`../deploy/${name}.yaml`, import.meta.url), 'utf8');
  return parse(body, { customTags });
}

test('setup-log-archive validates prerequisites and maps CloudFormation parameters with 0 fixed-cost defaults', () => {
  const base = {
    mode: 'new-environment',
    adminDatabase: { profile: 'setup' },
    adminAudit: {},
    controlDatabase: { profile: 'read_only' },
    stacks: {
      bootstrap: { disposition: 'create' },
      foundation: { disposition: 'create' },
      adminTaskRoles: { disposition: 'create' },
    },
  };

  assert.equal(normalizeSetupLogArchive(base), undefined);
  assert.equal(isLogArchiveEnabled(base), false);
  assert.deepEqual(logArchiveFoundationParameters(base), {});
  assert.deepEqual(
    logArchiveWorkloadParameters(base, () => 'unused'),
    {}
  );

  const enabled = { ...base, logArchive: {} };
  assert.deepEqual(normalizeSetupLogArchive(enabled), {});
  assert.equal(isLogArchiveEnabled(enabled), true);
  assert.deepEqual(logArchiveFoundationParameters(enabled), { LogArchiveBucket: 'enabled' });
  assert.deepEqual(
    logArchiveWorkloadParameters(enabled, () => 'fresh-123456789012-ap-northeast-1-logs'),
    { LogArchiveBucketName: 'fresh-123456789012-ap-northeast-1-logs' }
  );
  assert.deepEqual(
    logArchiveAdminTaskRolesParameters(enabled, {
      foundationStackName: 'fresh',
      foundationCfnServiceRoleName: 'fresh-bootstrap-foundation-cfn',
      runtimePermissionsBoundaryArn:
        'arn:aws:iam::123456789012:policy/authrim-dr/boundary/fresh-bootstrap-runtime-boundary',
    }),
    {
      FoundationStackName: 'fresh',
      FoundationCfnServiceRoleName: 'fresh-bootstrap-foundation-cfn',
      RuntimePermissionsBoundaryArn:
        'arn:aws:iam::123456789012:policy/authrim-dr/boundary/fresh-bootstrap-runtime-boundary',
    }
  );

  assert.throws(() => normalizeSetupLogArchive({ ...enabled, mode: 'existing-issuer' }), {
    code: 'aws_setup_log_archive_requires_new_environment',
  });
  assert.throws(() => normalizeSetupLogArchive({ ...enabled, logArchive: { unexpected: true } }), {
    code: 'aws_setup_log_archive_invalid',
  });
  assert.throws(() => normalizeSetupLogArchive({ ...enabled, controlDatabase: undefined }), {
    code: 'aws_setup_log_archive_prerequisites_missing',
  });
});

test('CloudFormation log archive templates keep serving RuntimeRole strictly read-only and isolate write/delete to AdminTaskRole', async () => {
  const [bootstrap, foundation, workload, taskRoles] = await Promise.all([
    loadTemplate('saml-idp-bootstrap-roles'),
    loadTemplate('saml-idp-foundation'),
    loadTemplate('saml-idp-workload'),
    loadTemplate('saml-idp-admin-task-roles'),
  ]);

  // Foundation creates no extra Interface VPC Endpoint for S3 logs (reuses free S3GatewayEndpoint).
  assert.equal(foundation.Resources.LogArchiveBucketResource.Condition, 'HasLogArchiveBucket');
  assert.equal(foundation.Resources.LogArchiveBucketResource.DeletionPolicy, 'Retain');
  assert.equal(foundation.Parameters.LogArchiveBucket.Default, 'disabled');

  // Bootstrap boundary caps log archive writes by lambda:SourceFunctionArn == ${WorkloadStackName}-admin-task.
  const boundaryStmts =
    bootstrap.Resources.RuntimePermissionsBoundary.Properties.PolicyDocument.Statement;
  const readStmt = boundaryStmts.find((s) => s.Sid === 'BoundLogArchiveReadOnly');
  const writeStmt = boundaryStmts.find((s) => s.Sid === 'BoundLogArchiveTaskWrite');
  assert.deepEqual(readStmt.Action, ['s3:GetObject', 's3:ListBucket']);
  assert.deepEqual(writeStmt.Action, [
    's3:PutObject',
    's3:DeleteObject',
    's3:AbortMultipartUpload',
  ]);
  assert.deepEqual(writeStmt.Condition, {
    ArnEquals: {
      'lambda:SourceFunctionArn': {
        'Fn::Sub':
          'arn:${AWS::Partition}:lambda:${AWS::Region}:${AWS::AccountId}:function:${WorkloadStackName}-admin-task',
      },
    },
  });

  // Workload keeps serving RuntimeFunction strictly on RuntimeRole (read-only) and isolates
  // AdminTaskRole (read/write) exclusively to AdminTaskFunction.
  assert.deepEqual(workload.Resources.RuntimeFunction.Properties.Role, {
    'Fn::GetAtt': ['RuntimeRole', 'Arn'],
  });
  assert.deepEqual(workload.Resources.AdminTaskFunction.Properties.Role, {
    'Fn::If': [
      'HasAdminTaskRole',
      { 'Fn::GetAtt': ['AdminTaskRole', 'Arn'] },
      { 'Fn::GetAtt': ['RuntimeRole', 'Arn'] },
    ],
  });
  assert.deepEqual(workload.Resources.RuntimeLogArchivePolicy.Properties.Roles, [
    { Ref: 'RuntimeRole' },
  ]);
  assert.deepEqual(
    workload.Resources.RuntimeLogArchivePolicy.Properties.PolicyDocument.Statement[0].Action,
    ['s3:GetObject', 's3:ListBucket']
  );
  assert.deepEqual(workload.Resources.AdminTaskLogArchivePolicy.Properties.Roles, [
    { Ref: 'AdminTaskRole' },
  ]);
  assert.deepEqual(
    workload.Resources.AdminTaskLogArchivePolicy.Properties.PolicyDocument.Statement[0].Action,
    ['s3:GetObject', 's3:PutObject', 's3:DeleteObject', 's3:AbortMultipartUpload', 's3:ListBucket']
  );

  // Admin task roles template attaches boundary-enforced AdminTaskRole management without wildcard resources.
  assert.equal(taskRoles.Resources.FoundationLogArchivePolicy.Condition, 'HasFoundationLogArchive');
  assert.equal(taskRoles.Resources.WorkloadAdminTaskRolePolicy.Condition, 'HasRuntimeBoundary');
  assert.ok(!/"Resource":"\*"/u.test(JSON.stringify(taskRoles.Resources)));
});

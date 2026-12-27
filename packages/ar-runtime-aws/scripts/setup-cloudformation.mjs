import { AwsSetupError, notExecuted } from './setup-aws-cli.mjs';
import { canonicalSetupJson, setupDigest } from './setup-execution-state.mjs';
import { INLINE_TEMPLATE_MAX_BYTES, templateUrl } from './setup-template-store.mjs';

const fail = (code) => {
  throw new AwsSetupError(`aws_setup_${code}`);
};
const complete = (status) =>
  ['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'IMPORT_COMPLETE'].includes(status);
const pending = (status) => typeof status === 'string' && status.endsWith('_IN_PROGRESS');
/** How often one stage sends its stack again after AWS failed on its own side. */
export const STACK_RETRY_LIMIT = 2;
/**
 * How long an operator stage waits before its first change set when AWS IAM has not yet finished
 * propagating a policy attached to OperatorRole by an immediately preceding bind stage (~20–30 s).
 */
export const OPERATOR_POLICY_PROPAGATION_TIMEOUT_MS = 60_000;
export const OPERATOR_POLICY_PROPAGATION_INTERVAL_MS = 3_000;

export async function withOperatorPolicyPropagation(propagationWait, action) {
  if (!propagationWait) return action();
  const now = propagationWait.now ?? Date.now;
  const sleep = propagationWait.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
  const timeoutMs = propagationWait.timeoutMs ?? OPERATOR_POLICY_PROPAGATION_TIMEOUT_MS;
  const intervalMs = propagationWait.intervalMs ?? OPERATOR_POLICY_PROPAGATION_INTERVAL_MS;
  const deadline = propagationWait.deadline ?? now() + timeoutMs;
  for (;;) {
    try {
      return await action();
    } catch (error) {
      if (error?.code !== 'aws_setup_access_denied' || now() >= deadline) throw error;
      await sleep(Math.min(intervalMs, Math.max(1, deadline - now())));
    }
  }
}
// The reasons CloudFormation gives for a failure that is the service's, not the template's: the
// resource handler's own class of error, an HTTP 5xx from the service, or throttling.
const TRANSIENT_REASON =
  /HandlerErrorCode: (?:ServiceInternalError|InternalFailure|Throttling|NetworkFailure)\b|Status Code: 5\d\d\b|Rate exceeded/u;
// What CloudFormation writes on the resources it stopped because another one failed.
const CANCELLED_REASON = /^Resource (?:creation|update) cancelled$/u;

export async function assertSetupIdentity(aws, expected, target) {
  const identity = await aws('sts', 'get-caller-identity');
  if (identity.Account !== target.accountId) fail('account_mismatch');
  if (expected.principalArn.includes(':role/')) {
    const name = expected.principalArn.split('/').at(-1);
    const result = await aws('iam', 'get-role', { RoleName: name });
    if (
      result.Role?.Arn !== expected.principalArn ||
      !result.Role.RoleId ||
      !identity.UserId?.startsWith(`${result.Role.RoleId}:`) ||
      !identity.Arn?.startsWith(`arn:aws:sts::${target.accountId}:assumed-role/${name}/`)
    )
      fail('principal_mismatch');
  } else if (identity.Arn !== expected.principalArn) fail('principal_mismatch');
  return { accountId: target.accountId, principalArn: expected.principalArn };
}

/**
 * `replaceable`: logical ids whose creation failed, so nothing of theirs is in use. Only for those
 * may a change replace the resource (how CloudFormation words creating a failed one again).
 */
export function validateSetupChanges(changes, body, replaceable = new Set()) {
  const resources = body.split('\nResources:\n')[1]?.split(/\n[A-Za-z][A-Za-z0-9]*:/u)[0];
  if (!resources || !Array.isArray(changes)) fail('change_set_invalid');
  const allowed = new Map(
    [
      ...resources.matchAll(
        /^  ([A-Za-z0-9]+):\n(?:[^\n]*\n)*?    Type: ['"]?(AWS::[A-Za-z0-9:]+)['"]?\s*$/gmu
      ),
    ].map((match) => [match[1], match[2]])
  );
  for (const change of changes) {
    const resource = change.ResourceChange;
    if (
      change.Type !== 'Resource' ||
      !resource ||
      allowed.get(resource.LogicalResourceId) !== resource.ResourceType ||
      !['Add', 'Modify'].includes(resource.Action) ||
      (resource.Action === 'Modify' &&
        resource.Replacement !== 'False' &&
        !(resource.Replacement === 'True' && replaceable.has(resource.LogicalResourceId)))
    )
      fail('destructive_or_unknown_change');
  }
}

function templateBody(value) {
  if (typeof value !== 'string') fail('template_response_invalid');
  return value;
}
function outputRecord(stack, body) {
  const section = body.split('\nOutputs:\n')[1] ?? '';
  const allowed = new Set([...section.matchAll(/^  ([A-Za-z0-9]+):/gmu)].map((match) => match[1]));
  return Object.fromEntries(
    (stack.Outputs ?? [])
      .filter((item) => allowed.has(item.OutputKey))
      .map((item) => {
        if (typeof item.OutputValue !== 'string' || item.OutputValue.length > 2048)
          fail('stack_output_invalid');
        return [item.OutputKey, item.OutputValue];
      })
  );
}
async function stackOrMissing(aws, name) {
  try {
    const result = await aws('cloudformation', 'describe-stacks', { StackName: name });
    if (result.Stacks?.length !== 1) fail('stack_response_invalid');
    return result.Stacks[0];
  } catch (error) {
    if (error.code === 'aws_setup_not_found') return undefined;
    throw error;
  }
}

/**
 * Sends a failed stack again when the failure was AWS's own. A stack is created with rollback
 * disabled, so what it did create is still there, and an UPDATE change set with the same template
 * and parameters makes CloudFormation create only what failed. Allowed only when the stack stopped
 * in CREATE_FAILED or UPDATE_FAILED, every failed resource names a transient reason (or was only
 * cancelled because another failed), and the stage has not used up its retries. The record then
 * names a new change set (the old one is spent) and returns to `preparing`. Anything else is left
 * for a person: returns false and changes nothing.
 */
async function retryFailedStack({ aws, state, stage, record, stack, inputHash, save }) {
  if (!['CREATE_FAILED', 'UPDATE_FAILED'].includes(stack.StackStatus)) return false;
  const retries = record.retries ?? 0;
  if (!Number.isSafeInteger(retries) || retries < 0 || retries >= STACK_RETRY_LIMIT) return false;
  let listed;
  try {
    listed = await aws('cloudformation', 'list-stack-resources', { StackName: stack.StackId });
  } catch (error) {
    // A role that may not list the stack's resources keeps the answer it had before.
    if (error.code === 'aws_setup_access_denied') return false;
    throw error;
  }
  if (listed.NextToken || !Array.isArray(listed.StackResourceSummaries)) return false;
  const failed = listed.StackResourceSummaries.filter(
    (item) => typeof item.ResourceStatus === 'string' && item.ResourceStatus.endsWith('_FAILED')
  );
  const reason = (item) =>
    typeof item.ResourceStatusReason === 'string' ? item.ResourceStatusReason : '';
  if (
    !failed.some((item) => TRANSIENT_REASON.test(reason(item))) ||
    !failed.every(
      (item) =>
        typeof item.LogicalResourceId === 'string' &&
        (TRANSIENT_REASON.test(reason(item)) || CANCELLED_REASON.test(reason(item)))
    )
  )
    return false;
  const requestId = setupDigest(
    `${state.operationId}:${stage}:${inputHash}:retry:${retries + 1}`
  ).slice(0, 48);
  record.status = 'preparing';
  record.retries = retries + 1;
  record.requestId = requestId;
  record.changeSetName = `authrim-${stage}-${requestId}`;
  record.changeSetType = 'UPDATE';
  record.stackId = stack.StackId;
  record.replaceable = failed
    .filter((item) => item.ResourceStatus === 'CREATE_FAILED')
    .map((item) => item.LogicalResourceId)
    .sort();
  delete record.changeSetId;
  await save();
  return true;
}

/**
 * One bounded observation per call. Resume reconciles the same named change set; never deletes or
 * rolls back. A stack AWS failed on its own side is sent again (see retryFailedStack).
 *
 * `templateSource` is where CloudFormation reads the template: the exact object version in the
 * template store (setup-template-store.mjs storedTemplateSource), or `{ inline: true }` for the
 * store's own template. `body` is what the change set and the stack are compared with either way,
 * and only its digest enters the input hash: where a template is kept is not an input of the stack.
 */
export async function executeSetupStack({
  aws,
  state,
  stage,
  save,
  spec,
  body,
  templateSource,
  parameters,
  roleArn,
  allowUpdate = false,
  expectedStackId,
  resourceTypes,
  propagationWait,
}) {
  if (
    resourceTypes !== undefined &&
    (!Array.isArray(resourceTypes) ||
      resourceTypes.length === 0 ||
      resourceTypes.some(
        (type) =>
          typeof type !== 'string' ||
          !/^AWS::\w+::\w+$/u.test(type) ||
          // Sent without a capability, so an IAM resource could never be created.
          type.startsWith('AWS::IAM::')
      ))
  )
    fail('stage_inputs_invalid');
  const inline = templateSource?.inline === true;
  if (
    inline
      ? Buffer.byteLength(body) > INLINE_TEMPLATE_MAX_BYTES
      : !templateSource || templateSource.sha256 !== setupDigest(body)
  )
    fail('template_source_invalid');
  const template = inline ? { TemplateBody: body } : { TemplateURL: templateUrl(templateSource) };
  const inputHash = setupDigest(
    canonicalSetupJson({
      template: setupDigest(body),
      parameters,
      roleArn: roleArn ?? null,
      stack: spec.name,
      // Only when given, so every other stage keeps its recorded input hash.
      ...(resourceTypes === undefined ? {} : { resourceTypes }),
    })
  );
  let record = state.stages[stage];
  if (record && record.inputHash !== inputHash) {
    // A record still 'preparing' with no change-set id may be a stage whose template was refused
    // before anything was created. When AWS confirms the change set does not exist, nothing was
    // created for that record, and its change-set name comes from the old input hash, so no later
    // run can execute it: dropping the record and starting again with the new inputs is safe.
    // Any other case (change set found, other status, id recorded, other error) stays refused.
    // A record that is retrying a failed stack is not such a case: its stack exists.
    if (
      record.status !== 'preparing' ||
      record.changeSetId !== undefined ||
      record.retries !== undefined
    )
      fail('stage_inputs_changed');
    try {
      await aws('cloudformation', 'describe-change-set', {
        StackName: record.stackId ?? spec.name,
        ChangeSetName: record.changeSetName,
      });
    } catch (error) {
      if (error.code !== 'aws_setup_not_found') throw error;
      delete state.stages[stage];
      await save();
      record = undefined;
    }
    if (record) fail('stage_inputs_changed');
  }
  if (spec.disposition === 'reuse' && !allowUpdate) {
    const stack = await stackOrMissing(aws, spec.stackId);
    if (!stack || stack.StackId !== spec.stackId || !complete(stack.StackStatus))
      fail('reuse_stack_not_ready');
    const deployed = await aws('cloudformation', 'get-template', {
      StackName: stack.StackId,
      TemplateStage: 'Original',
    });
    if (setupDigest(templateBody(deployed.TemplateBody)) !== spec.templateSha256)
      fail('reuse_template_changed');
    const actual = Object.fromEntries(
      (stack.Parameters ?? []).map((p) => [p.ParameterKey, p.ParameterValue])
    );
    for (const [key, value] of Object.entries(spec.parameters ?? {}))
      if (actual[key] !== value) fail('reuse_parameters_changed');
    record = {
      status: 'complete',
      inputHash,
      stackId: stack.StackId,
      parameters: actual,
      outputs: outputRecord(stack, body),
    };
    state.stages[stage] = record;
    await save();
    return record;
  }
  const sharedPropagationWait = propagationWait
    ? {
        ...propagationWait,
        deadline:
          propagationWait.deadline ??
          (propagationWait.now ?? Date.now)() +
            (propagationWait.timeoutMs ?? OPERATOR_POLICY_PROPAGATION_TIMEOUT_MS),
      }
    : undefined;
  const waitBeforeChangeSet = (action) =>
    state.stages[stage]?.changeSetId === undefined && state.stages[stage]?.retries === undefined
      ? withOperatorPolicyPropagation(sharedPropagationWait, action)
      : action();
  let stack = await waitBeforeChangeSet(() =>
    stackOrMissing(aws, record?.stackId ?? expectedStackId ?? spec.name)
  );
  if (!record) {
    if (stack && (!allowUpdate || !expectedStackId || stack.StackId !== expectedStackId))
      fail('stack_already_exists');
    if (stack && !complete(stack.StackStatus)) fail('stack_not_ready');
    const requestId = setupDigest(`${state.operationId}:${stage}:${inputHash}`).slice(0, 48);
    record = {
      status: 'preparing',
      inputHash,
      changeSetName: `authrim-${stage}-${requestId}`,
      requestId,
      changeSetType: stack ? 'UPDATE' : 'CREATE',
      ...(stack ? { stackId: stack.StackId } : {}),
    };
    state.stages[stage] = record;
    await save();
  }
  if (stack && record.stackId && stack.StackId !== record.stackId) fail('stack_identity_changed');
  let change;
  let executionFailed = false;
  try {
    change = await waitBeforeChangeSet(() =>
      aws('cloudformation', 'describe-change-set', {
        StackName: record.stackId ?? spec.name,
        ChangeSetName: record.changeSetId ?? record.changeSetName,
      })
    );
  } catch (error) {
    if (error.code !== 'aws_setup_not_found') throw error;
    if (record.status !== 'preparing') fail('change_set_missing');
    await waitBeforeChangeSet(() => aws('cloudformation', 'validate-template', template));
    const result = await waitBeforeChangeSet(() =>
      aws('cloudformation', 'create-change-set', {
        StackName: record.stackId ?? spec.name,
        ChangeSetName: record.changeSetName,
        ChangeSetType: record.changeSetType,
        ClientToken: record.requestId,
        ...template,
        Parameters: Object.entries(parameters)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([ParameterKey, ParameterValue]) => ({ ParameterKey, ParameterValue })),
        // One or the other: CloudFormation accepts only one of Capabilities and ResourceTypes. With
        // ResourceTypes it refuses a template with any other type (IAM can require the list), and a
        // template sent that way holds no IAM resource, so it needs no capability.
        ...(resourceTypes === undefined
          ? { Capabilities: ['CAPABILITY_NAMED_IAM'] }
          : { ResourceTypes: resourceTypes }),
        ...(roleArn ? { RoleARN: roleArn } : {}),
        Description: `Authrim ${stage}; pinned input ${inputHash}`,
      })
    );
    if (typeof result.StackId !== 'string' || typeof result.Id !== 'string')
      fail('change_set_response_invalid');
    record.stackId = result.StackId;
    record.changeSetId = result.Id;
    await save();
    return { ...record, status: 'inProgress' };
  }
  if (change.StackId !== record.stackId && record.stackId) fail('change_set_stack_mismatch');
  // DescribeChangeSet does not return RoleARN. Pin the submitted request and exact description,
  // then verify the stack's service role after execution; never invent a response field.
  if (
    change.ChangeSetName !== record.changeSetName ||
    (record.changeSetId && change.ChangeSetId !== record.changeSetId) ||
    change.Description !== `Authrim ${stage}; pinned input ${inputHash}`
  )
    fail('change_set_identity_mismatch');
  record.stackId = change.StackId;
  record.changeSetId = change.ChangeSetId;
  if (change.NextToken) fail('change_set_too_large');
  if (change.Status === 'CREATE_PENDING' || change.Status === 'CREATE_IN_PROGRESS')
    return { ...record, status: 'inProgress' };
  if (change.Status === 'FAILED') {
    if (!/didn.t contain changes|No updates are to be performed/iu.test(change.StatusReason ?? ''))
      fail('change_set_failed');
  } else {
    if (change.Status !== 'CREATE_COMPLETE') fail('change_set_failed');
    validateSetupChanges(
      change.Changes,
      body,
      new Set(Array.isArray(record.replaceable) ? record.replaceable : [])
    );
    const actualParameters = Object.fromEntries(
      (change.Parameters ?? []).map((p) => [p.ParameterKey, p.ParameterValue])
    );
    for (const [key, value] of Object.entries(parameters))
      if (actualParameters[key] !== value) fail('change_set_parameters_mismatch');
    const sent = await aws('cloudformation', 'get-template', {
      StackName: record.stackId,
      ChangeSetName: record.changeSetId,
      TemplateStage: 'Original',
    });
    if (templateBody(sent.TemplateBody) !== body) fail('change_set_template_mismatch');
    if (change.ExecutionStatus === 'AVAILABLE') {
      // An accepted execution can briefly still appear AVAILABLE. Never resend an
      // execution that may already have reached AWS, including after a lost response.
      if (record.status === 'executing') return { ...record, status: 'inProgress' };
      const statusBeforeExecution = record.status;
      record.status = 'executing';
      await save();
      try {
        await aws('cloudformation', 'execute-change-set', {
          StackName: record.stackId,
          ChangeSetName: record.changeSetId,
          ClientRequestToken: record.requestId,
          DisableRollback: true,
        });
      } catch (error) {
        // A call refused before it was sent (an interruption, the history guard) or by AWS before
        // it ran (an expired login, a denied role) did not start the execution, so a resume must
        // send it again. Any other failure may have reached AWS and is only inspected from then on.
        if (notExecuted(error)) {
          record.status = statusBeforeExecution;
          await save();
        }
        throw error;
      }
      return { ...record, status: 'inProgress' };
    }
    // A failed execution is judged on the stack below: it may be one that can be sent again.
    if (change.ExecutionStatus === 'EXECUTE_FAILED') executionFailed = true;
    else if (!['EXECUTE_IN_PROGRESS', 'EXECUTE_COMPLETE'].includes(change.ExecutionStatus))
      fail('change_set_execution_failed');
  }
  stack = await stackOrMissing(aws, record.stackId);
  if (!stack) fail('stack_missing');
  if (pending(stack.StackStatus)) return { ...record, status: 'inProgress' };
  if (!complete(stack.StackStatus)) {
    if (await retryFailedStack({ aws, state, stage, record, stack, inputHash, save }))
      return { ...record, status: 'inProgress' };
    fail(executionFailed ? 'change_set_execution_failed' : 'stack_failed_requires_review');
  }
  if (executionFailed) fail('change_set_execution_failed');
  if (roleArn && stack.RoleARN !== roleArn) fail('stack_role_changed');
  const deployed = await aws('cloudformation', 'get-template', {
    StackName: record.stackId,
    TemplateStage: 'Original',
  });
  if (templateBody(deployed.TemplateBody) !== body) fail('deployed_template_changed');
  const actual = Object.fromEntries(
    (stack.Parameters ?? []).map((p) => [p.ParameterKey, p.ParameterValue])
  );
  for (const [key, value] of Object.entries(parameters))
    if (actual[key] !== value) fail('deployed_parameters_changed');
  record.status = 'complete';
  record.parameters = actual;
  record.outputs = outputRecord(stack, body);
  await save();
  return record;
}

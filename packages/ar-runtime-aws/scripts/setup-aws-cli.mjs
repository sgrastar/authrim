import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const OPERATIONS = new Set([
  'sts/get-caller-identity',
  // The guided path's operator session: the bootstrap identity assumes the operator role.
  'sts/assume-role',
  'iam/get-role',
  // The guided path's derive step: the Region's S3 gateway prefix list (read-only).
  'ec2/describe-managed-prefix-lists',
  'cloudformation/validate-template',
  'cloudformation/describe-stacks',
  'cloudformation/get-template',
  'cloudformation/create-change-set',
  'cloudformation/describe-change-set',
  'cloudformation/execute-change-set',
  'cloudformation/list-stack-resources',
  's3api/get-bucket-versioning',
  's3api/put-object',
  's3api/head-object',
  'secretsmanager/describe-secret',
  // The guided path's job input, console origin-verify and login UI secrets, created once by the
  // bootstrap identity, their values passed on the CLI's stdin (never a file or an argument).
  'secretsmanager/create-secret',
  // Only to recover the origin-verify and login UI values from the guided input secret after an
  // interrupted configure (one pinned version of one secret; the values stay in memory).
  'secretsmanager/get-secret-value',
  'secretsmanager/put-secret-value',
  'lambda/get-function-configuration',
  'lambda/invoke',
  // The guided path's console host (bootstrap identity, transport `scope` required): the public
  // hosted zone lookup, its records, CREATE-only record changes (and whether one is in sync), and
  // DNS-validated certificates.
  'route53/list-hosted-zones-by-name',
  'route53/list-resource-record-sets',
  'route53/change-resource-record-sets',
  'route53/get-change',
  'acm/request-certificate',
  'acm/describe-certificate',
  // Only to find a certificate an interrupted request created after ACM's one-hour idempotency
  // window: this Region's certificates, then the tags of one of them.
  'acm/list-certificates',
  'acm/list-tags-for-certificate',
]);
/** Total attempts for a read-only request that fails for an unrecognised reason, and the waits. */
const READ_ATTEMPTS = 3;
const READ_RETRY_DELAYS_MS = [1000, 3000];
const MUTATIONS = new Set([
  'cloudformation/create-change-set',
  'cloudformation/execute-change-set',
  's3api/put-object',
  'secretsmanager/create-secret',
  'secretsmanager/put-secret-value',
  'lambda/invoke',
  'route53/change-resource-record-sets',
  'acm/request-certificate',
]);
/**
 * The `lambda invoke` output file that keeps the response in memory: the CLI writes the function's
 * response to its own stdout (a pipe to this process), followed by its metadata document. Used for
 * a response that must never touch disk (the first administrator's setup token).
 */
export const STDOUT_RESPONSE = '/dev/stdout';
/**
 * `create-secret`'s value: the CLI reads `--secret-string file:///dev/stdin`, and the value is
 * written to the child's stdin (a pipe), so it never touches disk and never appears in argv.
 */
export const STDIN_SECRET = 'file:///dev/stdin';
/** The tag key that ties a requested certificate to its idempotency token. */
export const CERTIFICATE_REQUEST_TAG = 'authrim:certificate-request';
/**
 * Operations whose request or response carries a secret: temporary credentials (and an MFA code),
 * a secret value, or a maintenance action's response (the first administrator's setup token).
 * The AWS CLI's command history (`cli_history = enabled` in the profile's config section) would
 * keep their requests and responses in ~/.aws/cli/history/history.db, so they are never run
 * where it could be on (see historyGuard below).
 */
export const SECRET_OPERATIONS = new Set([
  'sts/assume-role',
  'secretsmanager/create-secret',
  'secretsmanager/put-secret-value',
  'secretsmanager/get-secret-value',
  'lambda/invoke',
]);
/**
 * In-memory credential mode: the child reads no config or credentials file at all. AWS CLI v2
 * (botocore configloader) treats a path that is not a regular file as "no config", so the scoped
 * config is empty and history (read only from that scoped config) cannot be enabled; the
 * credentials come from the environment and the Region from `--region`.
 */
export const NO_CONFIG_FILE = '/dev/null';
const REGION = /^[a-z]{2}(?:-[a-z]+)+-\d$/u;
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u;
const HOSTED_ZONE_ID = /^Z[A-Z0-9]{1,32}$/u;
/** A Route 53 change id as change-resource-record-sets returns it (`/change/C...`). */
const ROUTE53_CHANGE_ID = /^\/change\/[A-Z0-9]{1,32}$/u;
/** CloudFront's fixed hosted zone id for alias records (the same in every partition Region). */
export const CLOUDFRONT_HOSTED_ZONE_ID = 'Z2FDTNDATAQYW2';
const exactKeys = (value, required, optional = []) =>
  Object.keys(value).every((key) => required.includes(key) || optional.includes(key)) &&
  required.every((key) => Object.hasOwn(value, key));

const lowerName = (value) =>
  typeof value === 'string'
    ? value
        .toLowerCase()
        .replace(/^\\052\./u, '*.')
        .replace(/\.$/u, '')
    : '';
/** A validation record name ACM gives: one underscore label in front of the console host. */
const validationName = (value, host) => {
  const name = lowerName(value);
  return name.endsWith(`.${host}`) && /^_[a-z0-9]{1,63}$/u.test(name.slice(0, -host.length - 1));
};
const hostOrWildcard = (value, host) => {
  const name = lowerName(value);
  return name === host || name === `*.${host}`;
};

/**
 * Route 53 and ACM: only with a transport `scope` `{ host, hostedZoneId? }` naming the console
 * host (and, for records, the one hosted zone found for it). Record changes are CREATE only (never
 * UPSERT or DELETE): an ACM validation CNAME under the host, or an A/AAAA alias of the host to a
 * CloudFront distribution. Certificates: the host only, DNS validation, the environment tag.
 */
function validDomainInput(operation, input, region, scope) {
  const host = scope?.host;
  if (!HOST.test(host ?? '')) return false;
  if (operation === 'route53/list-hosted-zones-by-name') {
    const name = lowerName(input.DNSName);
    return (
      exactKeys(input, ['DNSName', 'MaxItems'], ['HostedZoneId']) &&
      (input.HostedZoneId === undefined || HOSTED_ZONE_ID.test(input.HostedZoneId)) &&
      (name === host || host.endsWith(`.${name}`)) &&
      name.includes('.') &&
      input.MaxItems === '2'
    );
  }
  if (operation === 'acm/request-certificate') {
    const [environment, request] = Array.isArray(input.Tags) ? input.Tags : [];
    const sans = input.SubjectAlternativeNames;
    return (
      exactKeys(
        input,
        ['DomainName', 'ValidationMethod', 'IdempotencyToken', 'Tags'],
        ['SubjectAlternativeNames']
      ) &&
      input.DomainName === host &&
      (sans === undefined ||
        (Array.isArray(sans) && sans.length === 1 && sans[0] === `*.${host}`)) &&
      input.ValidationMethod === 'DNS' &&
      /^[A-Za-z0-9]{1,32}$/u.test(input.IdempotencyToken ?? '') &&
      input.Tags.length === 2 &&
      exactKeys(environment ?? {}, ['Key', 'Value']) &&
      environment.Key === 'authrim:environment' &&
      /^[a-z][a-z0-9-]{0,27}$/u.test(environment.Value ?? '') &&
      exactKeys(request ?? {}, ['Key', 'Value']) &&
      request.Key === CERTIFICATE_REQUEST_TAG &&
      request.Value === input.IdempotencyToken
    );
  }
  if (operation === 'acm/describe-certificate' || operation === 'acm/list-tags-for-certificate')
    return (
      exactKeys(input, ['CertificateArn']) &&
      /^arn:aws:acm:([a-z0-9-]+):\d{12}:certificate\/[A-Za-z0-9-]{1,64}$/u.exec(
        input.CertificateArn ?? ''
      )?.[1] === region
    );
  if (operation === 'acm/list-certificates')
    return (
      exactKeys(input, ['CertificateStatuses']) &&
      Array.isArray(input.CertificateStatuses) &&
      input.CertificateStatuses.length === 2 &&
      input.CertificateStatuses[0] === 'PENDING_VALIDATION' &&
      input.CertificateStatuses[1] === 'ISSUED'
    );
  // Read-only: whether a record change this tool made is in sync (the id names no zone).
  if (operation === 'route53/get-change')
    return exactKeys(input, ['Id']) && ROUTE53_CHANGE_ID.test(input.Id ?? '');
  // Record reads and writes: the scope's hosted zone only.
  if (!HOSTED_ZONE_ID.test(scope.hostedZoneId ?? '') || input.HostedZoneId !== scope.hostedZoneId)
    return false;
  if (operation === 'route53/list-resource-record-sets')
    return (
      exactKeys(input, ['HostedZoneId', 'StartRecordName', 'MaxItems']) &&
      (hostOrWildcard(input.StartRecordName, host) ||
        validationName(input.StartRecordName, host)) &&
      input.MaxItems === '20'
    );
  const changes = input.ChangeBatch?.Changes;
  return (
    exactKeys(input, ['HostedZoneId', 'ChangeBatch']) &&
    exactKeys(input.ChangeBatch ?? {}, ['Changes', 'Comment']) &&
    typeof input.ChangeBatch.Comment === 'string' &&
    /^[A-Za-z0-9 .,:()/_-]{1,256}$/u.test(input.ChangeBatch.Comment) &&
    Array.isArray(changes) &&
    changes.length >= 1 &&
    changes.length <= 4 &&
    changes.every((change) => {
      const set = change?.ResourceRecordSet;
      if (!exactKeys(change ?? {}, ['Action', 'ResourceRecordSet']) || change.Action !== 'CREATE')
        return false;
      if (set?.Type === 'CNAME')
        return (
          exactKeys(set, ['Name', 'Type', 'TTL', 'ResourceRecords']) &&
          validationName(set.Name, host) &&
          set.TTL === 300 &&
          Array.isArray(set.ResourceRecords) &&
          set.ResourceRecords.length === 1 &&
          exactKeys(set.ResourceRecords[0] ?? {}, ['Value']) &&
          /^_[a-z0-9]{1,63}\.(?:[a-z0-9-]{1,63}\.)*acm-validations\.aws\.?$/u.test(
            set.ResourceRecords[0].Value ?? ''
          )
        );
      return (
        ['A', 'AAAA'].includes(set?.Type) &&
        exactKeys(set, ['Name', 'Type', 'AliasTarget']) &&
        hostOrWildcard(set.Name, host) &&
        exactKeys(set.AliasTarget ?? {}, ['HostedZoneId', 'DNSName', 'EvaluateTargetHealth']) &&
        set.AliasTarget.HostedZoneId === CLOUDFRONT_HOSTED_ZONE_ID &&
        /^d[a-z0-9]{1,32}\.cloudfront\.net\.?$/u.test(set.AliasTarget.DNSName ?? '') &&
        set.AliasTarget.EvaluateTargetHealth === false
      );
    })
  );
}

/** Argument checks of the operations that have their own (the rest take generic JSON input). */
function validOperationInput(operation, input, region, scope) {
  if (operation === 'sts/assume-role') {
    const mfa = Object.hasOwn(input, 'SerialNumber') || Object.hasOwn(input, 'TokenCode');
    return (
      exactKeys(input, [
        'RoleArn',
        'RoleSessionName',
        'DurationSeconds',
        ...(mfa ? ['SerialNumber', 'TokenCode'] : []),
      ]) &&
      /^arn:aws:iam::\d{12}:role\/authrim-dr\/operator\/[A-Za-z0-9+=,.@_-]{1,64}$/u.test(
        input.RoleArn
      ) &&
      /^[A-Za-z0-9+=,.@-]{2,64}$/u.test(input.RoleSessionName) &&
      Number.isSafeInteger(input.DurationSeconds) &&
      input.DurationSeconds >= 900 &&
      input.DurationSeconds <= 3600 &&
      (!mfa ||
        (/^arn:aws:iam::\d{12}:mfa\/[A-Za-z0-9+=,.@_/-]{1,512}$/u.test(input.SerialNumber) &&
          /^\d{6}$/u.test(input.TokenCode)))
    );
  }
  if (operation === 'ec2/describe-managed-prefix-lists') {
    const filter = input.Filters?.[0];
    return (
      exactKeys(input, ['Filters']) &&
      Array.isArray(input.Filters) &&
      input.Filters.length === 1 &&
      filter &&
      exactKeys(filter, ['Name', 'Values']) &&
      filter.Name === 'prefix-list-name' &&
      Array.isArray(filter.Values) &&
      filter.Values.length === 1 &&
      filter.Values[0] === `com.amazonaws.${region}.s3`
    );
  }
  if (operation.startsWith('route53/') || operation.startsWith('acm/'))
    return validDomainInput(operation, input, region, scope);
  if (operation === 'secretsmanager/get-secret-value')
    return (
      exactKeys(input, ['SecretId', 'VersionId']) &&
      /^arn:aws:secretsmanager:([a-z0-9-]+):\d{12}:secret:[a-z][a-z0-9-]{0,27}-db-input-[A-Za-z0-9]{6}$/u.exec(
        input.SecretId ?? ''
      )?.[1] === region &&
      /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(input.VersionId ?? '')
    );
  if (operation === 'secretsmanager/create-secret')
    return (
      exactKeys(input, ['Name', 'ClientRequestToken', 'Description']) &&
      /^[A-Za-z0-9][A-Za-z0-9/_+=.@-]{0,255}$/u.test(input.Name) &&
      /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(input.ClientRequestToken) &&
      typeof input.Description === 'string' &&
      /^[A-Za-z0-9 .,:;()/_-]{1,256}$/u.test(input.Description)
    );
  return true;
}

/**
 * Split an in-memory `lambda invoke` stdout: the function's response document first, then the
 * CLI's metadata document. Strict: two JSON objects and nothing else, the metadata with known
 * keys only. Never includes either document in an error.
 */
export function parseInvokeStdout(text) {
  const invalid = () => {
    throw new AwsSetupError('aws_setup_response_invalid', { ambiguous: true });
  };
  if (typeof text !== 'string') invalid();
  const start = text.search(/\S/u);
  if (start < 0 || text[start] !== '{') invalid();
  let depth = 0;
  let inString = false;
  let escaped = false;
  let end = -1;
  for (let index = start; index < text.length; index += 1) {
    const character = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
    } else if (character === '"') inString = true;
    else if (character === '{' || character === '[') depth += 1;
    else if (character === '}' || character === ']') {
      depth -= 1;
      if (depth === 0) {
        end = index + 1;
        break;
      }
    }
  }
  if (end < 0) invalid();
  let payload;
  let metadata;
  try {
    payload = JSON.parse(text.slice(start, end));
    metadata = JSON.parse(text.slice(end));
  } catch {
    invalid();
  }
  for (const value of [payload, metadata])
    if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  if (
    !exactKeys(metadata, ['StatusCode'], ['ExecutedVersion', 'FunctionError']) ||
    !Number.isSafeInteger(metadata.StatusCode) ||
    (metadata.ExecutedVersion !== undefined && typeof metadata.ExecutedVersion !== 'string') ||
    (metadata.FunctionError !== undefined && typeof metadata.FunctionError !== 'string')
  )
    invalid();
  return { metadata, payload };
}

export class AwsSetupError extends Error {
  constructor(code, { ambiguous = false, notSent = false } = {}) {
    super(code);
    this.name = 'AwsSetupError';
    this.code = code;
    this.ambiguous = ambiguous;
    // Refused before anything was sent to AWS (an invalid call, the history guard, a missing
    // session, an interruption): whatever was recorded for this call must be rolled back.
    this.notSent = notSent;
  }
}

/** AWS refusals that mean the request did not run (see `failure`). */
const REFUSED_BEFORE_RUNNING = new Set([
  'aws_setup_login_required',
  'aws_setup_access_denied',
  'aws_setup_credential_cache_access_denied',
  'aws_setup_cli_missing',
]);

/**
 * True when a call certainly did not execute: refused before it was sent, or refused by AWS
 * before it ran. A record written as "in flight" before such a call is rolled back; any other
 * failure may have reached AWS and is only inspected from then on.
 */
export function notExecuted(error) {
  return (
    error instanceof AwsSetupError &&
    !error.ambiguous &&
    (error.notSent || REFUSED_BEFORE_RUNNING.has(error.code))
  );
}

/** Never propagate SDK/CLI diagnostics: they can include supplied input or credential material. */
function failure(result, operation) {
  const raw = String(result.stderr ?? '');
  if (result.errorCode === 'ENOENT') return new AwsSetupError('aws_setup_cli_missing');
  // Credential refresh can fail on the local cache even when the login remains valid.
  // Check before reauthentication boilerplate and never expose the path or raw diagnostics.
  if (
    /EACCES|EPERM|EROFS|Errno (?:1|13|30)\b|Permission denied|Operation not permitted|Read-only file system/iu.test(
      raw
    ) &&
    /\.aws[/\\](?:login|sso|cli)[/\\]cache\b|AWS_LOGIN_CACHE_DIRECTORY|(?:credential|token)[^\r\n]*cache|cache[^\r\n]*(?:credential|token)/iu.test(
      raw
    )
  )
    return new AwsSetupError('aws_setup_credential_cache_access_denied');
  if (
    /ExpiredToken|InvalidClientTokenId|UnrecognizedClientException|RequestExpired|Unable to locate credentials|SSO session.*expired|Error loading SSO Token|Token has expired|Your session has expired\. Please reauthenticate|login session.*expired|login[ -](?:is[ -])?required|Please run ['"]?aws login/iu.test(
      raw
    )
  )
    return new AwsSetupError('aws_setup_login_required');
  // The last one is how CloudFormation reports that the caller may not read a TemplateURL object.
  if (/AccessDenied|UnauthorizedOperation|S3 error: Access Denied/iu.test(raw))
    return new AwsSetupError('aws_setup_access_denied');
  if (/AlreadyExists|AlreadyExistsException|ResourceExistsException/iu.test(raw))
    return new AwsSetupError('aws_setup_already_exists');
  if (/PreconditionFailed|ConditionalRequestConflict/iu.test(raw))
    return new AwsSetupError('aws_setup_object_exists');
  if (
    /ResourceNotFound|ChangeSetNotFound|NoSuchKey|NoSuchEntity|\(404\)|does not exist/iu.test(raw)
  )
    return new AwsSetupError('aws_setup_not_found');
  return new AwsSetupError('aws_setup_request_failed', { ambiguous: MUTATIONS.has(operation) });
}

async function runProcess(file, args, { input, ...options }) {
  try {
    const pending = execute(file, args, options);
    // `input` (a secret value) goes to the child's stdin pipe only; without it stdin is closed.
    pending.child.stdin.on('error', () => {});
    pending.child.stdin.end(input ?? '');
    return { exitCode: 0, ...(await pending) };
  } catch (error) {
    return {
      exitCode: typeof error.code === 'number' ? error.code : 1,
      errorCode: error.killed ? 'ETIMEDOUT' : error.code,
      stderr: error.stderr ?? '',
      // What really happened, for callers that must not read a kill as an exit status.
      stdout: error.stdout ?? '',
      signal: error.signal ?? undefined,
      timedOut: error.killed === true,
      exited: typeof error.code === 'number',
    };
  }
}

const CREDENTIAL_ENVIRONMENT = [
  'AWS_PROFILE',
  'AWS_DEFAULT_PROFILE',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_SECURITY_TOKEN',
  'AWS_ROLE_ARN',
  'AWS_ROLE_SESSION_NAME',
  'AWS_WEB_IDENTITY_TOKEN_FILE',
  'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI',
  'AWS_CONTAINER_CREDENTIALS_FULL_URI',
  'AWS_CONTAINER_AUTHORIZATION_TOKEN',
  'AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE',
];

/** Temporary credentials as `sts assume-role` returns them; refused otherwise, never echoed. */
function sessionCredentials(value) {
  if (
    !value ||
    typeof value !== 'object' ||
    !/^ASIA[A-Z0-9]{12,124}$/u.test(value.AccessKeyId ?? '') ||
    typeof value.SecretAccessKey !== 'string' ||
    !/^[A-Za-z0-9/+=]{16,512}$/u.test(value.SecretAccessKey) ||
    typeof value.SessionToken !== 'string' ||
    !/^[A-Za-z0-9/+=]{16,8192}$/u.test(value.SessionToken)
  )
    throw new AwsSetupError('aws_setup_operator_session_invalid');
  return value;
}

/**
 * Fixed operations and argv only. This transport cannot call Cloudflare or destructive CFN APIs;
 * DNS only as Route 53 CREATE changes inside the `scope` (console host, hosted zone) it was made for.
 *
 * The identity is either a named AWS CLI `profile` or, for the guided path's operator, in-memory
 * temporary `credentials` (an async function returning `sts assume-role` credentials), handed to
 * the CLI process as environment variables only, never as arguments or files.
 *
 * Two options are for the guided engine's interruptible transport only
 * (setup-guided-interrupt.mjs); every other caller keeps the defaults:
 * - `beforeSend()` runs at the last point before the CLI process is spawned, after every await
 *   (history check, operator credentials); if it throws, nothing was sent (`notSent`).
 * - `processGroup: true` starts the CLI in its own process group, so a terminal Ctrl+C does not
 *   kill a request in flight. Only a caller that waits for that request on a signal may set it:
 *   without it the child shares the terminal's process group and is stopped with its parent.
 */
export function createAwsSetupCli({ region, profile, credentials, scope }, dependencies = {}) {
  if (
    !REGION.test(region ?? '') ||
    (scope !== undefined &&
      (!scope ||
        typeof scope !== 'object' ||
        !exactKeys(scope, ['host'], ['hostedZoneId']) ||
        !HOST.test(scope.host ?? ''))) ||
    (credentials === undefined
      ? !/^[A-Za-z0-9_+=,.@-]{1,128}$/u.test(profile ?? '')
      : typeof credentials !== 'function' || profile !== undefined)
  )
    throw new AwsSetupError('aws_setup_cli_target_invalid');
  const run = dependencies.runProcess ?? runProcess;
  const beforeSend = dependencies.beforeSend ?? (() => undefined);
  const processGroup = dependencies.processGroup === true;
  // Profile mode: the CLI's history setting is read once, locally, before the first secret-bearing
  // operation. The CLI offers no per-invocation switch or environment variable to turn history
  // off, and replacing the config file would break SSO and role profiles; so it is refused.
  let historyChecked;
  const historyGuard = () =>
    (historyChecked ??= readAwsProfileHistory(profile, dependencies).then((enabled) => {
      if (enabled) throw new AwsSetupError('aws_setup_cli_history_enabled');
    })).catch((error) => {
      historyChecked = undefined;
      throw error;
    });
  const transport = async (service, action, input = {}, files = {}, sending = () => undefined) => {
    const operation = `${service}/${action}`;
    const isInvoke = operation === 'lambda/invoke';
    const inMemory = isInvoke && files.response === STDOUT_RESPONSE;
    if (
      !OPERATIONS.has(operation) ||
      !input ||
      Array.isArray(input) ||
      !validOperationInput(operation, input, region, scope) ||
      Object.keys(files).some(
        (key) => !['body', 'secret', 'secretValue', 'payload', 'response'].includes(key)
      ) ||
      (files.body && operation !== 's3api/put-object') ||
      (files.secret && operation !== 'secretsmanager/put-secret-value') ||
      // create-secret takes its value on stdin only, and nothing else does.
      (operation === 'secretsmanager/create-secret') !== (files.secretValue !== undefined) ||
      (files.secretValue !== undefined &&
        (typeof files.secretValue !== 'string' ||
          files.secretValue.length === 0 ||
          files.secretValue.length > 8192)) ||
      (inMemory && input.LogType !== 'None') ||
      ((files.payload || files.response) && operation !== 'lambda/invoke') ||
      (operation === 'lambda/invoke' && (!files.payload || !files.response)) ||
      Object.keys(input).some((key) =>
        ['SecretString', 'SecretBinary', 'Payload', 'Body'].includes(key)
      ) ||
      (isInvoke &&
        (Object.keys(input).some(
          (key) => !['FunctionName', 'InvocationType', 'LogType'].includes(key)
        ) ||
          typeof input.FunctionName !== 'string' ||
          !/^[A-Za-z0-9_][A-Za-z0-9_.:$-]{0,255}$/u.test(input.FunctionName) ||
          (input.InvocationType !== undefined &&
            !['RequestResponse', 'Event', 'DryRun'].includes(input.InvocationType)) ||
          (input.LogType !== undefined && !['None', 'Tail'].includes(input.LogType))))
    )
      throw new AwsSetupError('aws_setup_operation_invalid');
    if (credentials === undefined && SECRET_OPERATIONS.has(operation)) await historyGuard();
    // Lambda invoke is a custom CLI command and does not support --cli-input-json.
    const inputArgs = isInvoke
      ? [
          '--function-name',
          input.FunctionName,
          ...(input.InvocationType === undefined
            ? []
            : ['--invocation-type', input.InvocationType]),
          ...(input.LogType === undefined ? [] : ['--log-type', input.LogType]),
        ]
      : ['--cli-input-json', JSON.stringify(input)];
    const args = [
      service,
      action,
      ...inputArgs,
      ...(credentials === undefined ? ['--profile', profile] : []),
      '--region',
      region,
      '--output',
      'json',
      '--no-cli-pager',
      '--no-cli-auto-prompt',
      '--cli-connect-timeout',
      '10',
      '--cli-read-timeout',
      operation === 'lambda/invoke' ? '910' : '30',
      // One page only: the CLI would otherwise walk the whole zone.
      ...(operation === 'route53/list-resource-record-sets' ? ['--no-paginate'] : []),
    ];
    if (files.body) args.push('--body', files.body);
    if (files.secret) args.push('--secret-string', `file://${files.secret}`);
    if (files.secretValue !== undefined) args.push('--secret-string', STDIN_SECRET);
    if (files.payload) args.push('--payload', `fileb://${files.payload}`);
    if (files.response) args.push(files.response);
    const env = {
      ...process.env,
      AWS_PAGER: '',
      AWS_CLI_AUTO_PROMPT: 'off',
      AWS_MAX_ATTEMPTS: '1',
      AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: 'true',
    };
    for (const key of Object.keys(env)) if (key.startsWith('AWS_ENDPOINT_URL')) delete env[key];
    if (credentials !== undefined) {
      // Only these session credentials: no profile, container or web identity source may win.
      for (const key of CREDENTIAL_ENVIRONMENT) delete env[key];
      // No config file either, so nothing in it (cli_history above all) applies.
      env.AWS_CONFIG_FILE = NO_CONFIG_FILE;
      env.AWS_SHARED_CREDENTIALS_FILE = NO_CONFIG_FILE;
      const session = sessionCredentials(await credentials());
      env.AWS_ACCESS_KEY_ID = session.AccessKeyId;
      env.AWS_SECRET_ACCESS_KEY = session.SecretAccessKey;
      env.AWS_SESSION_TOKEN = session.SessionToken;
    }
    // Last point before the spawn: a signal that arrived during the awaits above stops it here.
    beforeSend();
    sending();
    const result = await run('aws', args, {
      shell: false,
      encoding: 'utf8',
      timeout: operation === 'lambda/invoke' ? 930_000 : 45_000,
      maxBuffer: 4 * 1024 * 1024,
      env,
      // Only for the guided engine, which waits for this request on Ctrl+C instead of having it
      // killed midway (setup-guided-interrupt.mjs). Every other caller keeps the child in the
      // terminal's process group, so a Ctrl+C there stops the aws process with its parent.
      ...(processGroup ? { detached: true } : {}),
      ...(files.secretValue !== undefined ? { input: files.secretValue } : {}),
    });
    if (result.exitCode !== 0) throw failure(result, operation);
    if (inMemory) return parseInvokeStdout(result.stdout);
    try {
      const value = result.stdout?.trim() ? JSON.parse(result.stdout) : {};
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
      return value;
    } catch {
      throw new AwsSetupError('aws_setup_response_invalid', {
        ambiguous: MUTATIONS.has(operation),
      });
    }
  };
  const sleep = dependencies.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  return async (service, action, input, files) => {
    const operation = `${service}/${action}`;
    for (let attempt = 1; ; attempt += 1) {
      let sent = false;
      try {
        return await transport(service, action, input, files, () => {
          sent = true;
        });
      } catch (error) {
        // Everything thrown before the CLI process started: nothing reached AWS.
        if (!sent && error instanceof AwsSetupError) error.notSent = true;
        // A read that failed for no recognised reason is asked again (a poll during a long wait
        // must not end the run for one dropped request). A change is never repeated, and every
        // recognised failure (login, access, not found, ...) is final. An interrupt is raised by
        // `beforeSend` on the next attempt, so it ends the loop instead of sending again.
        if (
          attempt >= READ_ATTEMPTS ||
          !(error instanceof AwsSetupError) ||
          error.code !== 'aws_setup_request_failed' ||
          MUTATIONS.has(operation)
        )
          throw error;
        await sleep(READ_RETRY_DELAYS_MS[attempt - 1]);
      }
    }
  };
}

/**
 * Whether the AWS CLI records history for this profile: `aws configure get cli_history`, a local
 * read through the same scoped config the CLI's history hook reads (the profile's own section;
 * `[default]` only when that is the profile). Exit 1 with no output means unset.
 */
export async function readAwsProfileHistory(profile, dependencies = {}) {
  if (!/^[A-Za-z0-9_+=,.@-]{1,128}$/u.test(profile ?? ''))
    throw new AwsSetupError('aws_setup_cli_target_invalid');
  const result = await (dependencies.runProcess ?? runProcess)(
    'aws',
    ['configure', 'get', 'cli_history', '--profile', profile],
    { shell: false, encoding: 'utf8', timeout: 15_000, maxBuffer: 64 * 1024, env: process.env }
  );
  if (result.errorCode === 'ENOENT') throw new AwsSetupError('aws_setup_cli_missing');
  // Only a clean exit is an answer. A time-out, a signal or any other failure is not "unset":
  // history may well be on, so the secret-bearing call must not run.
  const clean =
    !result.signal &&
    result.timedOut !== true &&
    result.exited !== false &&
    (result.errorCode === undefined || typeof result.errorCode === 'number');
  const value = String(result.stdout ?? '').trim();
  const stderr = String(result.stderr ?? '').trim();
  if (clean && result.exitCode === 0) return value === 'enabled';
  // `configure get` exits 1 with no output at all when the setting is not set.
  if (clean && result.exitCode === 1 && value === '' && stderr === '') return false;
  throw new AwsSetupError('aws_setup_cli_history_unknown');
}

/**
 * The profile's configured Region (`aws configure get region`): a local read of the CLI's own
 * configuration, no AWS request. Undefined when the profile sets none.
 */
export async function readAwsProfileRegion(profile, dependencies = {}) {
  if (!/^[A-Za-z0-9_+=,.@-]{1,128}$/u.test(profile ?? ''))
    throw new AwsSetupError('aws_setup_cli_target_invalid');
  const result = await (dependencies.runProcess ?? runProcess)(
    'aws',
    ['configure', 'get', 'region', '--profile', profile],
    { shell: false, encoding: 'utf8', timeout: 15_000, maxBuffer: 64 * 1024, env: process.env }
  );
  if (result.errorCode === 'ENOENT') throw new AwsSetupError('aws_setup_cli_missing');
  const region = result.exitCode === 0 ? String(result.stdout ?? '').trim() : '';
  return REGION.test(region) ? region : undefined;
}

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
  // The guided path's job input secret, created once by the bootstrap identity.
  'secretsmanager/create-secret',
  'secretsmanager/put-secret-value',
  'lambda/get-function-configuration',
  'lambda/invoke',
]);
const MUTATIONS = new Set([
  'cloudformation/create-change-set',
  'cloudformation/execute-change-set',
  's3api/put-object',
  'secretsmanager/create-secret',
  'secretsmanager/put-secret-value',
  'lambda/invoke',
]);
/**
 * The `lambda invoke` output file that keeps the response in memory: the CLI writes the function's
 * response to its own stdout (a pipe to this process), followed by its metadata document. Used for
 * a response that must never touch disk (the first administrator's setup token).
 */
export const STDOUT_RESPONSE = '/dev/stdout';
const REGION = /^[a-z]{2}(?:-[a-z]+)+-\d$/u;
const exactKeys = (value, required, optional = []) =>
  Object.keys(value).every((key) => required.includes(key) || optional.includes(key)) &&
  required.every((key) => Object.hasOwn(value, key));

/** Argument checks of the operations that have their own (the rest take generic JSON input). */
function validOperationInput(operation, input, region) {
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
  constructor(code, { ambiguous = false } = {}) {
    super(code);
    this.name = 'AwsSetupError';
    this.code = code;
    this.ambiguous = ambiguous;
  }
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
  if (/AccessDenied|UnauthorizedOperation/iu.test(raw))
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

async function runProcess(file, args, options) {
  try {
    return { exitCode: 0, ...(await execute(file, args, options)) };
  } catch (error) {
    return {
      exitCode: typeof error.code === 'number' ? error.code : 1,
      errorCode: error.killed ? 'ETIMEDOUT' : error.code,
      stderr: error.stderr ?? '',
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
 * Fixed operations and argv only. This transport cannot call Cloudflare, DNS or destructive CFN APIs.
 *
 * The identity is either a named AWS CLI `profile` or, for the guided path's operator, in-memory
 * temporary `credentials` (an async function returning `sts assume-role` credentials), handed to
 * the CLI process as environment variables only, never as arguments or files.
 */
export function createAwsSetupCli({ region, profile, credentials }, dependencies = {}) {
  if (
    !REGION.test(region ?? '') ||
    (credentials === undefined
      ? !/^[A-Za-z0-9_+=,.@-]{1,128}$/u.test(profile ?? '')
      : typeof credentials !== 'function' || profile !== undefined)
  )
    throw new AwsSetupError('aws_setup_cli_target_invalid');
  const run = dependencies.runProcess ?? runProcess;
  return async (service, action, input = {}, files = {}) => {
    const operation = `${service}/${action}`;
    const isInvoke = operation === 'lambda/invoke';
    const inMemory = isInvoke && files.response === STDOUT_RESPONSE;
    if (
      !OPERATIONS.has(operation) ||
      !input ||
      Array.isArray(input) ||
      !validOperationInput(operation, input, region) ||
      Object.keys(files).some((key) => !['body', 'secret', 'payload', 'response'].includes(key)) ||
      (files.body && operation !== 's3api/put-object') ||
      (files.secret &&
        !['secretsmanager/put-secret-value', 'secretsmanager/create-secret'].includes(operation)) ||
      (operation === 'secretsmanager/create-secret' && !files.secret) ||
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
    ];
    if (files.body) args.push('--body', files.body);
    if (files.secret) args.push('--secret-string', `file://${files.secret}`);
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
      const session = sessionCredentials(await credentials());
      env.AWS_ACCESS_KEY_ID = session.AccessKeyId;
      env.AWS_SECRET_ACCESS_KEY = session.SecretAccessKey;
      env.AWS_SESSION_TOKEN = session.SessionToken;
    }
    const result = await run('aws', args, {
      shell: false,
      encoding: 'utf8',
      timeout: operation === 'lambda/invoke' ? 930_000 : 45_000,
      maxBuffer: 4 * 1024 * 1024,
      env,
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

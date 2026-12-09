/**
 * Lambda-side process entry for the admin console (behind the Lambda Web Adapter).
 * It loads the BFF private key from a version-pinned Secrets Manager secret into the
 * process environment and only then starts the adapter-node server. Fail closed.
 */
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';

export type GetSecretString = (request: { secretId: string; versionId: string }) => Promise<string>;

type Environment = Record<string, string | undefined>;

const MAX_PEM_LENGTH = 16 * 1024;

function parseSecret(raw: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('aws_console_secret_invalid');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    throw new Error('aws_console_secret_invalid');
  const keys = Object.keys(parsed);
  const pem = (parsed as Record<string, unknown>).adminUiBffPrivateKeyPem;
  if (
    keys.length !== 1 ||
    keys[0] !== 'adminUiBffPrivateKeyPem' ||
    typeof pem !== 'string' ||
    pem.length === 0 ||
    pem.length > MAX_PEM_LENGTH ||
    !pem.startsWith('-----BEGIN ')
  )
    throw new Error('aws_console_secret_invalid');
  return pem;
}

/** Returns the environment entries to add; never includes secret text in an error. */
export async function loadConsoleSecrets(
  environment: Environment,
  getSecretString: GetSecretString
): Promise<Record<string, string>> {
  const secretId = environment.AUTHRIM_AWS_CONSOLE_SECRET_ARN ?? '';
  const versionId = environment.AUTHRIM_AWS_CONSOLE_SECRET_VERSION_ID ?? '';
  if (!secretId && !versionId) return {};
  if (!secretId || !versionId) throw new Error('aws_console_secret_configuration_invalid');
  if (environment.ADMIN_UI_BFF_PRIVATE_KEY_PEM)
    throw new Error('aws_console_secret_configuration_invalid');
  let raw: string;
  try {
    raw = await getSecretString({ secretId, versionId });
  } catch {
    throw new Error('aws_console_secret_unavailable');
  }
  if (typeof raw !== 'string') throw new Error('aws_console_secret_invalid');
  return { ADMIN_UI_BFF_PRIVATE_KEY_PEM: parseSecret(raw) };
}

export async function startConsole(options: {
  environment: Environment;
  getSecretString: GetSecretString;
  importServer: () => Promise<unknown>;
}): Promise<void> {
  const entries = await loadConsoleSecrets(options.environment, options.getSecretString);
  for (const [key, value] of Object.entries(entries)) options.environment[key] = value;
  await options.importServer();
}

async function main(): Promise<void> {
  const client = new SecretsManagerClient({
    maxAttempts: 2,
    ignoreConfiguredEndpointUrls: true,
    requestHandler: { connectionTimeout: 3_000, requestTimeout: 10_000 },
  });
  await startConsole({
    environment: process.env,
    getSecretString: async ({ secretId, versionId }) => {
      const result = await client.send(
        new GetSecretValueCommand({ SecretId: secretId, VersionId: versionId }),
        { abortSignal: AbortSignal.timeout(15_000) }
      );
      if (result.ARN !== secretId || result.VersionId !== versionId || !result.SecretString)
        throw new Error();
      return result.SecretString;
    },
    // The path is computed at runtime so esbuild leaves the adapter-node server out of this bundle.
    importServer: () => import(new URL('./index.js', import.meta.url).href),
  });
}

if (process.env.AUTHRIM_AWS_CONSOLE_START === '1') {
  main().catch((error: unknown) => {
    // Only the fixed code; never the cause, which could carry secret material.
    const code =
      error instanceof Error && /^aws_console_[a-z_]+$/u.test(error.message)
        ? error.message
        : 'aws_console_start_failed';
    process.stderr.write(`${code}\n`);
    process.exit(1);
  });
}

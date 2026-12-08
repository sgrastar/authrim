import { cloudflareCli } from './cf-cli.js';
import { cfLoginCommand } from './cf-session.js';

/** The command that signs the operator in to Cloudflare for the active CLI mode. */
export function cloudflareLoginCommand(env: NodeJS.ProcessEnv = process.env): string {
  return cloudflareCli(env) === 'cf' ? cfLoginCommand(env) : 'wrangler login';
}

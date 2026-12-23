/**
 * `aws init`: the guided AWS setup, one interactive and resumable command.
 *
 * This only asks questions and sequences the engine's subcommands (aws-guided-engine.ts); every
 * AWS fact and action stays in packages/ar-runtime-aws. Where the run stands is always read from
 * the engine's `status`, so every step is skipped when it is already done.
 *
 * Secrets: the one-time setup token is read from the pipe of `issue-admin`, shown once in a box
 * and kept in no variable that outlives that step. An MFA code is asked at the moment the engine
 * says it needs one and handed to that single invocation only (the engine reads it from argv).
 */
import { isAbsolute, join, resolve } from 'node:path';
import chalk from 'chalk';
import {
  detectSystemLocale,
  getAvailableLocales,
  initI18n,
  t,
  type Locale,
} from '../../i18n/index.js';
import {
  createGuidedEngine,
  ENGINE_INTERRUPTED,
  type GuidedEngine,
  type GuidedProgressEvent,
  type InterruptSource,
  ENGINE_STOPPED,
  ENGINE_STOPPED_FORCED,
  interruptsFromSignal,
} from './aws-guided-engine.js';
import { CaBundleError, digestCaFile, ensureCaBundle, type CaFetcher } from './aws-guided-ca.js';
import { createGuidedIo, type GuidedIo, type GuidedSpinner } from './aws-guided-io.js';
import { blockedMessage, box, phaseName, recordsTable } from './aws-guided-messages.js';
import {
  afterInfrastructure,
  AWS_GUIDED_DATABASE_CLASSES,
  buildGuidedAnswers,
  DEFAULT_GUIDED_DATABASE_CLASS,
  guidedCapacityParams,
  isGuidedDatabaseClass,
  type AwsGuidedDatabaseClass,
  certificatesIssued,
  DEFAULT_WEB_ADAPTER_LAYER_VERSION,
  deriveArguments,
  DNS_POLL_MS,
  factHosts,
  GUIDED_CONSOLE_READY_STAGE,
  guidedHostLayoutError,
  guidedManualHosts,
  manualRecordRows,
  resolveGuidedHosts,
  DOMAIN_RECORD_RETRY_MS,
  ENROLMENT_POLL_MS,
  GUIDED_BUILD_STEPS,
  GUIDED_EMAIL,
  GUIDED_PRINCIPAL,
  GUIDED_HOST,
  GUIDED_REGION,
  GUIDED_WAIT_LIMIT_MS,
  guidedDnsFacts,
  guidedRemainingSteps,
  guidedSummaryItems,
  hostRecordRows,
  LOGIN_REQUIRED,
  MFA_INVALID,
  MFA_REQUIRED,
  NOT_CONFIGURED,
  plainText as plain,
  PROCESS_FAILED,
  readAdminState,
  readGuidedProgress as readProgress,
  readIssuedLink,
  REGION_REQUIRED,
  resolveFinalizeWrites,
  RUN_TIMEOUT,
  savedGuidedFacts,
  shouldAskForRecordsAgain,
  translateGuidedText,
  type AwsGuidedDatabase as Database,
  type AwsGuidedWrites,
  type GuidedFacts as Facts,
  type GuidedProgress as Progress,
} from '../../core/aws-guided-steps.js';

export type AwsInitWrites = AwsGuidedWrites;
export { DEFAULT_WEB_ADAPTER_LAYER_VERSION };

export interface AwsInitOptions {
  name?: string;
  lang?: string;
  writes?: AwsInitWrites;
  /** The Authrim source repository (defaults to the current directory). */
  source?: string;
  /** The pinned Lambda Web Adapter arm64 layer version (no default exists in the repository). */
  webAdapterLayerVersion?: string;
  /** Absolute path of the RDS CA bundle (no copy exists in the repository). */
  caBundle?: string;
  /** The issuer host (asked when omitted; default: the console host). */
  issuerHost?: string;
  /** The login screen host (asked when omitted; default: the issuer host). */
  loginHost?: string;
  /** Opt-in Amazon SES sender address (disabled by default). */
  sesFromAddress?: string;
  /** Optional Amazon SES sender display name (requires sesFromAddress). */
  sesFromName?: string;
  /** i18n is already initialised (the startup menu started this command). */
  initialized?: boolean;
}

export interface AwsInitDependencies {
  engine?: GuidedEngine;
  io?: GuidedIo;
  signal?: AbortSignal;
  /** Each user interrupt, forwarded to the engine once. Defaults to the signal's abort. */
  interrupts?: InterruptSource;
  /** How often the passkey registration is checked (ms). */
  enrolmentPollMs?: number;
  /** How often certificates and the console host are checked while waiting for DNS (ms). */
  dnsPollMs?: number;
  /** Fetches the RDS CA bundle (tests never touch the network). */
  fetchCaBundle?: CaFetcher;
}

/**
 * The engine's environment name rule (setup-guided-layout.mjs); the engine re-checks it. The shared
 * GUIDED_ENVIRONMENT_NAME (core/aws-guided-steps.ts) is the same rule; tests pin both to the engine.
 */
// Same rule as the engine's ENVIRONMENT_NAME (setup-execution-plan.mjs): the endings below are the
// suffixes of this environment's own stack names, so a name ending in one would collide with
// another environment's stacks.
const ENVIRONMENT_NAME =
  /^(?!.*(?:-bootstrap|-bootstrap-aurora|-bootstrap-kms|-bootstrap-task|-access|-db|-workload|-console|-console-roles|-edge|-tenant-edge|-login|-login-roles)$)[a-z][a-z0-9-]{0,27}$/u;
const REGION = GUIDED_REGION;
const HOST = GUIDED_HOST;
const MFA_SERIAL = /^arn:aws:iam::\d{12}:mfa\/[A-Za-z0-9+=,.@_/-]{1,512}$/u;
class GuidedStop extends Error {
  constructor(
    readonly kind: 'blocked' | 'declined' | 'cancelled' | 'failed',
    readonly code?: string,
    readonly detail?: string
  ) {
    super(kind);
  }
}

/** The layer version to use: the flag, else the pinned default. */
export function resolveWebAdapterLayerVersion(options: AwsInitOptions): number {
  if (options.webAdapterLayerVersion === undefined) return DEFAULT_WEB_ADAPTER_LAYER_VERSION;
  const layer = Number(options.webAdapterLayerVersion);
  if (!/^\d{1,5}$/u.test(options.webAdapterLayerVersion) || layer < 1)
    throw new GuidedStop('failed', undefined, t('awsGuided.invalid.layer'));
  return layer;
}

class Flow {
  readonly engine: GuidedEngine;
  readonly io: GuidedIo;
  readonly signal: AbortSignal;
  readonly interrupts: InterruptSource;
  readonly root: string;
  name: string;
  mfaSerial?: string;
  mfaDefaultSerial?: string;
  profile?: string;
  email?: string;
  dnsMode?: string;
  host?: string;
  /** The manual hosts whose address records are shown once their distributions exist. */
  private manualHosts: string[] = [];
  private hostRecordTask?: Promise<void>;
  private activeSpinner?: GuidedSpinner;

  constructor(
    readonly options: AwsInitOptions,
    readonly deps: AwsInitDependencies,
    signal: AbortSignal
  ) {
    this.name = options.name ?? '';
    this.root = resolve(options.source ?? process.cwd());
    this.engine = deps.engine ?? createGuidedEngine(this.root);
    this.io = deps.io ?? createGuidedIo();
    this.signal = signal;
    this.interrupts = deps.interrupts ?? interruptsFromSignal(signal);
  }

  log(...lines: string[]) {
    for (const line of lines) this.io.log(line);
  }

  // ---- prompts and engine calls -------------------------------------------------------------

  /** Stops the running spinner while a prompt is open. */
  private async paused<T>(run: () => Promise<T>): Promise<T> {
    const spinner = this.activeSpinner;
    spinner?.stop();
    try {
      return await run();
    } finally {
      spinner?.start();
    }
  }

  private async askMfa(): Promise<{ serial: string; code: string }> {
    return this.paused(async () => {
      if (this.mfaSerial === undefined) {
        this.log(chalk.yellow(t('awsGuided.mfa.needed')));
        this.mfaSerial = await this.io.prompts.input({
          message: t('awsGuided.q.mfaSerial'),
          ...(this.mfaDefaultSerial ? { default: this.mfaDefaultSerial } : {}),
          validate: (value) => MFA_SERIAL.test(value.trim()) || t('awsGuided.invalid.mfaSerial'),
        });
        this.mfaSerial = this.mfaSerial.trim();
      }
      const code = await this.io.prompts.password({
        message: t('awsGuided.q.mfaCode'),
        validate: (value) => /^\d{6}$/u.test(value.trim()) || t('awsGuided.invalid.mfaCode'),
      });
      return { serial: this.mfaSerial, code: code.trim() };
    });
  }

  /**
   * One engine subcommand. A blocked result is handled in place only where the user can fix it
   * and the same call can be repeated: a missing MFA code, an expired AWS sign-in.
   */
  async call(
    subcommand: string,
    args: string[],
    options: { spinner?: GuidedSpinner; onProgress?: (event: GuidedProgressEvent) => void } = {}
  ): Promise<Record<string, unknown>> {
    this.assertActive();
    const previous = this.activeSpinner;
    this.activeSpinner = options.spinner;
    try {
      let mfa: { serial: string; code: string } | undefined;
      for (;;) {
        // The code is used by exactly this invocation and dropped.
        this.assertActive();
        const argv = mfa ? [...args, '--mfa-serial', mfa.serial, '--mfa-code', mfa.code] : args;
        mfa = undefined;
        const result = await this.engine.run(subcommand, argv, {
          onProgress: options.onProgress,
          signal: this.signal,
          interrupts: this.interrupts,
        });
        if (result.ok) return result.value;
        // The engine was forced to stop: its lock stays on purpose, say so.
        if (result.code === ENGINE_STOPPED_FORCED) throw new GuidedStop('blocked', result.code);
        if (
          this.signal.aborted ||
          result.code === ENGINE_INTERRUPTED ||
          result.code === ENGINE_STOPPED
        )
          throw new GuidedStop('cancelled');
        if (result.code === MFA_REQUIRED || result.code === MFA_INVALID) {
          mfa = await this.askMfa();
          continue;
        }
        if (result.code === LOGIN_REQUIRED) {
          const again = await this.paused(async () => {
            this.log(chalk.yellow(blockedMessage(result.code)));
            return this.io.prompts.select({
              message: t('awsGuided.retry.login', { profile: this.profile ?? '<profile>' }),
              choices: [
                { value: 'again', name: t('awsGuided.retry.again') },
                { value: 'stop', name: t('awsGuided.nothing') },
              ],
            });
          });
          if (again === 'again') continue;
        }
        throw new GuidedStop('blocked', result.code);
      }
    } finally {
      this.activeSpinner = previous;
    }
  }

  /** A spinner around one engine call; failure leaves a one-line mark and rethrows. */
  async step<T>(
    text: string,
    work: (spinner: GuidedSpinner) => Promise<T>,
    done?: string
  ): Promise<T> {
    this.assertActive();
    const spinner = this.io.spinner(text);
    spinner.start();
    try {
      const value = await work(spinner);
      spinner.succeed(done ?? text);
      return value;
    } catch (error) {
      if (error instanceof GuidedStop && error.kind === 'cancelled') spinner.stop();
      else spinner.fail(text);
      throw error;
    }
  }

  /** After an abort (Ctrl+C) no further engine subcommand or download may start. */
  private assertActive() {
    if (this.signal.aborted) throw new GuidedStop('cancelled');
  }

  async wait(ms: number) {
    await this.io.sleep(ms, this.signal);
    if (this.signal.aborted) throw new GuidedStop('cancelled');
  }

  // ---- the sequence --------------------------------------------------------------------------

  async run(): Promise<void> {
    this.assertActive();
    if (!this.options.initialized) await this.selectLanguage();
    this.printBanner();
    this.name =
      this.options.name ??
      (await this.io.prompts.input({
        message: t('awsGuided.q.name'),
        default: 'prod',
        validate: (value) => ENVIRONMENT_NAME.test(value) || t('awsGuided.invalid.name'),
      }));
    if (!ENVIRONMENT_NAME.test(this.name))
      throw new GuidedStop('failed', undefined, t('awsGuided.invalid.name'));

    let progress = await this.probe();
    let confirmed = false;
    if (progress) {
      await this.confirmContinue(progress);
    } else {
      const layer = resolveWebAdapterLayerVersion(this.options);
      const { answers, facts } = await this.askAnswers(layer);
      // Said before the confirmation and before configure writes anything: the hosts are fixed
      // from here on.
      this.log(
        '',
        chalk.yellow(t('awsGuided.hosts.permanent')),
        chalk.yellow(t('awsGuided.hosts.drTwin'))
      );
      // Nothing is created in AWS before this confirmation.
      await this.confirmSummary(facts);
      // `configure` packages the console and pins its digests into the plan, so the builds come
      // first; they are local and create nothing in AWS.
      await this.buildStep();
      // The account shown in the summary: configure refuses if the profile now resolves elsewhere.
      await this.configure(answers, facts.account, facts.principal ?? '');
      progress = await this.probe();
      if (!progress) throw new GuidedStop('blocked', NOT_CONFIGURED);
      confirmed = true;
    }
    await this.proceed(progress, confirmed);
  }

  private async proceed(initial: Progress, confirmed: boolean) {
    let progress = initial;
    const remaining = guidedRemainingSteps(initial);
    for (const item of remaining) {
      switch (item) {
        case 'infrastructure':
          if (progress.run === 'absent' && !confirmed) await this.summaryAndConfirm(progress);
          await this.domainStep();
          await this.runStep();
          progress = afterInfrastructure(progress);
          break;
        case 'signing-keys':
          await this.step(
            t('awsGuided.signing.running'),
            (spinner) => this.call('signing-keys', ['--name', this.name], { spinner }),
            t('awsGuided.signing.done')
          );
          break;
        case 'enrolment':
          await this.enrolmentStep(progress);
          break;
        case 'close-admin':
          await this.step(t('awsGuided.close.running'), (spinner) =>
            this.call('close-admin', ['--name', this.name], { spinner })
          );
          break;
        case 'finalize': {
          // A finalize already started keeps the writes it started with.
          this.noteWritesMismatch(progress);
          const writes = resolveFinalizeWrites(progress, this.options.writes);
          await this.step(
            t('awsGuided.finalize.running'),
            (spinner) =>
              this.call('finalize', ['--name', this.name, '--writes', writes], {
                spinner,
                onProgress: this.progressText(spinner),
              }),
            t('awsGuided.finalize.done')
          );
          progress = { ...progress, writes: (await this.probe())?.writes ?? writes };
          break;
        }
        case 'tenant':
          // The sign-in side: the rest of the run, after the console and its administrator.
          await this.step(
            t('awsGuided.tenant.running'),
            (spinner) =>
              this.call('run', ['--name', this.name], {
                spinner,
                onProgress: this.progressText(spinner),
              }),
            t('awsGuided.tenant.done')
          );
          break;
      }
    }
    if (!remaining.includes('finalize')) this.noteWritesMismatch(progress);
    await this.finalBox(progress.writes);
  }

  // ---- language and banner ---------------------------------------------------------------------

  private async selectLanguage() {
    let locale: Locale;
    if (this.options.lang) locale = this.options.lang as Locale;
    else {
      const system = detectSystemLocale();
      locale =
        system !== 'en'
          ? system
          : await this.io.prompts.select<Locale>({
              message: 'Select language / 言語を選択 / 选择语言',
              choices: getAvailableLocales().map((item) => ({
                value: item.code,
                name: item.nativeName,
              })),
            });
    }
    await initI18n(locale);
  }

  private printBanner() {
    this.log(
      '',
      chalk.cyan.bold(`  ${t('awsGuided.title')}`),
      `  ${t('awsGuided.intro')}`,
      chalk.gray(`  ${t('awsGuided.exitHint')}`),
      ''
    );
  }

  // ---- where the environment stands ------------------------------------------------------------

  private async probe(): Promise<Progress | undefined> {
    try {
      const spinner = this.io.spinner(t('awsGuided.status.checking'));
      spinner.start();
      try {
        return readProgress(await this.call('status', ['--name', this.name], { spinner }));
      } finally {
        spinner.stop();
      }
    } catch (error) {
      if (error instanceof GuidedStop && error.code === NOT_CONFIGURED) return undefined;
      throw error;
    }
  }

  private async confirmContinue(progress: Progress) {
    const mark = (done: boolean, running = false) =>
      t(
        done ? 'awsGuided.state.done' : running ? 'awsGuided.state.running' : 'awsGuided.state.todo'
      );
    const infrastructure = progress.run === 'complete';
    const consoleDone = progress.console === 'complete';
    this.log(
      '',
      t('awsGuided.existing.found', { name: this.name }),
      `  ${t('awsGuided.step.configure')}: ${mark(true)}`,
      `  ${t('awsGuided.step.infrastructure')}: ${
        progress.run === 'blocked'
          ? t('awsGuided.state.blocked')
          : mark(infrastructure, progress.run === 'inProgress')
      }`,
      ...(progress.console === undefined
        ? []
        : [
            `  ${t('awsGuided.step.console')}: ${mark(consoleDone, progress.console === 'inProgress')}`,
          ]),
      `  ${t('awsGuided.step.signingKeys')}: ${mark(progress.signingKeys)}`,
      `  ${t('awsGuided.step.adminLink')}: ${mark(progress.issueAdmin)}`,
      `  ${t('awsGuided.step.enrolled')}: ${mark(progress.enrolled)}`,
      `  ${t('awsGuided.step.closed')}: ${mark(progress.closed)}`,
      `  ${t('awsGuided.step.finalized')}: ${mark(progress.finalized === 'complete')}`,
      ...(progress.tenant === undefined
        ? []
        : [
            `  ${t('awsGuided.step.tenant')}: ${
              progress.tenant === 'blocked'
                ? t('awsGuided.state.blocked')
                : mark(progress.tenant === 'complete', progress.tenant === 'inProgress')
            }`,
          ]),
      ...(progress.capacity
        ? [`  ${t('awsGuided.summary.capacity', guidedCapacityParams(progress.capacity))}`]
        : []),
      ...(progress.writes
        ? [`  ${t('awsGuided.existing.writes')}: ${t(`awsGuided.final.writes.${progress.writes}`)}`]
        : []),
      ''
    );
    if (progress.finalized === 'complete' && progress.tenant === 'complete') return;
    const choice = await this.io.prompts.select({
      message: t('awsGuided.existing.continue'),
      choices: [
        { value: 'continue', name: t('awsGuided.existing.continue') },
        { value: 'stop', name: t('awsGuided.nothing') },
      ],
    });
    if (choice === 'stop') throw new GuidedStop('cancelled');
  }

  // ---- questions and configure -----------------------------------------------------------------

  private async askRegion(initial?: string): Promise<string> {
    return this.io.prompts.input({
      message: t('awsGuided.q.region'),
      ...(initial ? { default: initial } : {}),
      validate: (value) => REGION.test(value.trim()) || t('awsGuided.invalid.region'),
    });
  }

  private async derive(
    profile: string,
    initialRegion?: string,
    consoleHost?: string,
    hosts: { issuerHost?: string; loginHost?: string } = {}
  ) {
    let region = initialRegion;
    for (;;) {
      const spinner = this.io.spinner(t('awsGuided.derive.checking'));
      spinner.start();
      try {
        const value = await this.call(
          'derive',
          deriveArguments(profile, region, consoleHost, hosts),
          { spinner }
        );
        spinner.stop();
        return value;
      } catch (error) {
        spinner.stop();
        if (error instanceof GuidedStop && error.code === REGION_REQUIRED) {
          this.log(t('awsGuided.derive.regionNeeded'));
          region = (await this.askRegion()).trim();
          continue;
        }
        throw error;
      }
    }
  }

  private async askAnswers(
    layer: number
  ): Promise<{ answers: Record<string, unknown>; facts: Facts }> {
    const saved = (await this.io.readEnvironmentFile(this.root, this.name, 'answers.json')) ?? {};
    const text = (value: unknown) => (typeof value === 'string' ? value : undefined);
    this.profile = (
      await this.io.prompts.input({
        message: t('awsGuided.q.profile'),
        default: text(saved.bootstrapProfile) ?? process.env.AWS_PROFILE ?? 'default',
      })
    ).trim();

    let derived = await this.derive(this.profile, text(saved.region));
    for (;;) {
      this.log(
        t('awsGuided.derive.account', {
          account: String(derived.accountId),
          region: String(derived.region),
        }),
        chalk.gray(
          t('awsGuided.derive.principal', { principal: String(derived.bootstrapPrincipalArn) })
        )
      );
      const choice = await this.io.prompts.select({
        message: t('awsGuided.derive.use'),
        choices: [
          { value: 'use', name: t('awsGuided.derive.useYes') },
          { value: 'region', name: t('awsGuided.derive.changeRegion') },
          { value: 'stop', name: t('awsGuided.nothing') },
        ],
      });
      if (choice === 'stop') throw new GuidedStop('cancelled');
      if (choice === 'use') break;
      derived = await this.derive(
        this.profile,
        (await this.askRegion(String(derived.region))).trim()
      );
    }
    const principal = String(derived.bootstrapPrincipalArn);
    const region = String(derived.region);
    const ca = await this.caBundle(region);
    const userName = /^arn:aws:iam::(\d{12}):user\/(?:.*\/)?([^/]+)$/u.exec(principal);
    if (userName) {
      this.mfaDefaultSerial = `arn:aws:iam::${userName[1]}:mfa/${userName[2]}`;
      this.log(chalk.yellow(t('awsGuided.mfa.needed')));
      this.mfaSerial = (
        await this.io.prompts.input({
          message: t('awsGuided.q.mfaSerial'),
          default: this.mfaDefaultSerial,
          validate: (value) => MFA_SERIAL.test(value.trim()) || t('awsGuided.invalid.mfaSerial'),
        })
      ).trim();
    }

    const savedHost = text(saved.consoleOrigin)?.replace(/^https:\/\//u, '');
    const host = (
      await this.io.prompts.input({
        message: t('awsGuided.q.host'),
        ...(savedHost ? { default: savedHost } : {}),
        validate: (value) => HOST.test(value.trim().toLowerCase()) || t('awsGuided.invalid.host'),
      })
    )
      .trim()
      .toLowerCase();
    const layout = await this.askHosts(host, saved);
    // Read-only: does the engine find a Route 53 zone for the hosts? (older engines omit `dns`)
    const dnsInfo = await this.derive(this.profile, region, host, layout);
    const database = await this.io.prompts.select<Database>({
      message: t('awsGuided.q.database'),
      choices: [
        { value: 'postgresql', name: t('awsGuided.database.rds') },
        { value: 'aurora-postgresql', name: t('awsGuided.database.aurora') },
      ],
    });
    // Saved answers without a class are an environment on the template defaults: the engine
    // refuses one added now.
    const unsized = saved.database === 'postgresql' && saved.databaseClass === undefined;
    const databaseClass =
      database === 'postgresql' && !unsized
        ? await this.io.prompts.select<AwsGuidedDatabaseClass>({
            message: t('awsGuided.q.databaseClass'),
            default: isGuidedDatabaseClass(saved.databaseClass)
              ? saved.databaseClass
              : DEFAULT_GUIDED_DATABASE_CLASS,
            choices: Object.entries(AWS_GUIDED_DATABASE_CLASSES).map(([name, n]) => ({
              value: name as AwsGuidedDatabaseClass,
              name: t(
                name === DEFAULT_GUIDED_DATABASE_CLASS
                  ? 'awsGuided.databaseClass.default'
                  : 'awsGuided.databaseClass.option',
                { databaseClass: name, n }
              ),
            })),
          })
        : undefined;
    this.email = (
      await this.io.prompts.input({
        message: t('awsGuided.q.email'),
        validate: (value) => GUIDED_EMAIL.test(value.trim()) || t('awsGuided.invalid.email'),
      })
    ).trim();

    const sesFromAddress = this.options.sesFromAddress?.trim();
    const sesFromName = this.options.sesFromName?.trim();
    if (sesFromAddress !== undefined && (!sesFromAddress || !GUIDED_EMAIL.test(sesFromAddress))) {
      throw new GuidedStop('failed', undefined, t('awsGuided.invalid.email'));
    }
    if (sesFromName !== undefined && !sesFromAddress) {
      throw new GuidedStop('failed', undefined, t('awsGuided.invalid.email'));
    }
    const answers = buildGuidedAnswers({
      name: this.name,
      region,
      profile: this.profile,
      host,
      issuerHost: layout.issuerHost,
      loginHost: layout.loginHost,
      layer,
      database,
      ...(databaseClass ? { databaseClass } : {}),
      caPath: ca.path,
      ...(sesFromAddress ? { sesFromAddress } : {}),
      ...(sesFromName ? { sesFromName } : {}),
    });
    return {
      answers,
      facts: {
        account: String(derived.accountId),
        region,
        principal,
        host,
        ...factHosts(layout),
        database,
        ...(databaseClass ? { databaseClass } : {}),
        layer,
        caPath: ca.path,
        caDigest: ca.sha256,
        email: this.email,
        ...guidedDnsFacts(dnsInfo),
        stacks: [],
      },
    };
  }

  /**
   * The issuer and login screen hosts: the flags, else asked (Enter keeps the default: the issuer
   * on the console host, the login screen on the issuer host). A layout the engine refuses is
   * refused here first, with its reason.
   */
  private async askHosts(consoleHost: string, saved: Record<string, unknown>) {
    const text = (value: unknown) =>
      typeof value === 'string' ? value.replace(/^https:\/\//u, '') : undefined;
    const valid = (value: string) => HOST.test(value);
    const flag = (value: string | undefined) => {
      if (value === undefined) return undefined;
      const host = value.trim().toLowerCase();
      if (!valid(host)) throw new GuidedStop('failed', undefined, t('awsGuided.invalid.host'));
      return host;
    };
    const ask = async (
      message: string,
      fallback: string,
      other: (value: string) => { issuerHost?: string; loginHost?: string }
    ) =>
      (
        await this.io.prompts.input({
          message,
          default: fallback,
          validate: (value) => {
            const host = value.trim().toLowerCase();
            if (!valid(host)) return t('awsGuided.invalid.host');
            return guidedHostLayoutError(resolveGuidedHosts({ host: consoleHost, ...other(host) }))
              ? t('awsGuided.invalid.hostLayout')
              : true;
          },
        })
      )
        .trim()
        .toLowerCase();
    const issuerHost =
      flag(this.options.issuerHost) ??
      (await ask(t('awsGuided.q.issuerHost'), text(saved.issuerOrigin) ?? consoleHost, (value) => ({
        issuerHost: value,
      })));
    const loginHost =
      flag(this.options.loginHost) ??
      (await ask(t('awsGuided.q.loginHost'), text(saved.loginUiOrigin) ?? issuerHost, (value) => ({
        issuerHost,
        loginHost: value,
      })));
    const layout = resolveGuidedHosts({ host: consoleHost, issuerHost, loginHost });
    if (guidedHostLayoutError(layout))
      throw new GuidedStop('failed', undefined, t('awsGuided.invalid.hostLayout'));
    return layout;
  }

  /** The CA bundle: the file named with --ca-bundle, else the downloaded (or saved) AWS bundle. */
  private async caBundle(region: string): Promise<{ path: string; sha256: string }> {
    if (this.options.caBundle !== undefined) {
      const path = this.options.caBundle;
      const digest = isAbsolute(path) ? await digestCaFile(path) : undefined;
      if (!digest) throw new GuidedStop('failed', undefined, t('awsGuided.invalid.caBundle'));
      return { path, sha256: digest };
    }
    const spinner = this.io.spinner(t('awsGuided.ca.downloading', { region }));
    spinner.start();
    try {
      const bundle = await ensureCaBundle({
        root: this.root,
        name: this.name,
        region,
        fetcher: this.deps.fetchCaBundle,
        signal: this.signal,
      });
      spinner.stop();
      this.assertActive();
      return bundle;
    } catch (error) {
      spinner.stop();
      this.assertActive();
      if (error instanceof CaBundleError)
        throw new GuidedStop('failed', undefined, t(error.messageKey, error.params));
      throw error;
    }
  }

  private async configure(
    answers: Record<string, unknown>,
    expectedAccount: string,
    expectedPrincipal: string
  ) {
    const file = await this.io.writeAnswers(answers);
    const pin = [
      ...(/^\d{12}$/u.test(expectedAccount) ? ['--expected-account', expectedAccount] : []),
      ...(GUIDED_PRINCIPAL.test(expectedPrincipal)
        ? ['--expected-principal', expectedPrincipal]
        : []),
    ];
    try {
      await this.step(
        t('awsGuided.configure.running'),
        (spinner) =>
          this.call(
            'configure',
            [
              '--answers',
              file.path,
              ...pin,
              // Saved by the engine, so a resumed `aws init` without --writes keeps the choice.
              ...(this.options.writes ? ['--writes', this.options.writes] : []),
            ],
            { spinner }
          ),
        t('awsGuided.configure.done')
      );
    } finally {
      await file.cleanup();
    }
  }

  // ---- the console host: certificates and DNS --------------------------------------------------

  private async domainStep() {
    let described = await this.call('domain', ['--name', this.name]);
    this.host = String(described.host);
    this.manualHosts = guidedManualHosts(described);
    this.dnsMode = this.manualHosts.length > 0 ? 'manual' : String(described.status);
    if (this.dnsMode !== 'manual') {
      this.log(t('awsGuided.domain.auto', { host: this.host }));
      return;
    }
    const issued = certificatesIssued;
    for (let attempt = 0; shouldAskForRecordsAgain(described, attempt); attempt += 1) {
      this.log(chalk.gray(t('awsGuided.domain.noRecordsYet')));
      await this.wait(DOMAIN_RECORD_RETRY_MS);
      described = await this.call('domain', ['--name', this.name]);
    }
    const rows = manualRecordRows(described);
    if (rows.length > 0)
      this.log(
        '',
        t('awsGuided.domain.manualIntro', { host: this.manualHosts.join(', ') }),
        ...recordsTable(rows),
        ''
      );
    if (issued(described)) return;
    const deadline = this.io.now() + GUIDED_WAIT_LIMIT_MS;
    await this.step(
      t('awsGuided.domain.waitCerts'),
      async (spinner) => {
        for (;;) {
          const status = await this.call('domain-status', ['--name', this.name], { spinner });
          if (issued(status)) return;
          if (this.io.now() > deadline) throw new GuidedStop('blocked', RUN_TIMEOUT);
          await this.wait(this.deps.dnsPollMs ?? DNS_POLL_MS);
        }
      },
      t('awsGuided.domain.certsIssued')
    );
  }

  /** Manual mode, once the distributions exist: the records that make the hosts reach them. */
  private showHostRecord(spinner: GuidedSpinner): Promise<void> {
    return (async () => {
      const described = await this.call('domain', ['--name', this.name]);
      const hosts = this.manualHosts.length > 0 ? this.manualHosts : [this.host ?? ''];
      const rows = hostRecordRows(described, hosts);
      if (rows.length === 0) return;
      spinner.stop();
      this.log(
        '',
        hosts.length > 1
          ? t('awsGuided.domain.hostRecords')
          : t('awsGuided.domain.hostRecord', { host: hosts[0] ?? '' }),
        ...recordsTable(rows),
        ''
      );
      spinner.start();
    })();
  }

  // ---- summary, build, run ---------------------------------------------------------------------

  /** Resume after configure: the summary from the saved files. */
  private async summaryAndConfirm(progress: Progress) {
    const answers = (await this.io.readEnvironmentFile(this.root, this.name, 'answers.json')) ?? {};
    const config = (await this.io.readEnvironmentFile(this.root, this.name, 'config.json')) ?? {};
    const facts = savedGuidedFacts(answers, config, progress, this.email);
    await this.confirmSummary({ ...facts, caDigest: (await digestCaFile(facts.caPath)) ?? '?' });
  }

  private async confirmSummary(facts: Facts) {
    this.log(
      ...box(
        t('awsGuided.summary.title'),
        guidedSummaryItems(facts, this.name).map((item) => translateGuidedText(item, t))
      )
    );
    const confirmed = await this.io.prompts.confirm({
      message: t('awsGuided.summary.confirm'),
      default: false,
    });
    if (!confirmed) throw new GuidedStop('declined');
  }

  /**
   * The workspace builds the engine's packaging expects (the same two commands as the
   * `package:admin-console` script of packages/ar-runtime-aws). Done once, before the plan is
   * pinned: rebuilding after that would change the pinned inputs.
   */
  private async buildStep() {
    for (const item of GUIDED_BUILD_STEPS) {
      const text = t(item.textKey);
      const spinner = this.io.spinner(text);
      spinner.start();
      const result = await this.io.build(
        { command: item.command, args: [...item.args] },
        this.root,
        this.signal
      );
      if (this.signal.aborted) {
        spinner.stop();
        throw new GuidedStop('cancelled');
      }
      if (!result.ok) {
        spinner.fail(text);
        this.log(t('awsGuided.build.failed'), result.output.trimEnd());
        throw new GuidedStop('failed');
      }
      spinner.succeed(t('awsGuided.build.done'));
    }
  }

  private progressText(spinner: GuidedSpinner) {
    return (event: GuidedProgressEvent) => {
      const phase = phaseName(event.stage);
      spinner.text =
        event.status === 'waiting' ? t('awsGuided.run.waiting', { phase }) : `${phase}...`;
      if (
        (event.stage === 'console-dns' || event.stage === 'hosts-dns') &&
        event.status === 'waiting' &&
        this.dnsMode === 'manual'
      )
        this.hostRecordTask ??= this.showHostRecord(spinner).catch(() => undefined);
    };
  }

  private async runStep() {
    await this.step(
      t('awsGuided.run.start'),
      async (spinner) => {
        // Up to the console: the sign-in side follows once the administrator exists.
        await this.call('run', ['--name', this.name, '--through', GUIDED_CONSOLE_READY_STAGE], {
          spinner,
          onProgress: this.progressText(spinner),
        });
        await this.hostRecordTask;
      },
      t('awsGuided.run.done')
    );
  }

  // ---- the first administrator -----------------------------------------------------------------

  private async enrolmentStep(progress: Progress) {
    let expiresAt: number | undefined;
    let reuse = false;
    if (progress.issueAdmin) {
      const status = readAdminState(await this.adminStatus());
      if (status.enrolled) return;
      if (status.pending && status.expiresAt !== undefined) {
        this.log(chalk.yellow(t('awsGuided.admin.existingPending')));
        const choice = await this.io.prompts.select({
          message: t('awsGuided.admin.expiredChoice'),
          choices: [
            { value: 'wait', name: t('awsGuided.admin.waitExisting') },
            { value: 'new', name: t('awsGuided.admin.newLink') },
            { value: 'stop', name: t('awsGuided.nothing') },
          ],
        });
        if (choice === 'stop') throw new GuidedStop('cancelled');
        reuse = choice === 'wait';
        expiresAt = status.expiresAt;
      }
    }
    for (;;) {
      if (!reuse) expiresAt = await this.issueLink();
      reuse = false;
      if (await this.waitForEnrolment(expiresAt ?? 0)) {
        this.log(chalk.green(t('awsGuided.admin.enrolled')));
        return;
      }
      this.log(chalk.yellow(t('awsGuided.admin.expired')));
      const choice = await this.io.prompts.select({
        message: t('awsGuided.admin.expiredChoice'),
        choices: [
          { value: 'new', name: t('awsGuided.admin.newLink') },
          { value: 'stop', name: t('awsGuided.nothing') },
        ],
      });
      if (choice === 'stop') throw new GuidedStop('cancelled');
    }
  }

  private async adminStatus() {
    return this.step(t('awsGuided.admin.checking'), (spinner) =>
      this.call('admin-status', ['--name', this.name], { spinner })
    );
  }

  /** Issues the link, shows it once, and returns its expiry (epoch ms). */
  private async issueLink(): Promise<number> {
    this.email ??= (
      await this.io.prompts.input({
        message: t('awsGuided.admin.email'),
        validate: (value) => GUIDED_EMAIL.test(value.trim()) || t('awsGuided.invalid.email'),
      })
    ).trim();
    const issued = await this.step(t('awsGuided.admin.issuing'), (spinner) =>
      this.call('issue-admin', ['--name', this.name, '--email', this.email ?? ''], { spinner })
    );
    const link = readIssuedLink(issued);
    if (!link) throw new GuidedStop('blocked', PROCESS_FAILED);
    const { expiresAt } = link;
    const time = new Date(expiresAt).toLocaleString();
    // The only place the setup URL is written; nothing else keeps it.
    this.log(
      ...box(t('awsGuided.admin.boxTitle'), [
        t('awsGuided.admin.open'),
        '',
        `  ${chalk.cyan(link.setupUrl)}`,
        '',
        chalk.yellow(`  - ${t('awsGuided.admin.noteExpires', { time })}`),
        chalk.yellow(`  - ${t('awsGuided.admin.noteOnce')}`),
        chalk.yellow(`  - ${t('awsGuided.admin.noteUse')}`),
      ])
    );
    return expiresAt;
  }

  /** True once enrolled; false when the link ended (expired or revoked) first. */
  private async waitForEnrolment(expiresAt: number): Promise<boolean> {
    const time = new Date(expiresAt).toLocaleString();
    for (;;) {
      if (this.mfaSerial !== undefined) {
        // An IAM user needs a new MFA code for every check, so the user says when to check.
        const choice = await this.io.prompts.select({
          message: t('awsGuided.admin.manualPrompt'),
          choices: [
            { value: 'check', name: t('awsGuided.admin.checkNow') },
            { value: 'new', name: t('awsGuided.admin.newLink') },
            { value: 'stop', name: t('awsGuided.nothing') },
          ],
        });
        if (choice === 'stop') throw new GuidedStop('cancelled');
        if (choice === 'new') return false;
        const status = readAdminState(await this.adminStatus());
        if (status.enrolled) return true;
        if (!status.pending) return false;
        this.log(t('awsGuided.admin.stillPending'));
        continue;
      }
      const spinner = this.io.spinner(t('awsGuided.admin.waiting', { time }));
      spinner.start();
      try {
        for (;;) {
          const status = readAdminState(
            await this.call('admin-status', ['--name', this.name], { spinner })
          );
          if (status.enrolled) {
            spinner.stop();
            return true;
          }
          if (!status.pending || this.io.now() > expiresAt) {
            spinner.stop();
            return false;
          }
          if (this.mfaSerial !== undefined) break;
          await this.wait(this.deps.enrolmentPollMs ?? ENROLMENT_POLL_MS);
        }
      } finally {
        spinner.stop();
      }
    }
  }

  // ---- the end ---------------------------------------------------------------------------------

  /** `--writes` has no effect once the environment is finalized (or finalizing): say so. */
  private noteWritesMismatch(progress: Progress) {
    if (this.options.writes && progress.writes && this.options.writes !== progress.writes)
      this.log(
        chalk.yellow(
          t('awsGuided.final.writesIgnored', {
            requested: t(`awsGuided.final.writes.${this.options.writes}`),
            actual: t(`awsGuided.final.writes.${progress.writes}`),
          })
        )
      );
  }

  private async finalBox(writes?: AwsInitWrites) {
    const answers = (await this.io.readEnvironmentFile(this.root, this.name, 'answers.json')) ?? {};
    this.log(
      ...box(t('awsGuided.final.title'), [
        t('awsGuided.final.console', {
          url: plain(answers.consoleOrigin, `https://${this.host ?? ''}`),
        }),
        writes
          ? t('awsGuided.final.enabled', { writes: t(`awsGuided.final.writes.${writes}`) })
          : t('awsGuided.final.enabledUnknown'),
        t('awsGuided.final.state', { path: join(this.root, '.authrim', 'aws', this.name) }),
        t('awsGuided.final.status', { name: this.name }),
      ])
    );
  }
}

/** The command. Returns the process exit code. */
export async function runAwsInit(
  options: AwsInitOptions = {},
  dependencies: AwsInitDependencies = {}
): Promise<number> {
  const controller = new AbortController();
  const listeners = new Set<() => void>();
  // Every Ctrl+C (also SIGTERM / SIGHUP) arrives here once: the terminal's signal reaches only
  // this process (the engine runs in its own process group; with a spinner on, ora's raw-mode
  // stdin emits SIGINT in-process). Each one is forwarded to the engine as one signal.
  const onInterrupt = () => {
    controller.abort();
    for (const listener of [...listeners]) listener();
  };
  const own = !dependencies.signal;
  const interrupts: InterruptSource = {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  if (own)
    for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(name, onInterrupt);
  const signal = dependencies.signal ?? controller.signal;
  if (own) dependencies = { ...dependencies, interrupts };
  const flow = new Flow(options, dependencies, signal);
  const hint = () =>
    flow.log('', chalk.gray(t('awsGuided.resume.hint', { name: flow.name || '<name>' })));
  try {
    await flow.run();
    return 0;
  } catch (error) {
    if (error instanceof GuidedStop) {
      if (error.kind === 'declined') {
        flow.log('', t('awsGuided.summary.declined'));
        return 0;
      }
      if (error.kind === 'cancelled') {
        hint();
        return signal.aborted ? 130 : 0;
      }
      if (error.kind === 'blocked' && error.code) {
        flow.log('', chalk.red(blockedMessage(error.code)), chalk.gray(`  code: ${error.code}`));
        hint();
        return 2;
      }
      if (error.detail) flow.log('', chalk.red(error.detail));
      hint();
      return 2;
    }
    if (error instanceof Error && error.name === 'ExitPromptError') {
      hint();
      return 0;
    }
    throw error;
  } finally {
    if (own)
      for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.off(name, onInterrupt);
  }
}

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
import {
  blockedMessage,
  box,
  LOGIN_REQUIRED,
  MFA_INVALID,
  MFA_REQUIRED,
  NOT_CONFIGURED,
  phaseName,
  recordRows,
  recordsTable,
  REGION_REQUIRED,
} from './aws-guided-messages.js';

export type AwsInitWrites = 'administration' | 'settings' | 'none';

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
  /** i18n is already initialised (the startup menu started this command). */
  initialized?: boolean;
}

/**
 * The pinned default of the Lambda Web Adapter arm64 layer version the console runs on: the version
 * the project's real-AWS console trial used. `--web-adapter-layer-version` overrides it.
 */
export const DEFAULT_WEB_ADAPTER_LAYER_VERSION = 30;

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

/** The engine's environment name rule (setup-guided-layout.mjs); the engine re-checks it. */
// Same rule as the engine's ENVIRONMENT_NAME (setup-execution-plan.mjs): the endings below are the
// suffixes of this environment's own stack names, so a name ending in one would collide with
// another environment's stacks.
const ENVIRONMENT_NAME =
  /^(?!.*(?:-bootstrap|-bootstrap-aurora|-bootstrap-kms|-access|-db|-workload|-console|-console-roles)$)[a-z][a-z0-9-]{0,27}$/u;
const REGION = /^[a-z]{2}(?:-[a-z]+)+-\d$/u;
const HOST = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u;
const MFA_SERIAL = /^arn:aws:iam::\d{12}:mfa\/[A-Za-z0-9+=,.@_/-]{1,512}$/u;
const WRITES: readonly AwsInitWrites[] = ['administration', 'settings', 'none'];
const WAIT_LIMIT_MS = 2 * 60 * 60_000;
type Database = 'postgresql' | 'aurora-postgresql';

/** A value from an engine file or result as text, or the fallback. */
const plain = (value: unknown, fallback: string): string =>
  typeof value === 'string' || typeof value === 'number' ? String(value) : fallback;

class GuidedStop extends Error {
  constructor(
    readonly kind: 'blocked' | 'declined' | 'cancelled' | 'failed',
    readonly code?: string,
    readonly detail?: string
  ) {
    super(kind);
  }
}

interface Progress {
  run: string;
  console?: string;
  domain?: string;
  signingKeys: boolean;
  issueAdmin: boolean;
  enrolled: boolean;
  closed: boolean;
  finalized: string;
  /** What the environment was (or is being) finalized with; absent before, or on an older engine. */
  writes?: AwsInitWrites;
}

function readProgress(value: Record<string, unknown>): Progress {
  const steps = (value.steps ?? {}) as Record<string, unknown>;
  const text = (item: unknown) => (typeof item === 'string' ? item : undefined);
  return {
    run: text(steps.run) ?? 'absent',
    console: text(steps.console),
    domain: text(steps.domain),
    signingKeys: steps.signingKeys === true,
    issueAdmin: steps.issueAdmin === true,
    enrolled: steps.enrolled === true,
    closed: steps.closed === true,
    finalized: text(steps.finalized) ?? 'absent',
    ...(WRITES.includes(value.writes as AwsInitWrites)
      ? { writes: value.writes as AwsInitWrites }
      : {}),
  };
}

/** The layer version to use: the flag, else the pinned default. */
export function resolveWebAdapterLayerVersion(options: AwsInitOptions): number {
  if (options.webAdapterLayerVersion === undefined) return DEFAULT_WEB_ADAPTER_LAYER_VERSION;
  const layer = Number(options.webAdapterLayerVersion);
  if (!/^\d{1,5}$/u.test(options.webAdapterLayerVersion) || layer < 1)
    throw new GuidedStop('failed', undefined, t('awsGuided.invalid.layer'));
  return layer;
}

interface Facts {
  account: string;
  region: string;
  principal?: string;
  host: string;
  database: Database;
  layer: number;
  caPath: string;
  caDigest: string;
  email?: string;
  dns: 'route53' | 'manual' | 'unknown';
  /** The Route 53 zone the records go into, when DNS is automatic and the engine says which. */
  zone?: string;
  stacks: string[];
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
      // Nothing is created in AWS before this confirmation.
      await this.confirmSummary(facts);
      // `configure` packages the console and pins its digests into the plan, so the builds come
      // first; they are local and create nothing in AWS.
      await this.buildStep();
      await this.configure(answers);
      progress = await this.probe();
      if (!progress) throw new GuidedStop('blocked', NOT_CONFIGURED);
      confirmed = true;
    }
    await this.proceed(progress, confirmed);
  }

  private async proceed(initial: Progress, confirmed: boolean) {
    let progress = initial;
    const infrastructureDone = () =>
      progress.run === 'complete' &&
      (progress.console === undefined || progress.console === 'complete');
    if (!infrastructureDone()) {
      if (progress.run === 'absent' && !confirmed) await this.summaryAndConfirm(progress);
      await this.domainStep();
      await this.runStep();
      progress = {
        ...progress,
        run: 'complete',
        console: progress.console ? 'complete' : undefined,
      };
    }
    if (!progress.signingKeys)
      await this.step(
        t('awsGuided.signing.running'),
        (spinner) => this.call('signing-keys', ['--name', this.name], { spinner }),
        t('awsGuided.signing.done')
      );
    if (progress.finalized !== 'complete') {
      if (!progress.enrolled && !progress.closed) await this.enrolmentStep(progress);
      if (!progress.closed)
        await this.step(t('awsGuided.close.running'), (spinner) =>
          this.call('close-admin', ['--name', this.name], { spinner })
        );
      // A finalize already started keeps the writes it started with.
      this.noteWritesMismatch(progress);
      const writes = progress.writes ?? this.options.writes ?? 'administration';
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
    } else this.noteWritesMismatch(progress);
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
      ...(progress.writes
        ? [`  ${t('awsGuided.existing.writes')}: ${t(`awsGuided.final.writes.${progress.writes}`)}`]
        : []),
      ''
    );
    if (progress.finalized === 'complete') return;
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

  private async derive(profile: string, initialRegion?: string, consoleHost?: string) {
    let region = initialRegion;
    for (;;) {
      const spinner = this.io.spinner(t('awsGuided.derive.checking'));
      spinner.start();
      try {
        const value = await this.call(
          'derive',
          [
            '--bootstrap-profile',
            profile,
            ...(region ? ['--region', region] : []),
            ...(consoleHost ? ['--console-host', consoleHost] : []),
          ],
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
    // Read-only: does the engine find a Route 53 zone for this host? (older engines omit `dns`)
    const dnsInfo = await this.derive(this.profile, region, host);
    const zone = (dnsInfo.hostedZone ?? {}) as Record<string, unknown>;
    const database = await this.io.prompts.select<Database>({
      message: t('awsGuided.q.database'),
      choices: [
        { value: 'postgresql', name: t('awsGuided.database.rds') },
        { value: 'aurora-postgresql', name: t('awsGuided.database.aurora') },
      ],
    });
    this.email = (
      await this.io.prompts.input({
        message: t('awsGuided.q.email'),
        validate: (value) =>
          /^[^\s@]+@[^\s@]+$/u.test(value.trim()) || t('awsGuided.invalid.email'),
      })
    ).trim();

    const answers = {
      name: this.name,
      region,
      bootstrapProfile: this.profile,
      consoleOrigin: `https://${host}`,
      webAdapterLayerVersion: layer,
      database,
      caBundlePath: ca.path,
    };
    return {
      answers,
      facts: {
        account: String(derived.accountId),
        region,
        principal,
        host,
        database,
        layer,
        caPath: ca.path,
        caDigest: ca.sha256,
        email: this.email,
        dns:
          dnsInfo.dns === 'automatic' ? 'route53' : dnsInfo.dns === 'manual' ? 'manual' : 'unknown',
        ...(dnsInfo.dns === 'automatic' && typeof zone.name === 'string'
          ? { zone: zone.name }
          : {}),
        stacks: [],
      },
    };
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

  private async configure(answers: Record<string, unknown>) {
    const file = await this.io.writeAnswers(answers);
    try {
      await this.step(
        t('awsGuided.configure.running'),
        (spinner) => this.call('configure', ['--answers', file.path], { spinner }),
        t('awsGuided.configure.done')
      );
    } finally {
      await file.cleanup();
    }
  }

  // ---- the console host: certificates and DNS --------------------------------------------------

  private async domainStep() {
    let described = await this.call('domain', ['--name', this.name]);
    this.dnsMode = String(described.status);
    this.host = String(described.host);
    if (this.dnsMode !== 'manual') {
      this.log(t('awsGuided.domain.auto', { host: this.host }));
      return;
    }
    const issued = (value: Record<string, unknown>) =>
      Object.values((value.certificates ?? {}) as Record<string, unknown>).every(
        (status) => status === 'ISSUED'
      );
    for (
      let attempt = 0;
      recordRows(described.records).length === 0 && !issued(described) && attempt < 12;
      attempt += 1
    ) {
      this.log(chalk.gray(t('awsGuided.domain.noRecordsYet')));
      await this.wait(5000);
      described = await this.call('domain', ['--name', this.name]);
    }
    const rows = recordRows(described.records);
    if (rows.length > 0)
      this.log(
        '',
        t('awsGuided.domain.manualIntro', { host: this.host }),
        ...recordsTable(rows),
        ''
      );
    if (issued(described)) return;
    const deadline = this.io.now() + WAIT_LIMIT_MS;
    await this.step(
      t('awsGuided.domain.waitCerts'),
      async (spinner) => {
        for (;;) {
          const status = await this.call('domain-status', ['--name', this.name], { spinner });
          if (issued(status)) return;
          if (this.io.now() > deadline)
            throw new GuidedStop('blocked', 'aws_setup_guided_run_timeout');
          await this.wait(this.deps.dnsPollMs ?? 15_000);
        }
      },
      t('awsGuided.domain.certsIssued')
    );
  }

  /** Manual mode, once the distribution exists: the record that makes the host reach it. */
  private showHostRecord(spinner: GuidedSpinner): Promise<void> {
    return (async () => {
      const described = await this.call('domain', ['--name', this.name]);
      const rows = recordRows(described.records).filter((row) => row.name === this.host);
      if (rows.length === 0) return;
      spinner.stop();
      this.log(
        '',
        t('awsGuided.domain.hostRecord', { host: this.host ?? '' }),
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
    const target = (config.target ?? {}) as Record<string, unknown>;
    const caPath = plain(answers.caBundlePath, '?');
    await this.confirmSummary({
      account: plain(target.accountId, '?'),
      region: plain(target.region ?? answers.region, '?'),
      host: plain(answers.consoleOrigin, '?').replace(/^https:\/\//u, ''),
      database: answers.database === 'aurora-postgresql' ? 'aurora-postgresql' : 'postgresql',
      layer: Number(answers.webAdapterLayerVersion) || 0,
      caPath,
      caDigest: (await digestCaFile(caPath)) ?? '?',
      email: this.email,
      dns:
        progress.domain === 'manual' || progress.domain === 'route53' ? progress.domain : 'unknown',
      stacks: Object.values((config.stacks ?? {}) as Record<string, { name?: unknown }>)
        .map((stack) => stack?.name)
        .filter((name): name is string => typeof name === 'string'),
    });
  }

  private async confirmSummary(facts: Facts) {
    this.log(
      ...box(t('awsGuided.summary.title'), [
        t('awsGuided.summary.account', { account: facts.account, region: facts.region }),
        ...(facts.principal
          ? [t('awsGuided.summary.principal', { principal: facts.principal })]
          : []),
        t('awsGuided.summary.name', { name: this.name }),
        facts.stacks.length > 0
          ? t('awsGuided.summary.stacks', { stacks: facts.stacks.join(', ') })
          : t('awsGuided.summary.stacksGeneric'),
        t('awsGuided.summary.database', {
          database: t(
            facts.database === 'aurora-postgresql'
              ? 'awsGuided.database.aurora'
              : 'awsGuided.database.rds'
          ),
        }),
        t('awsGuided.summary.console', { url: `https://${facts.host}` }),
        facts.dns === 'route53' && facts.zone
          ? t('awsGuided.summary.dnsAutomatic', { zone: facts.zone })
          : t(
              facts.dns === 'manual'
                ? 'awsGuided.summary.dnsManual'
                : facts.dns === 'route53'
                  ? 'awsGuided.summary.dnsAuto'
                  : 'awsGuided.summary.dnsUnknown'
            ),
        t('awsGuided.summary.layer', { layer: facts.layer }),
        t('awsGuided.summary.ca', { path: facts.caPath, digest: facts.caDigest }),
        ...(facts.email ? [t('awsGuided.summary.email', { email: facts.email })] : []),
        t('awsGuided.summary.identities'),
      ])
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
    const steps = [
      {
        text: t('awsGuided.build.runtime'),
        command: 'pnpm',
        args: ['-w', 'exec', 'turbo', 'run', 'build', '--filter=@authrim/ar-runtime-aws^...'],
      },
      {
        text: t('awsGuided.build.console'),
        command: 'pnpm',
        args: ['--filter', '@authrim/ar-admin-console', 'run', 'build:node'],
      },
    ];
    for (const item of steps) {
      const spinner = this.io.spinner(item.text);
      spinner.start();
      const result = await this.io.build(
        { command: item.command, args: item.args },
        this.root,
        this.signal
      );
      if (this.signal.aborted) {
        spinner.stop();
        throw new GuidedStop('cancelled');
      }
      if (!result.ok) {
        spinner.fail(item.text);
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
      if (event.stage === 'console-dns' && event.status === 'waiting' && this.dnsMode === 'manual')
        this.hostRecordTask ??= this.showHostRecord(spinner).catch(() => undefined);
    };
  }

  private async runStep() {
    await this.step(
      t('awsGuided.run.start'),
      async (spinner) => {
        await this.call('run', ['--name', this.name], {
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
      const status = await this.adminStatus();
      if (status.enrolled) return;
      if (status.pendingToken && typeof status.pendingExpiresAt === 'number') {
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
        expiresAt = status.pendingExpiresAt;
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
        validate: (value) =>
          /^[^\s@]+@[^\s@]+$/u.test(value.trim()) || t('awsGuided.invalid.email'),
      })
    ).trim();
    const issued = await this.step(t('awsGuided.admin.issuing'), (spinner) =>
      this.call('issue-admin', ['--name', this.name, '--email', this.email ?? ''], { spinner })
    );
    const expiresAt = Number(issued.expiresAt);
    if (typeof issued.setupUrl !== 'string' || !Number.isFinite(expiresAt))
      throw new GuidedStop('blocked', 'aws_setup_process_failed');
    const time = new Date(expiresAt).toLocaleString();
    // The only place the setup URL is written; nothing else keeps it.
    this.log(
      ...box(t('awsGuided.admin.boxTitle'), [
        t('awsGuided.admin.open'),
        '',
        `  ${chalk.cyan(issued.setupUrl)}`,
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
        const status = await this.adminStatus();
        if (status.enrolled === true) return true;
        if (status.pendingToken !== true) return false;
        this.log(t('awsGuided.admin.stillPending'));
        continue;
      }
      const spinner = this.io.spinner(t('awsGuided.admin.waiting', { time }));
      spinner.start();
      try {
        for (;;) {
          const status = await this.call('admin-status', ['--name', this.name], { spinner });
          if (status.enrolled === true) {
            spinner.stop();
            return true;
          }
          if (status.pendingToken !== true || this.io.now() > expiresAt) {
            spinner.stop();
            return false;
          }
          if (this.mfaSerial !== undefined) break;
          await this.wait(this.deps.enrolmentPollMs ?? 5000);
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

/**
 * The web wizard's AWS path: nine sections in the order of the Cloudflare path (prepare, start,
 * basic, domain, database, first administrator, review, build, complete) and the browser script
 * that drives /api/aws. Texts are i18n keys (`awsGuided.*` shared with `aws init`, `awsWeb.*` for
 * the web); the English text below is only the initial content before translations apply.
 *
 * No input on these pages takes a secret. The one-time setup URL is put into the DOM of step 9
 * only, never into script state or browser storage, and removed once the setup completes.
 */
import { awsGuidedEn } from '../i18n/locales/aws-guided.js';
import {
  AWS_GUIDED_DATABASE_CLASSES,
  DEFAULT_GUIDED_DATABASE_CLASS,
  GUIDED_CONSOLE_READY_STAGE,
  GUIDED_EMAIL,
  GUIDED_ENVIRONMENT_NAME,
  GUIDED_HOST,
  GUIDED_PROFILE,
  GUIDED_REGION,
  GUIDED_RUN_STAGES,
} from '../core/aws-guided-steps.js';
import { getStageListMarkup } from './stage-list-ui.js';

/** The section keys, in step order (the browser's `sections` map). */
export const AWS_GUIDED_SECTIONS = [
  ['awsPrereq', 'section-aws-prereq'],
  ['awsStart', 'section-aws-start'],
  ['awsBasic', 'section-aws-basic'],
  ['awsDomain', 'section-aws-domain'],
  ['awsDatabase', 'section-aws-database'],
  ['awsEmail', 'section-aws-email'],
  ['awsReview', 'section-aws-review'],
  ['awsRun', 'section-aws-run'],
  ['awsComplete', 'section-aws-complete'],
] as const;

type Key = keyof typeof awsGuidedEn;

function html(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/** An element's i18n attribute with its English initial text. */
const i18n = (key: Key) => `data-i18n="${key}">${html(awsGuidedEn[key])}`;

/** The live notice of a step (status text, errors) and the place for the terminal sign-in help. */
const notices = (prefix: string) =>
  `<div id="${prefix}-message" class="alert info hidden" role="status" aria-live="polite"></div>
      <div id="${prefix}-signin" class="hidden"></div>`;

const progress = (step: number) =>
  `<span class="progress"><span ${i18n('awsWeb.stepKicker')}</span> <b>0${step}</b> / 09</span>`;

/** One radio card per database class, with what it means for the operator. */
const databaseClassCards = () =>
  Object.entries(AWS_GUIDED_DATABASE_CLASSES)
    .map(([databaseClass, n]) => {
      const isDefault = databaseClass === DEFAULT_GUIDED_DATABASE_CLASS;
      const key: Key = isDefault
        ? 'awsGuided.databaseClass.default'
        : 'awsGuided.databaseClass.option';
      const text = awsGuidedEn[key]
        .replace('{{databaseClass}}', databaseClass)
        .replace('{{n}}', String(n));
      const params = html(JSON.stringify({ databaseClass, n }));
      return `<label class="radiocard">
              <input type="radio" name="aws-database-class" value="${databaseClass}"${isDefault ? ' checked' : ''}>
              <span class="dot" aria-hidden="true"></span>
              <span class="nm"><span data-i18n="${key}" data-i18n-params="${params}">${html(text)}</span></span>
              <span class="st"></span>
            </label>`;
    })
    .join('\n            ');

const field = (
  id: string,
  label: Key,
  options: { help?: Key; error?: Key; value?: string; placeholder?: string; type?: string } = {}
) => `<div class="fieldset">
            <label class="f-label" for="${id}" ${i18n(label)}</label>
            <input class="f-input" type="${options.type ?? 'text'}" id="${id}" autocomplete="off" autocapitalize="none" spellcheck="false"${options.value ? ` value="${html(options.value)}"` : ''}${options.placeholder ? ` placeholder="${html(options.placeholder)}"` : ''}${options.help ? ` aria-describedby="${id}-help"` : ''}>
            ${options.help ? `<small class="f-help" id="${id}-help" ${i18n(options.help)}</small>` : ''}
            ${options.error ? `<span id="${id}-error" class="field-error" ${i18n(options.error)}</span>` : ''}
          </div>`;

const section = (id: string, step: number, body: string, actions: string) => `
    <div id="${id}" class="setup-start-section aws-guided-section hidden">
      ${body}
      <div class="actions">
        ${progress(step)}
        <span class="spacer"></span>
        ${actions}
      </div>
    </div>`;

/** A back button (the wizard's own `web.*` texts, as the Cloudflare path uses them). */
const back = (id: string, toPlatform = false) =>
  toPlatform
    ? `<button type="button" class="btn btn-back" id="${id}" data-i18n="web.platform.back">Back to cloud selection</button>`
    : `<button type="button" class="btn btn-back" id="${id}" data-i18n="web.btn.back">Back</button>`;
const next = (id: string, key: Key = 'awsWeb.next', disabled = false) =>
  `<button type="button" class="btn btn-next" id="${id}"${disabled ? ' disabled' : ''}><span ${i18n(key)}</span> <span class="arr" aria-hidden="true">→</span></button>`;
const retryAndStop = (prefix: string) =>
  `<button type="button" class="btn btn-back hidden" id="btn-${prefix}-stop" ${i18n('awsWeb.stop')}</button>
        <button type="button" class="btn btn-next hidden" id="btn-${prefix}-retry" ${i18n('awsGuided.retry.again')}</button>`;

export function getAwsGuidedMarkup(): string {
  return [
    section(
      'section-aws-prereq',
      1,
      `<section class="row">
        <div class="rowlabel"><h2 ${i18n('awsWeb.prereq.profile')}</h2></div>
        <div class="rowbody">
          <div class="fieldset">
            <div id="aws-profile-select-field" class="hidden">
              <label class="f-label" for="aws-profile-select" ${i18n('awsWeb.prereq.profile')}</label>
              <select class="f-input" id="aws-profile-select" aria-describedby="aws-profile-help"></select>
            </div>
            <div id="aws-profile-custom-field">
              <label class="f-label" id="aws-profile-label" for="aws-profile" ${i18n('awsWeb.prereq.profile')}</label>
              <input class="f-input" type="text" id="aws-profile" autocomplete="off" autocapitalize="none" spellcheck="false" value="default" aria-describedby="aws-profile-help">
            </div>
            <small class="f-help" id="aws-profile-help" ${i18n('awsWeb.prereq.profileHelp')}</small>
          </div>
          <div id="aws-prereq-region-field" class="hidden">
            ${field('aws-prereq-region', 'awsGuided.q.region', { error: 'awsGuided.invalid.region', placeholder: 'ap-northeast-1' })}
          </div>
          <button type="button" class="btn btn-ghost sm" id="btn-aws-check-profile" ${i18n('awsWeb.prereq.check')}</button>
          ${notices('aws-prereq')}
        </div>
      </section>`,
      `${back('btn-aws-platform-back', true)}
        ${next('btn-aws-prereq-next', 'awsWeb.next', true)}`
    ),
    section(
      'section-aws-start',
      2,
      `<div class="platform-grid">
        <button type="button" class="platform-choice" id="btn-aws-new">
          <span class="platform-name" ${i18n('awsWeb.start.newTitle')}</span>
          <span class="platform-description" ${i18n('awsWeb.start.newDesc')}</span>
        </button>
        <button type="button" class="platform-choice" id="btn-aws-resume">
          <span class="platform-name" ${i18n('awsWeb.start.resumeTitle')}</span>
          <span class="platform-description" ${i18n('awsWeb.start.resumeDesc')}</span>
        </button>
      </div>
      <section id="aws-resume-form" class="row hidden">
        <div class="rowlabel"><h2 ${i18n('awsWeb.start.resumeTitle')}</h2></div>
        <div class="rowbody">
          ${field('aws-resume-name', 'awsGuided.q.name', { error: 'awsGuided.invalid.name' })}
          <button type="button" class="btn btn-ghost sm" id="btn-aws-read" ${i18n('awsWeb.start.read')}</button>
          <div class="checks hidden" id="aws-resume-progress"></div>
          ${notices('aws-start')}
        </div>
      </section>`,
      `${back('btn-aws-start-back')}
        <button type="button" class="btn btn-next hidden" id="btn-aws-resume-continue"><span ${i18n('awsGuided.existing.continue')}</span> <span class="arr" aria-hidden="true">→</span></button>`
    ),
    section(
      'section-aws-basic',
      3,
      `<section class="row">
        <div class="rowlabel"><h2 ${i18n('awsWeb.step.3.title')}</h2><span class="req" data-i18n="common.required">Required</span></div>
        <div class="rowbody">
          ${field('aws-name', 'awsGuided.q.name', { error: 'awsGuided.invalid.name', value: 'prod' })}
          ${field('aws-region', 'awsGuided.q.region', { error: 'awsGuided.invalid.region', placeholder: 'ap-northeast-1' })}
          ${notices('aws-basic')}
        </div>
      </section>`,
      `${back('btn-aws-basic-back')}
        ${next('btn-aws-basic-next')}`
    ),
    section(
      'section-aws-domain',
      4,
      `<section class="row">
        <div class="rowlabel"><h2 ${i18n('awsWeb.step.4.title')}</h2><span class="req" data-i18n="common.required">Required</span></div>
        <div class="rowbody">
          <p class="f-help" ${i18n('awsWeb.hosts.help')}</p>
          ${field('aws-host', 'awsGuided.q.host', { error: 'awsGuided.invalid.host', placeholder: 'console.example.com' })}
          ${field('aws-issuer-host', 'awsWeb.hosts.issuer', { help: 'awsWeb.hosts.sameAsConsole', error: 'awsGuided.invalid.host', placeholder: 'auth.example.com' })}
          ${field('aws-login-host', 'awsWeb.hosts.login', { help: 'awsWeb.hosts.sameAsIssuer', error: 'awsGuided.invalid.host', placeholder: 'login.example.com' })}
          <span id="aws-hosts-layout-error" class="field-error" role="alert" ${i18n('awsGuided.invalid.hostLayout')}</span>
          <div id="aws-hosts-warning" class="alert">
            <div class="a-head" ${i18n('awsWeb.hosts.title')}</div>
            <p ${i18n('awsGuided.hosts.permanent')}</p>
            <p ${i18n('awsGuided.hosts.drTwin')}</p>
          </div>
          <button type="button" class="btn btn-ghost sm" id="btn-aws-check-host" ${i18n('awsWeb.domain.check')}</button>
          ${notices('aws-domain')}
        </div>
      </section>`,
      `${back('btn-aws-domain-back')}
        ${next('btn-aws-domain-next')}`
    ),
    section(
      'section-aws-database',
      5,
      `<section class="row">
        <div class="rowlabel"><h2 id="aws-database-label" ${i18n('awsGuided.q.database')}</h2></div>
        <div class="rowbody">
          <div class="radiocards" id="aws-database-engine" role="radiogroup" aria-labelledby="aws-database-label">
            <label class="radiocard">
              <input type="radio" name="aws-database" value="postgresql" checked>
              <span class="dot" aria-hidden="true"></span>
              <span class="nm"><span ${i18n('awsGuided.database.rds')}</span></span>
              <span class="st"></span>
            </label>
            <label class="radiocard">
              <input type="radio" name="aws-database" value="aurora-postgresql">
              <span class="dot" aria-hidden="true"></span>
              <span class="nm"><span ${i18n('awsGuided.database.aurora')}</span></span>
              <span class="st"></span>
            </label>
          </div>
        </div>
      </section>
      <section class="row" id="aws-database-class">
        <div class="rowlabel"><h2 id="aws-database-class-label" ${i18n('awsGuided.q.databaseClass')}</h2></div>
        <div class="rowbody">
          <div class="radiocards" role="radiogroup" aria-labelledby="aws-database-class-label">
            ${databaseClassCards()}
          </div>
        </div>
      </section>`,
      `${back('btn-aws-database-back')}
        ${next('btn-aws-database-next')}`
    ),
    section(
      'section-aws-email',
      6,
      `<section class="row">
        <div class="rowlabel"><h2 ${i18n('awsWeb.step.6.title')}</h2><span class="req" data-i18n="common.required">Required</span></div>
        <div class="rowbody">
          ${field('aws-email', 'awsGuided.q.email', { type: 'email', help: 'awsWeb.email.help', error: 'awsGuided.invalid.email' })}
        </div>
      </section>`,
      `${back('btn-aws-email-back')}
        ${next('btn-aws-email-next')}`
    ),
    section(
      'section-aws-review',
      7,
      `<section class="row wide">
        <div class="rowlabel"><h2 ${i18n('awsGuided.summary.title')}</h2></div>
        <div class="rowbody">
          <div id="aws-review-summary" class="aws-guided-summary"></div>
          <div id="aws-review-status" role="status" aria-live="polite"></div>
          <div id="aws-review-records" class="topo hidden"></div>
          ${notices('aws-review')}
        </div>
      </section>`,
      `${back('btn-aws-review-back')}
        ${retryAndStop('aws-review')}
        ${next('btn-aws-confirm', 'awsWeb.review.confirm', true)}`
    ),
    section(
      'section-aws-run',
      8,
      `<section class="row wide">
        <div class="rowlabel"><h2 ${i18n('awsWeb.run.heading')}</h2></div>
        <div class="rowbody">
          <div id="aws-run-status" role="status" aria-live="polite"></div>
          ${getStageListMarkup('aws-run')}
          <div id="aws-run-records" class="topo hidden"></div>
          ${notices('aws-run')}
          <button type="button" class="log-toggle standalone" id="aws-run-log-toggle" aria-controls="aws-run-log">
            <span class="arrow" aria-hidden="true">▶</span>
            <span data-i18n="web.provision.showLog">Show detailed log</span>
          </button>
          <div class="logbox hidden" id="aws-run-log">
            <div class="cap">
              <span ${i18n('awsWeb.log.title')}</span>
              <button type="button" id="aws-run-log-copy-btn"><span data-copy-label data-i18n="web.envDetail.copyBtn">Copy</span></button>
            </div>
            <pre id="aws-run-log-output"></pre>
          </div>
        </div>
      </section>`,
      retryAndStop('aws-run')
    ),
    section(
      'section-aws-complete',
      9,
      `<section class="row wide">
        <div class="rowlabel"><h2 ${i18n('awsGuided.admin.boxTitle')}</h2></div>
        <div class="rowbody">
          <div id="aws-admin-status" role="status" aria-live="polite"></div>
          <div id="aws-admin-pending" class="alert info hidden">
            <p ${i18n('awsGuided.admin.existingPending')}</p>
            <button type="button" class="btn btn-ghost sm" id="btn-aws-wait-existing" ${i18n('awsGuided.admin.waitExisting')}</button>
          </div>
          <div id="aws-admin-form" class="hidden">
            ${field('aws-admin-email', 'awsGuided.admin.email', { type: 'email', error: 'awsGuided.invalid.email' })}
            <p id="aws-admin-email-fixed" class="f-help hidden" ${i18n('awsWeb.admin.emailFixed')}</p>
            <button type="button" class="btn btn-next" id="btn-aws-issue" ${i18n('awsWeb.admin.issue')}</button>
          </div>
          <div id="aws-admin-dns" class="alert info hidden" role="status" aria-live="polite">
            <p id="aws-admin-dns-text"></p>
            <button type="button" class="btn btn-ghost sm" id="btn-aws-issue-anyway" ${i18n('awsWeb.admin.issueAnyway')}</button>
          </div>
          <div id="aws-admin-finishing" class="alert info hidden" role="status" aria-live="polite">
            <div class="a-head-row">
              <span class="inline-action-spinner" aria-hidden="true"></span>
              <div class="a-head" ${i18n('awsWeb.admin.finishingTitle')}</div>
            </div>
            <p ${i18n('awsWeb.admin.finishing')}</p>
          </div>
          <div id="aws-admin-link" class="alert ok hidden">
            <div class="a-head" ${i18n('awsWeb.admin.linkLabel')}</div>
            <p ${i18n('awsGuided.admin.open')}</p>
            <p><code class="inline" id="aws-admin-link-url"></code></p>
            <p><a id="aws-admin-link-open" class="hidden" target="_blank" rel="noopener noreferrer" ${i18n('awsWeb.admin.linkLabel')}</a></p>
            <p id="aws-admin-link-expires"></p>
            <p ${i18n('awsGuided.admin.noteOnce')}</p>
            <p ${i18n('awsGuided.admin.noteUse')}</p>
          </div>
          <div id="aws-final" class="alert ok hidden">
            <div class="a-head" ${i18n('awsGuided.final.title')}</div>
            <ul id="aws-final-lines"></ul>
          </div>
          ${notices('aws-admin')}
        </div>
      </section>`,
      `<button type="button" class="btn btn-back hidden" id="btn-aws-new-link" ${i18n('awsGuided.admin.newLink')}</button>
        ${retryAndStop('aws-admin')}`
    ),
  ].join('\n');
}

const RULES = {
  name: GUIDED_ENVIRONMENT_NAME.source,
  region: GUIDED_REGION.source,
  host: GUIDED_HOST.source,
  email: GUIDED_EMAIL.source,
  profile: GUIDED_PROFILE.source,
};

export const AWS_GUIDED_SCRIPT = String.raw`
    const AWS_GUIDED_RULES = ${JSON.stringify(RULES)};
    const AWS_GUIDED_SECTIONS = ${JSON.stringify(AWS_GUIDED_SECTIONS.map(([key]) => key))};
    // The engine's run stages in order (core/aws-guided-steps.ts, checked against the engine).
    const AWS_RUN_STAGES = ${JSON.stringify(GUIDED_RUN_STAGES)};
    // The first stage of the sign-in side, run after the console and its administrator.
    const AWS_TENANT_FROM = AWS_RUN_STAGES.indexOf(${JSON.stringify(GUIDED_CONSOLE_READY_STAGE)}) + 1;
    const AWS_DATABASE_CLASSES = ${JSON.stringify(Object.keys(AWS_GUIDED_DATABASE_CLASSES))};
    const AWS_LOG_LINES = 2000;
    // Sentinel for the manual-entry option; ':' is outside GUIDED_PROFILE so it cannot collide.
    const AWS_CUSTOM_PROFILE = ':custom';
    const AWS_PHASE_TEXT = {
      status: 'awsGuided.status.checking', ca: 'awsWeb.phase.ca',
      'build-runtime': 'awsGuided.build.runtime', 'build-console': 'awsGuided.build.console',
      configure: 'awsGuided.configure.running', domain: 'awsGuided.phase.domain',
      'domain-records': 'awsGuided.domain.noRecordsYet', certificates: 'awsGuided.domain.waitCerts',
      run: 'awsGuided.run.start', 'signing-keys': 'awsGuided.signing.running',
      'awaiting-admin': 'awsWeb.phase.awaitingAdmin', 'link-ended': 'awsGuided.admin.expired',
      'close-admin': 'awsGuided.close.running', finalize: 'awsGuided.finalize.running',
      tenant: 'awsWeb.phase.tenant', complete: 'awsGuided.finalize.done',
    };
    const awsGuided = {
      initialized: false, profile: '', region: '', name: '', host: '', checkedHost: '',
      profiles: [], profileTouched: false, customMode: false, customProfile: '',
      profileCheckEpoch: 0, profileChecksInFlight: 0, profileLoadEpoch: 0,
      // The issuer and login screen hosts ('' : the default, the same as the host above them).
      issuerHost: '', loginHost: '', writes: 'tenants',
      inputs: null, confirmed: false, resume: null, summary: null, snapshot: null,
      timer: null, epoch: 0, linkShown: false, reissuing: false, notices: new Map(),
      // The profile a saved environment runs with (from status / the snapshot), when resuming.
      savedProfile: '',
      // The build's log shown.
      logJob: null, logSeen: 0, logLines: [],
      // A setup link waits for the console host to resolve on this computer.
      dnsTimer: null, dnsPending: false, dnsHost: '',
    };
    function awsEl(id) { return document.getElementById(id); }
    function awsShow(id, visible) { awsEl(id)?.classList.toggle('hidden', !visible); }
    function awsRule(key, value) { return new RegExp(AWS_GUIDED_RULES[key], 'u').test(value); }
    function awsSafeCode(code) { return typeof code === 'string' && /^[a-z0-9_]{1,100}$/.test(code) ? code : ''; }
    function awsFieldError(id, visible) {
      const error = awsEl(id + '-error');
      if (error) error.style.display = visible ? 'block' : 'none';
      awsEl(id)?.setAttribute('aria-invalid', visible ? 'true' : 'false');
      return !visible;
    }
    function awsGuidedStepCopy(step) {
      const n = Math.max(1, Math.min(9, step));
      return {
        label: t('awsWeb.step.' + n + '.label'),
        title: escapeHtml(t('awsWeb.step.' + n + '.title')),
        aside: t('awsWeb.step.' + n + '.aside'),
        kicker: t('awsWeb.stepKicker') + ' ' + String(n).padStart(2, '0') + ' / 09',
      };
    }
    function awsGoTo(step) {
      currentStep = step;
      showSection(AWS_GUIDED_SECTIONS[step - 1]);
      awsEl('setup-hero-title')?.focus();
    }
    /** A notice re-rendered on a language change: producer returns the text (or '' to hide). */
    function awsNotice(prefix, kind, producer) {
      if (producer) awsGuided.notices.set(prefix, { kind, producer });
      else awsGuided.notices.delete(prefix);
      const element = awsEl(prefix + '-message');
      if (!element) return;
      const text = producer ? producer() : '';
      element.textContent = text;
      element.className = 'alert ' + (kind || 'info') + (text ? '' : ' hidden');
    }
    function awsReasonText(reason) {
      const code = awsSafeCode(reason?.code);
      let text;
      if (typeof reason?.messageKey === 'string' && /^awsWeb\.ca\.failed\.[a-z]+$/.test(reason.messageKey)) text = t(reason.messageKey, reason.params || {});
      else if (code === 'aws_web_build_failed_runtime') text = t('awsWeb.failed.buildRuntime');
      else if (code === 'aws_web_build_failed_console') text = t('awsWeb.failed.buildConsole');
      else if (code === 'aws_web_environment_exists') text = t('awsWeb.basic.exists', { name: awsGuided.name });
      else if (code === 'aws_web_environment_differs') text = t('awsWeb.start.differs', { name: awsGuided.name });
      else if (code === 'aws_web_confirmation_required') text = t('awsWeb.review.confirmRequired');
      else if (code === 'aws_web_operation_running') text = t('awsWeb.error.running');
      else if (code === 'aws_web_review_required') text = t('awsWeb.review.required');
      else if (code === 'aws_web_shutting_down') text = t('awsWeb.error.shuttingDown');
      else if (code === 'aws_web_input_invalid') text = t('awsWeb.error.input');
      else if (code === 'aws_web_operation_failed') text = t('awsWeb.failed.generic');
      else if (typeof reason?.group === 'string' && /^[a-zA-Z]+$/.test(reason.group)) {
        const webKey = 'awsWeb.blocked.' + reason.group;
        text = _translations[webKey] ? t(webKey) : t('awsGuided.blocked.' + reason.group);
      } else text = t('awsWeb.blocked.generic');
      return code ? text + '\n' + t('awsWeb.code', { code }) : text;
    }
    /** The profile to sign in with: a saved environment's own one, else the one typed in step 1. */
    function awsSignInProfile(typed, saved) {
      return typeof saved === 'string' && saved && awsRule('profile', saved) ? saved : typed;
    }
    function awsRememberSavedProfile(value) {
      if (typeof value === 'string' && awsRule('profile', value)) awsGuided.savedProfile = value;
    }
    function awsRenderSignIn(prefix, visible) {
      const container = awsEl(prefix + '-signin');
      if (!container) return;
      container.replaceChildren();
      container.classList.toggle('hidden', !visible);
      if (!visible) return;
      const box = document.createElement('div');
      box.className = 'alert info';
      const head = document.createElement('div');
      head.className = 'a-head';
      head.setAttribute('data-i18n', 'awsWeb.signIn.title');
      head.textContent = t('awsWeb.signIn.title');
      const body = document.createElement('p');
      body.setAttribute('data-i18n', 'awsWeb.signIn.body');
      body.textContent = t('awsWeb.signIn.body');
      const command = document.createElement('code');
      command.className = 'inline';
      command.id = prefix + '-signin-command';
      command.textContent = 'aws login --profile ' + (awsSignInProfile(awsGuided.profile, awsGuided.savedProfile) || '<profile>');
      const line = document.createElement('p');
      line.appendChild(command);
      box.append(head, body, line);
      container.appendChild(box);
    }
    function awsShowReason(prefix, reason) {
      awsNotice(prefix, 'error', () => awsReasonText(reason));
      awsRenderSignIn(prefix, reason?.signInRequired === true);
    }
    function awsShowError(prefix, error) {
      awsRenderSignIn(prefix, false);
      if (error?.awsReason) awsShowReason(prefix, error.awsReason);
      else awsNotice(prefix, 'error', () => t('awsWeb.error.request'));
    }
    async function awsCall(path, body) {
      const result = await api('/aws/' + path, { method: 'POST', body: body || {} });
      if (!result || result.success === false) {
        const error = new Error(awsSafeCode(result?.code) || 'request_failed');
        error.awsReason = result || null;
        throw error;
      }
      return result;
    }
    function awsBusy(ids, busy) { ids.forEach((id) => { const element = awsEl(id); if (element) element.disabled = busy; }); }

    // ---- step 1: the AWS CLI profile ------------------------------------------------------------
    function awsSyncProfileLabel(hasSelect) {
      const label = awsEl('aws-profile-label');
      if (!label) return;
      const key = hasSelect ? 'awsWeb.prereq.customProfileLabel' : 'awsWeb.prereq.profile';
      label.setAttribute('data-i18n', key);
      label.textContent = t(key);
    }
    function awsRenderProfileSelect(selectedValue) {
      const select = awsEl('aws-profile-select');
      const input = awsEl('aws-profile');
      if (!select || !input) return;
      const profiles = awsGuided.profiles;
      select.replaceChildren();
      if (!profiles.length) {
        awsShow('aws-profile-select-field', false);
        awsShow('aws-profile-custom-field', true);
        awsSyncProfileLabel(false);
        return;
      }
      profiles.forEach((name) => {
        const option = document.createElement('option');
        option.value = name;
        option.textContent = name;
        select.appendChild(option);
      });
      const customOption = document.createElement('option');
      customOption.value = AWS_CUSTOM_PROFILE;
      customOption.setAttribute('data-i18n', 'awsWeb.prereq.customProfile');
      customOption.textContent = t('awsWeb.prereq.customProfile');
      select.appendChild(customOption);
      awsShow('aws-profile-select-field', true);
      awsSyncProfileLabel(true);
      if (!awsGuided.customMode && profiles.includes(selectedValue)) {
        select.value = selectedValue;
        input.value = selectedValue;
        awsShow('aws-profile-custom-field', false);
      } else {
        awsGuided.customMode = true;
        select.value = AWS_CUSTOM_PROFILE;
        input.value = selectedValue;
        awsShow('aws-profile-custom-field', true);
      }
    }
    function awsSetProfileValue(value) {
      const input = awsEl('aws-profile');
      if (!input) return;
      awsGuided.profileTouched = true;
      awsGuided.profileCheckEpoch += 1;
      if (awsGuided.profiles.length) {
        awsGuided.customMode = !awsGuided.profiles.includes(value);
        if (awsGuided.customMode) awsGuided.customProfile = value;
        awsRenderProfileSelect(value);
      } else {
        awsGuided.customMode = false;
        input.value = value;
      }
    }
    function awsResetPrereqStatus() {
      awsNotice('aws-prereq', '', null);
      awsRenderSignIn('aws-prereq', false);
    }
    function awsOnProfileSelectChange() {
      const select = awsEl('aws-profile-select');
      const input = awsEl('aws-profile');
      if (!select || !input) return;
      awsGuided.profileTouched = true;
      awsGuided.profileCheckEpoch += 1;
      awsGuided.profile = '';
      awsResetPrereqStatus();
      input.setAttribute('aria-invalid', 'false');
      if (awsEl('btn-aws-prereq-next')) awsEl('btn-aws-prereq-next').disabled = true;
      if (select.value === AWS_CUSTOM_PROFILE) {
        awsGuided.customMode = true;
        input.value = awsGuided.customProfile;
        awsShow('aws-profile-custom-field', true);
        input.focus();
      } else if (awsGuided.profiles.includes(select.value)) {
        awsGuided.customMode = false;
        input.value = select.value;
        awsShow('aws-profile-custom-field', false);
      }
    }
    async function awsLoadProfiles() {
      const loadEpoch = ++awsGuided.profileLoadEpoch;
      try {
        const result = await awsCall('profiles', {});
        if (loadEpoch !== awsGuided.profileLoadEpoch) return;
        const seen = new Set();
        const profiles = (Array.isArray(result?.profiles) ? result.profiles : []).filter((name) => {
          if (typeof name !== 'string' || !awsRule('profile', name) || seen.has(name)) return false;
          seen.add(name);
          return true;
        });
        awsGuided.profiles = profiles;
        const input = awsEl('aws-profile');
        const raw = input ? input.value : '';
        const current = raw.trim();
        let selected = raw;
        if (!awsGuided.customMode && profiles.includes(current)) {
          selected = current;
        } else if (!awsGuided.customMode && !awsGuided.profileTouched && !awsGuided.profile && profiles.length) {
          selected = profiles[0];
        } else if (profiles.length) {
          awsGuided.customProfile = raw;
        }
        awsRenderProfileSelect(selected);
      } catch {
        // Keep the plain text input when profile discovery is unavailable.
      }
    }
    async function awsCheckProfile() {
      const profile = awsEl('aws-profile').value.trim();
      const regionField = !awsEl('aws-prereq-region-field').classList.contains('hidden');
      const region = regionField ? awsEl('aws-prereq-region').value.trim() : '';
      awsEl('btn-aws-prereq-next').disabled = true;
      awsRenderSignIn('aws-prereq', false);
      if (!awsRule('profile', profile)) {
        awsEl('aws-profile')?.setAttribute('aria-invalid', 'true');
        awsNotice('aws-prereq', 'error', () => t('awsWeb.error.input'));
        return;
      }
      awsEl('aws-profile')?.setAttribute('aria-invalid', 'false');
      if (regionField && !awsFieldError('aws-prereq-region', !awsRule('region', region))) return;
      awsGuided.profileTouched = true;
      const checkEpoch = ++awsGuided.profileCheckEpoch;
      awsGuided.profile = profile;
      awsGuided.savedProfile = '';
      awsNotice('aws-prereq', 'info', () => t('awsGuided.derive.checking'));
      awsGuided.profileChecksInFlight += 1;
      awsBusy(['btn-aws-check-profile'], true);
      try {
        const result = await awsCall('derive', region ? { profile, region } : { profile });
        if (checkEpoch !== awsGuided.profileCheckEpoch) return;
        awsGuided.profile = profile;
        if (result.status === 'blocked') {
          if (result.code === 'aws_setup_guided_region_required') {
            awsShow('aws-prereq-region-field', true);
            awsNotice('aws-prereq', 'info', () => t('awsGuided.derive.regionNeeded'));
          } else awsShowReason('aws-prereq', result);
          return;
        }
        awsGuided.region = result.region;
        awsEl('aws-region').value = result.region;
        awsNotice('aws-prereq', 'ok', () => t('awsGuided.derive.account', { account: result.accountId, region: result.region }) + '\n' + t('awsGuided.derive.principal', { principal: result.principal }));
        awsEl('btn-aws-prereq-next').disabled = false;
      } catch (error) {
        if (checkEpoch === awsGuided.profileCheckEpoch) {
          awsGuided.profile = profile;
          awsShowError('aws-prereq', error);
        }
      } finally {
        awsGuided.profileChecksInFlight = Math.max(0, awsGuided.profileChecksInFlight - 1);
        awsBusy(['btn-aws-check-profile'], awsGuided.profileChecksInFlight > 0);
      }
    }

    // ---- step 2: new or saved environment ---------------------------------------------------------
    function awsProgressRows(progress) {
      const container = awsEl('aws-resume-progress');
      container.replaceChildren();
      const mark = (done, running) => t(done ? 'awsGuided.state.done' : running ? 'awsGuided.state.running' : 'awsGuided.state.todo');
      const rows = [
        ['awsGuided.step.configure', mark(true)],
        ['awsGuided.step.infrastructure', progress.run === 'blocked' ? t('awsGuided.state.blocked') : mark(progress.run === 'complete', progress.run === 'inProgress')],
        ...(progress.console === undefined ? [] : [['awsGuided.step.console', mark(progress.console === 'complete', progress.console === 'inProgress')]]),
        ['awsGuided.step.signingKeys', mark(progress.signingKeys)],
        ['awsGuided.step.adminLink', mark(progress.issueAdmin)],
        ['awsGuided.step.enrolled', mark(progress.enrolled)],
        ['awsGuided.step.closed', mark(progress.closed)],
        ['awsGuided.step.finalized', mark(progress.finalized === 'complete')],
        ...(progress.tenant === undefined ? [] : [['awsGuided.step.tenant', progress.tenant === 'blocked' ? t('awsGuided.state.blocked') : mark(progress.tenant === 'complete', progress.tenant === 'inProgress')]]),
      ];
      rows.forEach(([key, state], index) => {
        const line = document.createElement('div');
        line.className = 'checkline';
        const ix = document.createElement('span'); ix.className = 'ix'; ix.textContent = String(index + 1).padStart(2, '0');
        const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = t(key);
        const st = document.createElement('span'); st.className = 'st'; st.textContent = state;
        line.append(ix, nm, st);
        container.appendChild(line);
      });
      container.classList.remove('hidden');
    }
    async function awsReadSaved() {
      const name = awsEl('aws-resume-name').value.trim();
      awsShow('btn-aws-resume-continue', false);
      awsShow('aws-resume-progress', false);
      if (!awsFieldError('aws-resume-name', !awsRule('name', name))) return;
      awsNotice('aws-start', 'info', () => t('awsGuided.status.checking'));
      awsBusy(['btn-aws-read'], true);
      try {
        const result = await awsCall('status', { name });
        if (result.status === 'blocked') { awsShowReason('aws-start', result); return; }
        if (!result.configured) { awsNotice('aws-start', 'error', () => t('awsWeb.start.notFound', { name })); return; }
        awsGuided.name = name;
        awsGuided.resume = result;
        awsRememberSavedProfile(result.profile);
        awsNotice('aws-start', 'info', () => t('awsGuided.existing.found', { name }));
        awsProgressRows(result.progress);
        awsShow('btn-aws-resume-continue', true);
      } catch (error) { awsShowError('aws-start', error); }
      finally { awsBusy(['btn-aws-read'], false); }
    }
    async function awsContinueSaved() {
      const saved = awsGuided.resume;
      if (!saved) return;
      awsGuided.inputs = null;
      if (saved.progress.run === 'absent' && awsSummaryIsTable(saved.summary)) {
        awsGuided.confirmed = false;
        awsGoTo(7);
        awsRenderSummary(saved.summary);
        awsEl('btn-aws-confirm').disabled = false;
        return;
      }
      await awsLaunch('continue', { name: awsGuided.name, confirmed: false }, 'aws-start');
    }

    // ---- steps 3 to 6: the answers ----------------------------------------------------------------
    async function awsBasicNext() {
      const name = awsEl('aws-name').value.trim();
      const region = awsEl('aws-region').value.trim();
      const valid = [awsFieldError('aws-name', !awsRule('name', name)), awsFieldError('aws-region', !awsRule('region', region))];
      if (valid.includes(false)) return;
      awsRenderSignIn('aws-basic', false);
      awsNotice('aws-basic', 'info', () => t('awsGuided.status.checking'));
      awsBusy(['btn-aws-basic-next'], true);
      try {
        if (awsGuided.name !== name) awsGuided.writes = 'tenants';
        awsGuided.name = name;
        const status = await awsCall('status', { name });
        if (status.status === 'blocked') { awsShowReason('aws-basic', status); return; }
        if (status.configured) { awsNotice('aws-basic', 'error', () => t('awsWeb.basic.exists', { name })); return; }
        const derived = await awsCall('derive', { profile: awsGuided.profile, region });
        if (derived.status === 'blocked') { awsShowReason('aws-basic', derived); return; }
        awsGuided.region = derived.region;
        awsNotice('aws-basic', '', null);
        awsGoTo(4);
      } catch (error) { awsShowError('aws-basic', error); }
      finally { awsBusy(['btn-aws-basic-next'], false); }
    }
    /**
     * The three hosts of the host page, each checked: an empty issuer host is the console host, an empty
     * login screen host the issuer host. Null when one is malformed or the engine would refuse the
     * layout (the login screen on the console host without the issuer).
     */
    function awsReadHosts() {
      const read = (id) => awsEl(id).value.trim().toLowerCase();
      const host = read('aws-host');
      const issuerHost = read('aws-issuer-host');
      const loginHost = read('aws-login-host');
      const valid = [
        awsFieldError('aws-host', !awsRule('host', host)),
        awsFieldError('aws-issuer-host', issuerHost !== '' && !awsRule('host', issuerHost)),
        awsFieldError('aws-login-host', loginHost !== '' && !awsRule('host', loginHost)),
      ];
      if (valid.includes(false)) { awsShow('aws-hosts-layout-error', false); return null; }
      const issuer = issuerHost || host;
      const login = loginHost || issuer;
      const layoutRefused = login === host && login !== issuer;
      awsEl('aws-hosts-layout-error').style.display = layoutRefused ? 'block' : 'none';
      awsEl('aws-login-host').setAttribute('aria-invalid', layoutRefused ? 'true' : 'false');
      if (layoutRefused) return null;
      return { host, issuerHost: issuer === host ? '' : issuer, loginHost: login === issuer ? '' : login };
    }
    /** The hosts as one value: a change to any of them needs a new check. */
    function awsHostsKey(hosts) { return [hosts.host, hosts.issuerHost, hosts.loginHost].join(' '); }
    /** The hosts for a request: the issuer and login screen hosts only when they are not the defaults. */
    function awsHostFields(hosts) {
      return {
        host: hosts.host,
        ...(hosts.issuerHost ? { issuerHost: hosts.issuerHost } : {}),
        ...(hosts.loginHost ? { loginHost: hosts.loginHost } : {}),
      };
    }
    async function awsCheckHost() {
      awsGuided.checkedHost = '';
      const hosts = awsReadHosts();
      if (!hosts) return;
      awsRenderSignIn('aws-domain', false);
      awsNotice('aws-domain', 'info', () => t('awsGuided.derive.checking'));
      awsBusy(['btn-aws-check-host', 'btn-aws-domain-next'], true);
      try {
        const result = await awsCall('derive', { profile: awsGuided.profile, region: awsGuided.region, ...awsHostFields(hosts) });
        if (result.status === 'blocked') { awsShowReason('aws-domain', result); return; }
        Object.assign(awsGuided, { host: hosts.host, issuerHost: hosts.issuerHost, loginHost: hosts.loginHost });
        awsGuided.checkedHost = awsHostsKey(hosts);
        awsNotice('aws-domain', result.dns === 'manual' ? 'info' : 'ok', () =>
          result.dns === 'route53' && result.zone ? t('awsGuided.summary.dnsAutomatic', { zone: result.zone })
            : t(result.dns === 'manual' ? 'awsGuided.summary.dnsManual' : result.dns === 'route53' ? 'awsGuided.summary.dnsAuto' : 'awsGuided.summary.dnsUnknown'));
      } catch (error) { awsShowError('aws-domain', error); }
      finally { awsBusy(['btn-aws-check-host', 'btn-aws-domain-next'], false); }
    }
    function awsDomainNext() {
      const hosts = awsReadHosts();
      if (!hosts) return;
      if (awsHostsKey(hosts) !== awsGuided.checkedHost) { awsNotice('aws-domain', 'error', () => t('awsWeb.domain.checkFirst')); return; }
      awsGoTo(5);
    }
    /** Only RDS PostgreSQL is sized by a class. */
    function awsShowDatabaseClass() {
      awsShow('aws-database-class', document.querySelector('input[name="aws-database"]:checked')?.value !== 'aurora-postgresql');
    }
    function awsReadDatabase() {
      if (document.querySelector('input[name="aws-database"]:checked')?.value === 'aurora-postgresql') return { database: 'aurora-postgresql' };
      const databaseClass = document.querySelector('input[name="aws-database-class"]:checked')?.value;
      return { database: 'postgresql', ...(AWS_DATABASE_CLASSES.includes(databaseClass) ? { databaseClass } : {}) };
    }
    function awsEmailNext() {
      const email = awsEl('aws-email').value.trim();
      if (!awsFieldError('aws-email', !(awsRule('email', email) && email.length <= 254))) return;
      awsEl('aws-admin-email').value = email;
      awsGuided.inputs = {
        name: awsGuided.name, profile: awsGuided.profile, region: awsGuided.region,
        ...awsHostFields(awsGuided),
        ...awsReadDatabase(),
        email,
        writes: awsGuided.writes === 'clients' ? 'clients' : awsGuided.writes === 'users' ? 'users' : 'tenants',
      };
      awsGuided.confirmed = false;
      awsGoTo(7);
      void awsReview();
    }

    // ---- step 7: review, then the build until the console host is ready ---------------------------
    /** A summary as the server sends it: { rows: [{ label, value | valueKey, code }], note }. */
    function awsSummaryIsTable(summary) {
      return Boolean(summary) && typeof summary === 'object' && Array.isArray(summary.rows);
    }
    function awsSummaryValue(row) {
      if (typeof row.valueKey === 'string' && /^(awsWeb\.summary\.|awsGuided\.database\.|awsGuided\.final\.writes\.)[A-Za-z0-9.]+$/.test(row.valueKey))
        return t(row.valueKey, row.valueParams || {});
      return typeof row.value === 'string' || typeof row.value === 'number' ? String(row.value) : '';
    }
    function awsRenderSummary(summary) {
      awsGuided.summary = awsSummaryIsTable(summary) ? summary : null;
      const container = awsEl('aws-review-summary');
      container.replaceChildren();
      if (!awsGuided.summary) return;
      const table = document.createElement('table');
      const body = document.createElement('tbody');
      summary.rows.forEach((row) => {
        if (typeof row?.label !== 'string' || !/^awsWeb\.summary\.[A-Za-z0-9.]+$/.test(row.label)) return;
        const line = document.createElement('tr');
        const head = document.createElement('th');
        head.setAttribute('scope', 'row');
        head.textContent = t(row.label);
        const cell = document.createElement('td');
        const value = awsSummaryValue(row);
        if (row.code === true) {
          const code = document.createElement('code');
          code.className = 'inline';
          code.textContent = value;
          cell.appendChild(code);
        } else cell.textContent = value;
        line.append(head, cell);
        body.appendChild(line);
      });
      table.appendChild(body);
      container.appendChild(table);
      if (summary.note === 'awsGuided.summary.identities') {
        const note = document.createElement('p');
        note.className = 'aws-guided-summary-note';
        note.textContent = t(summary.note);
        container.appendChild(note);
      }
    }
    async function awsReview() {
      awsEl('btn-aws-confirm').disabled = true;
      awsRenderSummary(null);
      awsRenderSignIn('aws-review', false);
      awsNotice('aws-review', 'info', () => t('awsWeb.review.loading'));
      try {
        const result = await awsCall('review', awsGuided.inputs);
        if (result.status === 'blocked') { awsShowReason('aws-review', result); return; }
        awsNotice('aws-review', '', null);
        awsRenderSummary(result.summary);
        awsEl('btn-aws-confirm').disabled = false;
      } catch (error) { awsShowError('aws-review', error); }
    }
    async function awsConfirm() {
      awsEl('btn-aws-confirm').disabled = true;
      awsGuided.confirmed = true;
      if (awsGuided.inputs) await awsLaunch('start', awsGuided.inputs, 'aws-review');
      else await awsLaunch('continue', { name: awsGuided.name, confirmed: true }, 'aws-review');
    }
    async function awsLaunch(path, body, prefix) {
      awsRenderSignIn(prefix, false);
      try {
        const snapshot = await awsCall(path, body);
        awsRender(snapshot);
        awsStartPolling();
      } catch (error) {
        // The server builds only what it last reviewed: show the summary again for a new confirmation.
        if (path === 'start' && error?.awsReason?.code === 'aws_web_review_required' && awsGuided.inputs) {
          awsGoTo(7);
          await awsReview();
          awsNotice('aws-review', 'info', () => t('awsWeb.review.required'));
          return;
        }
        awsShowError(prefix, error);
        await awsAfterFailedLaunch(prefix);
      }
    }
    /**
     * A launch whose answer did not arrive (or was refused): the server may still have started the
     * job. Re-attach to a job that runs; otherwise let the operator try again.
     */
    async function awsAfterFailedLaunch(prefix) {
      let snapshot = null;
      try { snapshot = await awsCall('snapshot', {}); } catch { /* Offer the retry below. */ }
      if (snapshot) awsGuided.snapshot = snapshot;
      const decision = awsLaunchRecovery(snapshot);
      if (decision === 'attach') {
        awsRender(snapshot);
        awsStartPolling();
        return;
      }
      if (prefix === 'aws-review') awsEl('btn-aws-confirm').disabled = false;
      else awsShow('btn-' + prefix + '-retry', true);
    }
    /** After a failed launch: 'attach' to a job of this server that runs, else 'retry'. */
    function awsLaunchRecovery(snapshot) {
      return snapshot && (snapshot.state === 'running' || snapshot.state === 'stopping') ? 'attach' : 'retry';
    }

    // ---- the job's progress (polled every second) ----------------------------------------------------
    function awsStepForSnapshot(snapshot) {
      if (snapshot.job === 'admin') return 9;
      if (snapshot.phase === 'status') return Math.max(7, currentStep || 7);
      if (['run', 'signing-keys'].includes(snapshot.phase)) return 8;
      if (['awaiting-admin', 'enrolment', 'link-ended', 'close-admin', 'finalize', 'tenant', 'complete'].includes(snapshot.phase)) return 9;
      return 7;
    }
    function awsPhaseName(stage) {
      const key = 'awsGuided.phase.' + stage;
      return _translations[key] ? t(key) : stage;
    }
    /** The hosts whose DNS records the user creates (manual mode), from the snapshot. */
    function awsManualHosts(snapshot) {
      const hosts = Array.isArray(snapshot?.manualHosts) ? snapshot.manualHosts.filter((host) => typeof host === 'string' && awsRule('host', host)) : [];
      return hosts.length ? hosts : snapshot?.host ? [snapshot.host] : [];
    }
    /** The records to create, under an intro; notes (such as a login host that comes later) below. */
    function awsRecordsTable(id, introKey, rows, notes = []) {
      const container = awsEl(id);
      container.replaceChildren();
      container.classList.toggle('hidden', !rows.length);
      if (!rows.length) return;
      const intro = document.createElement('p');
      intro.textContent = t(introKey, { host: awsManualHosts(awsGuided.snapshot).join(', ') });
      const table = document.createElement('table');
      const head = table.createTHead().insertRow();
      ['awsGuided.domain.colName', 'awsGuided.domain.colType', 'awsGuided.domain.colValue'].forEach((key) => {
        const cell = document.createElement('th'); cell.scope = 'col'; cell.textContent = t(key); head.appendChild(cell);
      });
      const body = table.createTBody();
      rows.forEach((row) => {
        const line = body.insertRow();
        [row.name, row.type, row.value].forEach((value) => { line.insertCell().textContent = String(value); });
      });
      container.append(intro, table);
      notes.forEach((text) => { const note = document.createElement('p'); note.className = 'f-help'; note.textContent = text; container.appendChild(note); });
    }
    function awsStatusText(snapshot) {
      if (snapshot.state === 'stopping') return t('awsWeb.stopping');
      if (snapshot.state === 'cancelled') return t('awsWeb.stopped');
      if (snapshot.phase === 'enrolment' && snapshot.linkExpiresAt) return t('awsGuided.admin.waiting', { time: new Date(snapshot.linkExpiresAt).toLocaleString() });
      if ((snapshot.phase === 'run' || snapshot.phase === 'tenant') && snapshot.stages.length) {
        const last = snapshot.stages[snapshot.stages.length - 1];
        const phase = awsPhaseName(last.stage);
        return last.status === 'waiting' ? t('awsGuided.run.waiting', { phase }) : phase + '...';
      }
      if (snapshot.phase === 'domain' && snapshot.dnsMode && snapshot.dnsMode !== 'manual' && snapshot.host) return t('awsGuided.domain.auto', { host: snapshot.host });
      return AWS_PHASE_TEXT[snapshot.phase] ? t(AWS_PHASE_TEXT[snapshot.phase]) : '';
    }
    /**
     * The state of every run stage for a snapshot: todo, running, waiting, done, failed or stopped.
     * The engine runs the stages in order, so every stage before the latest one is done, also the
     * ones a resumed run skipped (runStart: where the saved run stood).
     */
    function awsStageStates(snapshot) {
      if (!snapshot) return AWS_RUN_STAGES.map(() => 'done');
      const after = ['signing-keys', 'awaiting-admin', 'enrolment', 'link-ended', 'close-admin', 'finalize', 'complete'];
      // The sign-in stages run last, after the administrator: until then only the console's are done.
      const inTenant = snapshot.phase === 'tenant';
      if (!inTenant && (snapshot.job === 'admin' || after.includes(snapshot.phase))) {
        const signIn = snapshot.phase === 'complete' || snapshot.tenant === 'complete';
        return AWS_RUN_STAGES.map((stage, index) => index < AWS_TENANT_FROM || signIn ? 'done' : 'todo');
      }
      const events = (Array.isArray(snapshot.stages) ? snapshot.stages : []).filter((item) => AWS_RUN_STAGES.includes(item?.stage));
      const last = events[events.length - 1];
      let current = last ? AWS_RUN_STAGES.indexOf(last.stage) : -1;
      current = Math.max(current, AWS_RUN_STAGES.indexOf(snapshot.runStart), inTenant ? AWS_TENANT_FROM : -1);
      const inRun = snapshot.phase === 'run' || inTenant;
      const ended = ['blocked', 'failed', 'cancelled'].includes(snapshot.state);
      if (current < 0 && inRun && !ended) current = 0;
      return AWS_RUN_STAGES.map((stage, index) => {
        if (index < current) return 'done';
        if (index > current) return 'todo';
        const latest = last && last.stage === stage ? last.status : '';
        if (latest === 'complete') return 'done';
        if (ended) return inRun || latest ? (snapshot.state === 'cancelled' ? 'stopped' : 'failed') : 'todo';
        if (!inRun) return 'todo';
        return latest === 'waiting' ? 'waiting' : 'running';
      });
    }
    function awsStageName(stage) {
      const key = 'awsWeb.stage.' + stage;
      return _translations[key] ? t(key) : stage;
    }
    /** The stage list (the shared renderStageList): built once, then only the states change. */
    function awsRenderStages(snapshot, rebuild) {
      const states = awsStageStates(snapshot);
      renderStageList(
        awsEl('aws-run-stages'),
        awsEl('aws-run-stage-live'),
        AWS_RUN_STAGES.map((stage, index) => ({ id: stage, name: awsStageName(stage), state: states[index] })),
        (state) => t('awsWeb.stageState.' + state),
        rebuild
      );
    }
    /** The detailed log: the new lines of this job appended, the latest AWS_LOG_LINES kept. */
    function awsRenderLog(snapshot) {
      const output = awsEl('aws-run-log-output');
      if (!output || !snapshot) return;
      const lines = Array.isArray(snapshot.log) ? snapshot.log.filter((line) => typeof line === 'string') : [];
      const total = Number.isSafeInteger(snapshot.logTotal) ? snapshot.logTotal : lines.length;
      if (snapshot.jobId !== awsGuided.logJob || total < awsGuided.logSeen) {
        awsGuided.logJob = snapshot.jobId;
        awsGuided.logSeen = 0;
        awsGuided.logLines = [];
      }
      const fresh = Math.min(total - awsGuided.logSeen, lines.length);
      if (fresh <= 0) return;
      awsGuided.logLines.push(...lines.slice(lines.length - fresh));
      if (awsGuided.logLines.length > AWS_LOG_LINES) awsGuided.logLines.splice(0, awsGuided.logLines.length - AWS_LOG_LINES);
      awsGuided.logSeen = total;
      output.textContent = awsGuided.logLines.join('\n');
      output.scrollTop = output.scrollHeight;
    }
    function awsFinalLines(snapshot) {
      const list = awsEl('aws-final-lines');
      list.replaceChildren();
      const add = (text) => { const line = document.createElement('li'); line.textContent = text; list.appendChild(line); return line; };
      const consoleLine = add(t('awsGuided.final.console', { url: snapshot.consoleUrl || '' }));
      try {
        const url = new URL(snapshot.consoleUrl || '');
        if (url.protocol === 'https:') {
          consoleLine.textContent = t('awsGuided.final.console', { url: '' });
          const link = document.createElement('a');
          link.href = url.href; link.target = '_blank'; link.rel = 'noopener noreferrer'; link.textContent = url.href;
          consoleLine.appendChild(link);
        }
      } catch { /* Shown as text only. */ }
      add(snapshot.writes ? t('awsGuided.final.enabled', { writes: t('awsGuided.final.writes.' + snapshot.writes) }) : t('awsGuided.final.enabledUnknown'));
      if (snapshot.statePath) add(t('awsGuided.final.state', { path: snapshot.statePath }));
    }
    function awsClearLink() {
      awsEl('aws-admin-link-url').textContent = '';
      awsEl('aws-admin-link-open').removeAttribute('href');
      awsShow('aws-admin-link-open', false);
      awsShow('aws-admin-link', false);
      awsGuided.linkShown = false;
    }
    function awsShowLink(setupUrl, expiresAt) {
      awsEl('aws-admin-link-url').textContent = setupUrl;
      const open = awsEl('aws-admin-link-open');
      try {
        const url = new URL(setupUrl);
        if (url.protocol !== 'https:' || url.username || url.password) throw new Error('unsafe');
        open.href = url.href;
        open.classList.remove('hidden');
      } catch { open.removeAttribute('href'); open.classList.add('hidden'); }
      awsEl('aws-admin-link-expires').textContent = t('awsGuided.admin.noteExpires', { time: new Date(expiresAt).toLocaleString() });
      awsShow('aws-admin-link', true);
      awsGuided.linkShown = true;
    }
    /** What step 9 shows for a snapshot; ui: { linkShown, reissuing } of this page. */
    function awsAdminView(snapshot, ui) {
      const done = snapshot.state === 'done';
      const running = snapshot.state === 'running' || snapshot.state === 'stopping';
      const complete = done && snapshot.phase === 'complete';
      const awaiting = done && snapshot.phase === 'awaiting-admin';
      const linkEnded = done && snapshot.phase === 'link-ended';
      const enrolling = snapshot.phase === 'enrolment';
      // The passkey is registered: the link is closed and administrator access is enabled. The
      // console answers with errors until that ends, so the page says so.
      const finishing = snapshot.job === 'admin' && running && ['close-admin', 'finalize'].includes(snapshot.phase);
      // The sign-in side follows the administrator: the link is no longer of use.
      const signIn = snapshot.phase === 'tenant';
      // After a reload the address is gone: say so, and offer waiting or a new link.
      const earlier = (awaiting && snapshot.linkIssuedEarlier === true) || (enrolling && !ui.linkShown);
      // The operator chose "new link": the form stays open while the old link is still awaited.
      const reissuing = ui.reissuing && !complete;
      return {
        complete,
        pending: earlier && !complete && !reissuing,
        waitExisting: awaiting && snapshot.linkIssuedEarlier === true && !reissuing,
        form: reissuing || (awaiting && snapshot.linkIssuedEarlier !== true) || linkEnded,
        newLink: !reissuing && ((awaiting && snapshot.linkIssuedEarlier === true) || (enrolling && running)),
        clearLink: complete || linkEnded || finishing || signIn,
        finishing,
      };
    }
    /**
     * Whether a new link must first stop the job that waits for the current one. Only that wait:
     * a build that is ending is never stopped for it (the server waits for it to unwind).
     */
    function awsAdminNeedsStop(snapshot) {
      return Boolean(snapshot) && snapshot.job === 'admin' && (snapshot.state === 'running' || snapshot.state === 'stopping');
    }
    /** The address a link was issued for is the only one the engine accepts: shown, not editable. */
    function awsFixAdminEmail(email) {
      const input = awsEl('aws-admin-email');
      if (!input) return;
      const fixed = typeof email === 'string' && email.length <= 254 && awsRule('email', email);
      if (fixed) input.value = email;
      input.readOnly = fixed;
      if (fixed) input.setAttribute('aria-describedby', 'aws-admin-email-fixed');
      else input.removeAttribute('aria-describedby');
      awsShow('aws-admin-email-fixed', fixed);
    }
    function awsRender(snapshot) {
      awsGuided.snapshot = snapshot;
      if (snapshot) awsRememberSavedProfile(snapshot.profile);
      if (!snapshot || snapshot.state === 'idle') return;
      if (snapshot.name) awsGuided.name = snapshot.name;
      const step = awsStepForSnapshot(snapshot);
      const section = sections[AWS_GUIDED_SECTIONS[step - 1]];
      if (currentStep !== step || section?.classList.contains('hidden')) awsGoTo(step);
      const prefix = step === 7 ? 'aws-review' : step === 8 ? 'aws-run' : 'aws-admin';
      const running = snapshot.state === 'running' || snapshot.state === 'stopping';
      const ended = ['blocked', 'failed', 'cancelled'].includes(snapshot.state);
      const status = awsEl(prefix + '-status');
      if (status) status.textContent = ended && snapshot.state !== 'cancelled' ? '' : awsStatusText(snapshot);
      awsShow('btn-' + prefix + '-stop', running);
      awsShow('btn-' + prefix + '-retry', ended);
      if (step === 7) {
        awsEl('btn-aws-confirm').disabled = true;
        awsShow('btn-aws-review-back', !running);
        awsRecordsTable('aws-review-records', 'awsGuided.domain.manualIntro', snapshot.dnsMode === 'manual' ? snapshot.records : []);
      }
      if (step === 8 || snapshot.stages.length) awsRenderStages(snapshot);
      awsRenderLog(snapshot);
      if (step === 8) awsRecordsTable('aws-run-records', awsManualHosts(snapshot).length > 1 ? 'awsGuided.domain.hostRecords' : 'awsGuided.domain.hostRecord', snapshot.hostRecords);
      if (step === 9) {
        const view = awsAdminView(snapshot, { linkShown: awsGuided.linkShown, reissuing: awsGuided.reissuing });
        if (view.complete) awsGuided.reissuing = false;
        awsShow('aws-admin-pending', view.pending);
        awsShow('btn-aws-wait-existing', view.waitExisting);
        awsShow('aws-admin-form', view.form);
        awsShow('btn-aws-new-link', view.newLink);
        awsShow('aws-admin-finishing', view.finishing);
        awsFixAdminEmail(snapshot.adminEmail);
        if (view.clearLink) awsClearLink();
        awsShow('aws-final', view.complete);
        if (view.complete) awsFinalLines(snapshot);
      }
      if (ended) {
        if (snapshot.code === 'aws_web_confirmation_required') { void awsLoadSavedSummary(); return; }
        if (snapshot.state === 'cancelled') { awsNotice(prefix, 'info', () => t('awsWeb.stopped')); awsRenderSignIn(prefix, false); }
        else awsShowReason(prefix, snapshot);
      } else {
        awsNotice(prefix, '', null);
        awsRenderSignIn(prefix, false);
      }
    }
    async function awsLoadSavedSummary() {
      try {
        const result = await awsCall('status', { name: awsGuided.name });
        if (result.status === 'blocked') { awsShowReason('aws-review', result); return; }
        if (!result.configured || !awsSummaryIsTable(result.summary)) return;
        awsRememberSavedProfile(result.profile);
        awsGuided.inputs = null;
        awsGuided.confirmed = false;
        awsGoTo(7);
        awsShow('btn-aws-review-retry', false);
        awsRenderSummary(result.summary);
        awsNotice('aws-review', 'info', () => t('awsWeb.review.confirmRequired'));
        awsEl('btn-aws-confirm').disabled = false;
      } catch (error) { awsShowError('aws-review', error); }
    }
    function stopAwsGuidedPolling() {
      if (awsGuided.timer) clearTimeout(awsGuided.timer);
      awsGuided.timer = null;
      awsGuided.epoch += 1;
    }
    function awsStartPolling() {
      stopAwsGuidedPolling();
      const epoch = awsGuided.epoch;
      awsGuided.timer = setTimeout(() => { void awsPoll(epoch); }, 1000);
    }
    async function awsPoll(epoch) {
      try {
        const snapshot = await awsCall('snapshot', {});
        if (epoch !== awsGuided.epoch || selectedSetupPlatform !== 'aws') return;
        if (snapshot.state === 'idle') {
          // The setup server restarted: the saved progress is read through "Saved environment".
          awsGoTo(2);
          awsShow('aws-resume-form', true);
          awsEl('aws-resume-name').value = awsGuided.name;
          return;
        }
        awsRender(snapshot);
        if (snapshot.state === 'running' || snapshot.state === 'stopping')
          awsGuided.timer = setTimeout(() => { void awsPoll(epoch); }, 1000);
      } catch {
        if (epoch !== awsGuided.epoch) return;
        awsGuided.timer = setTimeout(() => { void awsPoll(epoch); }, 3000);
      }
    }
    async function awsStop() {
      try { awsRender(await awsCall('cancel', {})); awsStartPolling(); }
      catch (error) { awsStartPolling(); }
    }
    /** A new environment's inputs from the snapshot, when every value is well formed. */
    function awsRestorableInputs(snapshot) {
      const inputs = snapshot?.inputs;
      if (!inputs || typeof inputs !== 'object') return null;
      const valid = awsRule('name', inputs.name) && awsRule('profile', inputs.profile) &&
        awsRule('region', inputs.region) && awsRule('host', inputs.host) &&
        [inputs.issuerHost, inputs.loginHost].every((host) => host === undefined || awsRule('host', host)) &&
        awsRule('email', inputs.email) && ['postgresql', 'aurora-postgresql'].includes(inputs.database) &&
        (inputs.databaseClass === undefined || AWS_DATABASE_CLASSES.includes(inputs.databaseClass)) &&
        (inputs.writes === undefined || ['tenants', 'users', 'clients'].includes(inputs.writes));
      return valid ? {
        name: inputs.name, profile: inputs.profile, region: inputs.region, host: inputs.host,
        ...(inputs.issuerHost ? { issuerHost: inputs.issuerHost } : {}),
        ...(inputs.loginHost ? { loginHost: inputs.loginHost } : {}),
        database: inputs.database, email: inputs.email,
        ...(inputs.databaseClass ? { databaseClass: inputs.databaseClass } : {}),
        ...(inputs.writes ? { writes: inputs.writes } : {}),
      } : null;
    }
    /**
     * What Retry does: wait for the passkey again, start the reviewed new environment again,
     * review restored inputs again (a reloaded page lost them), go back to the inputs, or continue
     * a configured environment.
     */
    function awsRetryAction(snapshot, hasInputs) {
      if (snapshot?.job === 'admin' && snapshot.phase === 'enrolment') return 'wait-admin';
      if (snapshot?.job !== 'admin' && !snapshot?.configured) {
        if (hasInputs) return 'start';
        if (awsRestorableInputs(snapshot)) return 'review';
        if (snapshot?.job === 'infrastructure') return 'inputs';
      }
      return 'continue';
    }
    async function awsRetry() {
      const snapshot = awsGuided.snapshot;
      const prefix = currentStep === 7 ? 'aws-review' : currentStep === 8 ? 'aws-run' : 'aws-admin';
      const action = awsRetryAction(snapshot, Boolean(awsGuided.inputs));
      if (action === 'wait-admin') return awsLaunch('wait-admin', { name: awsGuided.name }, prefix);
      if (action === 'start') return awsLaunch('start', awsGuided.inputs, prefix);
      if (action === 'review') {
        const inputs = awsRestorableInputs(snapshot);
        awsGuided.inputs = inputs;
        const hosts = { host: inputs.host, issuerHost: inputs.issuerHost || '', loginHost: inputs.loginHost || '' };
        const writes = inputs.writes === 'clients' ? 'clients' : inputs.writes === 'users' ? 'users' : 'tenants';
        Object.assign(awsGuided, { name: inputs.name, profile: inputs.profile, region: inputs.region, ...hosts, checkedHost: awsHostsKey(hosts), writes });
        [['aws-name', inputs.name], ['aws-region', inputs.region], ['aws-host', inputs.host], ['aws-issuer-host', hosts.issuerHost], ['aws-login-host', hosts.loginHost], ['aws-email', inputs.email], ['aws-admin-email', inputs.email]]
          .forEach(([id, value]) => { const element = awsEl(id); if (element) element.value = value; });
        awsSetProfileValue(inputs.profile);
        const databaseInput = document.querySelector('input[name="aws-database"][value="' + inputs.database + '"]');
        if (databaseInput) databaseInput.checked = true;
        const classInput = document.querySelector('input[name="aws-database-class"][value="' + inputs.databaseClass + '"]');
        if (classInput) classInput.checked = true;
        awsShowDatabaseClass();
        awsGuided.confirmed = false;
        stopAwsGuidedPolling();
        awsGoTo(7);
        await awsReview();
        return;
      }
      if (action === 'inputs') {
        awsGuided.writes = 'tenants';
        stopAwsGuidedPolling();
        awsGoTo(3);
        awsNotice('aws-basic', 'info', () => t('awsWeb.review.inputsLost'));
        return;
      }
      return awsLaunch('continue', { name: awsGuided.name, confirmed: awsGuided.confirmed }, prefix);
    }

    // ---- step 9: the one-time link ------------------------------------------------------------------
    async function awsWaitStopped() {
      for (let attempt = 0; attempt < 150; attempt += 1) {
        const snapshot = await awsCall('snapshot', {});
        if (snapshot.state !== 'running' && snapshot.state !== 'stopping') return snapshot;
        await new Promise((done) => setTimeout(done, 1000));
      }
      throw new Error('aws_web_operation_running');
    }
    function awsClearDnsWait() {
      if (awsGuided.dnsTimer) clearTimeout(awsGuided.dnsTimer);
      awsGuided.dnsTimer = null;
      awsGuided.dnsPending = false;
      awsShow('aws-admin-dns', false);
    }
    /** The console host does not resolve here yet: say so, and check again in a while. */
    function awsShowDnsWait(host) {
      awsGuided.dnsPending = true;
      awsGuided.dnsHost = typeof host === 'string' && awsRule('host', host) ? host : '';
      awsEl('aws-admin-dns-text').textContent = t('awsWeb.admin.dnsPending', { host: awsGuided.dnsHost });
      awsShow('aws-admin-dns', true);
      awsGuided.dnsTimer = setTimeout(() => {
        awsGuided.dnsTimer = null;
        if (awsGuided.dnsPending && selectedSetupPlatform === 'aws') void awsIssueLink(false);
      }, 15000);
    }
    async function awsIssueLink(skipDnsCheck) {
      const email = awsEl('aws-admin-email').value.trim();
      if (!awsFieldError('aws-admin-email', !(awsRule('email', email) && email.length <= 254))) return;
      if (awsGuided.dnsTimer) clearTimeout(awsGuided.dnsTimer);
      awsGuided.dnsTimer = null;
      awsBusy(['btn-aws-issue', 'btn-aws-new-link', 'btn-aws-issue-anyway'], true);
      awsRenderSignIn('aws-admin', false);
      awsNotice('aws-admin', 'info', () => t('awsGuided.admin.issuing'));
      let issued = false;
      let waitingForDns = false;
      let failure = null;
      try {
        stopAwsGuidedPolling();
        // The server's state, not the last poll's: the waiting job may have ended meanwhile.
        awsGuided.snapshot = await awsCall('snapshot', {});
        if (awsAdminNeedsStop(awsGuided.snapshot)) {
          await awsCall('cancel', {});
          awsGuided.snapshot = await awsWaitStopped();
        }
        const result = await awsCall('issue-admin', skipDnsCheck === true ? { name: awsGuided.name, email, skipDnsCheck: true } : { name: awsGuided.name, email });
        if (result.status === 'dns-pending') {
          waitingForDns = true;
          awsNotice('aws-admin', '', null);
          awsShowDnsWait(result.host);
          return;
        }
        if (result.status === 'blocked') { failure = result; awsShowReason('aws-admin', result); return; }
        issued = true;
        awsClearDnsWait();
        awsGuided.reissuing = false;
        awsNotice('aws-admin', '', null);
        awsShow('aws-admin-form', false);
        awsShowLink(result.setupUrl, result.expiresAt);
        // The link is valid even when the wait for the passkey did not start: start it again.
        if (result.waitStarted === false) void awsLaunch('wait-admin', { name: awsGuided.name }, 'aws-admin');
        else awsStartPolling();
      } catch (error) { failure = error?.awsReason || null; awsShowError('aws-admin', error); }
      finally {
        awsBusy(['btn-aws-issue', 'btn-aws-new-link', 'btn-aws-issue-anyway'], false);
        if (!issued && !waitingForDns) {
          awsClearDnsWait();
          void awsRestoreAfterIssue(failure);
        }
      }
    }
    /** After a re-issue that did not happen: the current state, its actions and polling again. */
    async function awsRestoreAfterIssue(failure) {
      try {
        const snapshot = await awsCall('snapshot', {});
        awsGuided.snapshot = snapshot;
        if (snapshot.state === 'idle') return;
        const notice = awsGuided.notices.get('aws-admin');
        awsRender(snapshot);
        // Keep the reason of the failed issue on screen (the render replaces the notice and the
        // sign-in guidance): with a known reason both come back, its command included.
        if (failure) awsShowReason('aws-admin', failure);
        else if (notice) awsNotice('aws-admin', notice.kind, notice.producer);
        if (snapshot.state === 'running' || snapshot.state === 'stopping') awsStartPolling();
      } catch { /* The notice already says the request failed. */ }
    }
    function awsNewLink() {
      awsGuided.reissuing = true;
      awsShow('aws-admin-pending', false);
      awsShow('btn-aws-new-link', false);
      awsShow('aws-admin-form', true);
      awsEl('aws-admin-email')?.focus();
    }

    function refreshAwsGuidedCopy() {
      const profileSelect = awsEl('aws-profile-select');
      if (profileSelect?.children) {
        Array.from(profileSelect.children).forEach((option) => {
          if (option.value === AWS_CUSTOM_PROFILE) option.textContent = t('awsWeb.prereq.customProfile');
        });
      }
      if (awsEl('aws-profile-label')) awsSyncProfileLabel(awsGuided.profiles.length > 0);
      awsGuided.notices.forEach((notice, prefix) => awsNotice(prefix, notice.kind, notice.producer));
      if (awsGuided.summary) awsRenderSummary(awsGuided.summary);
      if (awsGuided.dnsPending) awsEl('aws-admin-dns-text').textContent = t('awsWeb.admin.dnsPending', { host: awsGuided.dnsHost });
      if (awsEl('aws-run-stages')?.children.length) awsRenderStages(awsGuided.snapshot, true);
      if (awsGuided.resume?.progress && !awsEl('aws-resume-progress').classList.contains('hidden')) awsProgressRows(awsGuided.resume.progress);
      const snapshot = awsGuided.snapshot;
      if (snapshot && snapshot.state !== 'idle' && selectedSetupPlatform === 'aws') awsRender(snapshot);
    }
    /** After a reload: an AWS job of this server that runs or waits for the passkey reopens its step. */
    async function reattachAwsGuided() {
      try {
        const snapshot = await awsCall('snapshot', {});
        const active = snapshot.state === 'running' || snapshot.state === 'stopping' ||
          (snapshot.state === 'done' && snapshot.phase === 'awaiting-admin');
        if (active && selectedSetupPlatform === null) selectSetupPlatform('aws');
      } catch { /* The platform choice stays. */ }
    }
    async function initializeAwsGuided() {
      if (!awsGuided.initialized) {
        awsGuided.initialized = true;
        const on = (id, handler) => awsEl(id)?.addEventListener('click', handler);
        on('btn-aws-check-profile', awsCheckProfile);
        on('btn-aws-prereq-next', () => awsGoTo(2));
        on('btn-aws-start-back', () => awsGoTo(1));
        on('btn-aws-new', () => { awsGuided.savedProfile = ''; awsGuided.inputs = null; awsGuided.writes = 'tenants'; awsShow('aws-resume-form', false); awsShow('btn-aws-resume-continue', false); awsGoTo(3); });
        on('btn-aws-resume', () => { awsShow('aws-resume-form', true); awsEl('aws-resume-name')?.focus(); });
        on('btn-aws-read', awsReadSaved);
        on('btn-aws-resume-continue', awsContinueSaved);
        on('btn-aws-basic-back', () => awsGoTo(2));
        on('btn-aws-basic-next', awsBasicNext);
        on('btn-aws-domain-back', () => awsGoTo(3));
        on('btn-aws-check-host', awsCheckHost);
        on('btn-aws-domain-next', awsDomainNext);
        awsEl('aws-database-engine')?.addEventListener('change', awsShowDatabaseClass);
        on('btn-aws-database-back', () => awsGoTo(4));
        on('btn-aws-database-next', () => awsGoTo(6));
        on('btn-aws-email-back', () => awsGoTo(5));
        on('btn-aws-email-next', awsEmailNext);
        on('btn-aws-review-back', () => awsGoTo(awsGuided.inputs ? 6 : 2));
        on('btn-aws-confirm', awsConfirm);
        ['aws-review', 'aws-run', 'aws-admin'].forEach((prefix) => {
          on('btn-' + prefix + '-stop', awsStop);
          on('btn-' + prefix + '-retry', awsRetry);
        });
        on('btn-aws-issue', () => awsIssueLink(false));
        on('btn-aws-issue-anyway', () => awsIssueLink(true));
        setupLogToggle('aws-run-log-toggle', 'aws-run-log');
        setupLogCopyButton('aws-run-log-copy-btn', 'aws-run-log-output');
        on('btn-aws-new-link', awsNewLink);
        on('btn-aws-wait-existing', () => awsLaunch('wait-admin', { name: awsGuided.name }, 'aws-admin'));
        ['aws-host', 'aws-issuer-host', 'aws-login-host'].forEach((id) => awsEl(id)?.addEventListener('input', () => { awsGuided.checkedHost = ''; }));
        awsEl('aws-profile-select')?.addEventListener('change', awsOnProfileSelectChange);
        awsEl('aws-profile')?.addEventListener('input', () => {
          awsGuided.profileTouched = true;
          awsGuided.profileCheckEpoch += 1;
          awsGuided.customMode = true;
          awsGuided.profile = '';
          awsGuided.customProfile = awsEl('aws-profile').value;
          awsResetPrereqStatus();
          awsEl('aws-profile')?.setAttribute('aria-invalid', 'false');
          awsEl('btn-aws-prereq-next').disabled = true;
        });
      }
      void awsLoadProfiles();
      // A reload (or coming back from the platform choice) re-attaches to this server's job.
      try {
        const snapshot = await awsCall('snapshot', {});
        if (selectedSetupPlatform !== 'aws' || snapshot.state === 'idle') return;
        awsRender(snapshot);
        if (snapshot.state === 'running' || snapshot.state === 'stopping') awsStartPolling();
      } catch { /* Step 1 stays; its own check reports a stopped server. */ }
    }
`;

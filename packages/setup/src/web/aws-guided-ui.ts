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
  GUIDED_EMAIL,
  GUIDED_ENVIRONMENT_NAME,
  GUIDED_HOST,
  GUIDED_PROFILE,
  GUIDED_REGION,
} from '../core/aws-guided-steps.js';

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
          ${field('aws-profile', 'awsWeb.prereq.profile', { help: 'awsWeb.prereq.profileHelp', value: 'default' })}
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
          ${field('aws-host', 'awsGuided.q.host', { error: 'awsGuided.invalid.host', placeholder: 'console.example.com' })}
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
          <div class="radiocards" role="radiogroup" aria-labelledby="aws-database-label">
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
          <ul id="aws-review-summary" class="aws-guided-summary"></ul>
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
        <div class="rowlabel"><h2 ${i18n('awsGuided.run.start')}</h2></div>
        <div class="rowbody">
          <div id="aws-run-status" role="status" aria-live="polite"></div>
          <div class="checks" id="aws-run-stages"></div>
          <div id="aws-run-records" class="topo hidden"></div>
          ${notices('aws-run')}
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
            <button type="button" class="btn btn-next" id="btn-aws-issue" ${i18n('awsWeb.admin.issue')}</button>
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
    const AWS_PHASE_TEXT = {
      status: 'awsGuided.status.checking', ca: 'awsWeb.phase.ca',
      'build-runtime': 'awsGuided.build.runtime', 'build-console': 'awsGuided.build.console',
      configure: 'awsGuided.configure.running', domain: 'awsGuided.phase.domain',
      'domain-records': 'awsGuided.domain.noRecordsYet', certificates: 'awsGuided.domain.waitCerts',
      run: 'awsGuided.run.start', 'signing-keys': 'awsGuided.signing.running',
      'awaiting-admin': 'awsWeb.phase.awaitingAdmin', 'link-ended': 'awsGuided.admin.expired',
      'close-admin': 'awsGuided.close.running', finalize: 'awsGuided.finalize.running',
      complete: 'awsGuided.finalize.done',
    };
    const awsGuided = {
      initialized: false, profile: '', region: '', name: '', host: '', checkedHost: '',
      inputs: null, confirmed: false, resume: null, summary: null, snapshot: null,
      timer: null, epoch: 0, linkShown: false, reissuing: false, notices: new Map(),
      // The profile a saved environment runs with (from status / the snapshot), when resuming.
      savedProfile: '',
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
    async function awsCheckProfile() {
      const profile = awsEl('aws-profile').value.trim();
      const regionField = !awsEl('aws-prereq-region-field').classList.contains('hidden');
      const region = regionField ? awsEl('aws-prereq-region').value.trim() : '';
      awsEl('btn-aws-prereq-next').disabled = true;
      awsRenderSignIn('aws-prereq', false);
      if (!awsRule('profile', profile)) { awsNotice('aws-prereq', 'error', () => t('awsWeb.error.input')); return; }
      if (regionField && !awsFieldError('aws-prereq-region', !awsRule('region', region))) return;
      awsGuided.profile = profile;
      awsGuided.savedProfile = '';
      awsNotice('aws-prereq', 'info', () => t('awsGuided.derive.checking'));
      awsBusy(['btn-aws-check-profile'], true);
      try {
        const result = await awsCall('derive', region ? { profile, region } : { profile });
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
      } catch (error) { awsShowError('aws-prereq', error); }
      finally { awsBusy(['btn-aws-check-profile'], false); }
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
      if (saved.progress.run === 'absent' && Array.isArray(saved.summary)) {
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
    async function awsCheckHost() {
      const host = awsEl('aws-host').value.trim().toLowerCase();
      awsGuided.checkedHost = '';
      if (!awsFieldError('aws-host', !awsRule('host', host))) return;
      awsRenderSignIn('aws-domain', false);
      awsNotice('aws-domain', 'info', () => t('awsGuided.derive.checking'));
      awsBusy(['btn-aws-check-host', 'btn-aws-domain-next'], true);
      try {
        const result = await awsCall('derive', { profile: awsGuided.profile, region: awsGuided.region, host });
        if (result.status === 'blocked') { awsShowReason('aws-domain', result); return; }
        awsGuided.host = host;
        awsGuided.checkedHost = host;
        awsNotice('aws-domain', result.dns === 'manual' ? 'info' : 'ok', () =>
          result.dns === 'route53' && result.zone ? t('awsGuided.summary.dnsAutomatic', { zone: result.zone })
            : t(result.dns === 'manual' ? 'awsGuided.summary.dnsManual' : result.dns === 'route53' ? 'awsGuided.summary.dnsAuto' : 'awsGuided.summary.dnsUnknown'));
      } catch (error) { awsShowError('aws-domain', error); }
      finally { awsBusy(['btn-aws-check-host', 'btn-aws-domain-next'], false); }
    }
    function awsDomainNext() {
      const host = awsEl('aws-host').value.trim().toLowerCase();
      if (!awsFieldError('aws-host', !awsRule('host', host))) return;
      if (host !== awsGuided.checkedHost) { awsNotice('aws-domain', 'error', () => t('awsWeb.domain.checkFirst')); return; }
      awsGoTo(5);
    }
    function awsEmailNext() {
      const email = awsEl('aws-email').value.trim();
      if (!awsFieldError('aws-email', !(awsRule('email', email) && email.length <= 254))) return;
      awsEl('aws-admin-email').value = email;
      awsGuided.inputs = {
        name: awsGuided.name, profile: awsGuided.profile, region: awsGuided.region, host: awsGuided.host,
        database: document.querySelector('input[name="aws-database"]:checked')?.value === 'aurora-postgresql' ? 'aurora-postgresql' : 'postgresql',
        email,
      };
      awsGuided.confirmed = false;
      awsGoTo(7);
      void awsReview();
    }

    // ---- step 7: review, then the build until the console host is ready ---------------------------
    function awsTranslateItem(item) {
      const params = { ...(item.params || {}) };
      Object.entries(item.paramKeys || {}).forEach(([name, key]) => { params[name] = t(key); });
      return t(item.key, params);
    }
    function awsRenderSummary(items) {
      awsGuided.summary = items;
      const list = awsEl('aws-review-summary');
      list.replaceChildren();
      (Array.isArray(items) ? items : []).forEach((item) => {
        if (typeof item?.key !== 'string' || !item.key.startsWith('awsGuided.summary.')) return;
        const line = document.createElement('li');
        line.textContent = awsTranslateItem(item);
        list.appendChild(line);
      });
    }
    async function awsReview() {
      awsEl('btn-aws-confirm').disabled = true;
      awsRenderSummary([]);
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
      if (['awaiting-admin', 'enrolment', 'link-ended', 'close-admin', 'finalize', 'complete'].includes(snapshot.phase)) return 9;
      return 7;
    }
    function awsPhaseName(stage) {
      const key = 'awsGuided.phase.' + stage;
      return _translations[key] ? t(key) : stage;
    }
    function awsRecordsTable(id, introKey, rows) {
      const container = awsEl(id);
      container.replaceChildren();
      container.classList.toggle('hidden', !rows.length);
      if (!rows.length) return;
      const intro = document.createElement('p');
      intro.textContent = t(introKey, { host: awsGuided.snapshot?.host || '' });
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
    }
    function awsStatusText(snapshot) {
      if (snapshot.state === 'stopping') return t('awsWeb.stopping');
      if (snapshot.state === 'cancelled') return t('awsWeb.stopped');
      if (snapshot.phase === 'enrolment' && snapshot.linkExpiresAt) return t('awsGuided.admin.waiting', { time: new Date(snapshot.linkExpiresAt).toLocaleString() });
      if (snapshot.phase === 'run' && snapshot.stages.length) {
        const last = snapshot.stages[snapshot.stages.length - 1];
        const phase = awsPhaseName(last.stage);
        return last.status === 'waiting' ? t('awsGuided.run.waiting', { phase }) : phase + '...';
      }
      if (snapshot.phase === 'domain' && snapshot.dnsMode && snapshot.dnsMode !== 'manual' && snapshot.host) return t('awsGuided.domain.auto', { host: snapshot.host });
      return AWS_PHASE_TEXT[snapshot.phase] ? t(AWS_PHASE_TEXT[snapshot.phase]) : '';
    }
    function awsRenderStages(snapshot) {
      const container = awsEl('aws-run-stages');
      container.replaceChildren();
      const finished = snapshot.phase !== 'run';
      snapshot.stages.forEach((item, index) => {
        const current = !finished && index === snapshot.stages.length - 1;
        const line = document.createElement('div');
        line.className = 'checkline ' + (current ? 'loading' : 'pass');
        const ix = document.createElement('span'); ix.className = 'ix'; ix.textContent = String(index + 1).padStart(2, '0');
        const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = awsPhaseName(item.stage);
        const st = document.createElement('span'); st.className = 'st';
        st.textContent = current ? (item.status === 'waiting' ? t('awsGuided.run.waiting', { phase: '' }).trim() : t('awsGuided.state.running')) : t('awsGuided.state.done');
        line.append(ix, nm, st);
        container.appendChild(line);
      });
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
        clearLink: complete || linkEnded,
      };
    }
    /** Whether a new link must first stop the job that waits for the current one. */
    function awsAdminNeedsStop(snapshot) {
      return Boolean(snapshot) && (snapshot.state === 'running' || snapshot.state === 'stopping');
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
      if (step === 8) awsRecordsTable('aws-run-records', 'awsGuided.domain.hostRecord', snapshot.hostRecords);
      if (step === 9) {
        const view = awsAdminView(snapshot, { linkShown: awsGuided.linkShown, reissuing: awsGuided.reissuing });
        if (view.complete) awsGuided.reissuing = false;
        awsShow('aws-admin-pending', view.pending);
        awsShow('btn-aws-wait-existing', view.waitExisting);
        awsShow('aws-admin-form', view.form);
        awsShow('btn-aws-new-link', view.newLink);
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
        if (!result.configured || !Array.isArray(result.summary)) return;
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
        awsRule('email', inputs.email) && ['postgresql', 'aurora-postgresql'].includes(inputs.database);
      return valid ? {
        name: inputs.name, profile: inputs.profile, region: inputs.region, host: inputs.host,
        database: inputs.database, email: inputs.email,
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
        Object.assign(awsGuided, { name: inputs.name, profile: inputs.profile, region: inputs.region, host: inputs.host, checkedHost: inputs.host });
        [['aws-name', inputs.name], ['aws-profile', inputs.profile], ['aws-region', inputs.region], ['aws-host', inputs.host], ['aws-email', inputs.email], ['aws-admin-email', inputs.email]]
          .forEach(([id, value]) => { const element = awsEl(id); if (element) element.value = value; });
        awsGuided.confirmed = false;
        stopAwsGuidedPolling();
        awsGoTo(7);
        await awsReview();
        return;
      }
      if (action === 'inputs') {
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
    async function awsIssueLink() {
      const email = awsEl('aws-admin-email').value.trim();
      if (!awsFieldError('aws-admin-email', !(awsRule('email', email) && email.length <= 254))) return;
      awsBusy(['btn-aws-issue', 'btn-aws-new-link'], true);
      awsRenderSignIn('aws-admin', false);
      awsNotice('aws-admin', 'info', () => t('awsGuided.admin.issuing'));
      let issued = false;
      let failure = null;
      try {
        stopAwsGuidedPolling();
        // The server's state, not the last poll's: the waiting job may have ended meanwhile.
        awsGuided.snapshot = await awsCall('snapshot', {});
        if (awsAdminNeedsStop(awsGuided.snapshot)) {
          await awsCall('cancel', {});
          awsGuided.snapshot = await awsWaitStopped();
        }
        const result = await awsCall('issue-admin', { name: awsGuided.name, email });
        if (result.status === 'blocked') { failure = result; awsShowReason('aws-admin', result); return; }
        issued = true;
        awsGuided.reissuing = false;
        awsNotice('aws-admin', '', null);
        awsShow('aws-admin-form', false);
        awsShowLink(result.setupUrl, result.expiresAt);
        awsStartPolling();
      } catch (error) { failure = error?.awsReason || null; awsShowError('aws-admin', error); }
      finally {
        awsBusy(['btn-aws-issue', 'btn-aws-new-link'], false);
        if (!issued) void awsRestoreAfterIssue(failure);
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
      awsGuided.notices.forEach((notice, prefix) => awsNotice(prefix, notice.kind, notice.producer));
      if (awsGuided.summary) awsRenderSummary(awsGuided.summary);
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
        on('btn-aws-new', () => { awsGuided.savedProfile = ''; awsShow('aws-resume-form', false); awsShow('btn-aws-resume-continue', false); awsGoTo(3); });
        on('btn-aws-resume', () => { awsShow('aws-resume-form', true); awsEl('aws-resume-name')?.focus(); });
        on('btn-aws-read', awsReadSaved);
        on('btn-aws-resume-continue', awsContinueSaved);
        on('btn-aws-basic-back', () => awsGoTo(2));
        on('btn-aws-basic-next', awsBasicNext);
        on('btn-aws-domain-back', () => awsGoTo(3));
        on('btn-aws-check-host', awsCheckHost);
        on('btn-aws-domain-next', awsDomainNext);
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
        on('btn-aws-issue', awsIssueLink);
        on('btn-aws-new-link', awsNewLink);
        on('btn-aws-wait-existing', () => awsLaunch('wait-admin', { name: awsGuided.name }, 'aws-admin'));
        awsEl('aws-host')?.addEventListener('input', () => { awsGuided.checkedHost = ''; });
        awsEl('aws-profile')?.addEventListener('input', () => { awsEl('btn-aws-prereq-next').disabled = true; });
      }
      // A reload (or coming back from the platform choice) re-attaches to this server's job.
      try {
        const snapshot = await awsCall('snapshot', {});
        if (selectedSetupPlatform !== 'aws' || snapshot.state === 'idle') return;
        awsRender(snapshot);
        if (snapshot.state === 'running' || snapshot.state === 'stopping') awsStartPolling();
      } catch { /* Step 1 stays; its own check reports a stopped server. */ }
    }
`;

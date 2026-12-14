import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import de from '../i18n/locales/de.js';
import en from '../i18n/locales/en.js';
import es from '../i18n/locales/es.js';
import fr from '../i18n/locales/fr.js';
import id from '../i18n/locales/id.js';
import ja from '../i18n/locales/ja.js';
import ko from '../i18n/locales/ko.js';
import pt from '../i18n/locales/pt.js';
import ru from '../i18n/locales/ru.js';
import zhCN from '../i18n/locales/zh-CN.js';
import zhTW from '../i18n/locales/zh-TW.js';
import { SUPPORTED_LOCALES } from '../i18n/types.js';
import {
  AWS_GUIDED_SCRIPT,
  AWS_GUIDED_SECTIONS,
  getAwsGuidedMarkup,
} from '../web/aws-guided-ui.js';
import { getHtmlTemplate } from '../web/ui.js';

const LOCALES = { de, en, es, fr, id, ja, ko, pt, ru, 'zh-CN': zhCN, 'zh-TW': zhTW };
const DR_KEYS = [
  'web.platform.development',
  'web.platform.awsScope',
  'web.platform.awsTitle',
  'web.platform.awsDescription',
  'web.platform.awsGuide',
  'web.platform.awsPrerequisites',
  'web.platform.awsCommand',
  'web.platform.awsCommandNote',
];

const NEW_INPUT = {
  name: 'prod',
  profile: 'admin',
  region: 'ap-northeast-1',
  host: 'console.example.com',
  database: 'postgresql',
  email: 'admin@example.com',
};

const page = () => getHtmlTemplate('session-token', false, 'en', en, SUPPORTED_LOCALES);

function awsMarkup(html: string): string {
  const start = html.indexOf('id="section-aws-prereq"');
  const end = html.indexOf('id="section-aws-complete"');
  return html.slice(start, html.indexOf('<div id="section-', end + 10));
}

describe('web wizard AWS path markup', () => {
  it('has the nine AWS sections in the Cloudflare step order, hidden at first', () => {
    const html = page();
    const ids = AWS_GUIDED_SECTIONS.map(([, sectionId]) => sectionId);
    const positions = ids.map((sectionId) => html.indexOf(`id="${sectionId}"`));
    expect(positions.every((position) => position > 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    for (const sectionId of ids)
      expect(new RegExp(`<div id="${sectionId}" class="[^"]*\\bhidden\\b`, 'u').test(html)).toBe(
        true
      );
    // The sections map knows every key.
    for (const [key, sectionId] of AWS_GUIDED_SECTIONS)
      expect(html).toContain(`${key}: document.getElementById('${sectionId}')`);
    expect(html).not.toContain('section-aws-setup');
  });

  it('keeps nothing of the SAML DR preparation', () => {
    const html = page();
    for (const key of DR_KEYS) {
      expect(html).not.toContain(`"${key}"`);
      for (const [locale, messages] of Object.entries(LOCALES))
        expect(key in messages, `${locale} ${key}`).toBe(false);
    }
    const markup = awsMarkup(html);
    expect(markup).not.toMatch(/SAML|disaster|btn-aws-plan/iu);
    expect(AWS_GUIDED_SCRIPT).not.toMatch(/SAML|AwsSetup|aws-setup/u);
  });

  it('asks for no secret: no password, MFA, key or token field', () => {
    const markup = getAwsGuidedMarkup();
    const inputs = [...markup.matchAll(/<input\b[^>]*>/gu)].map((match) => match[0]);
    expect(inputs.length).toBeGreaterThan(0);
    for (const input of inputs) {
      expect(input).not.toMatch(/type="(password|file|hidden)"/u);
      expect(input).not.toMatch(/mfa|secret|token|key|password|serial/iu);
    }
    expect(markup).not.toMatch(/<textarea|type="password"/u);
    // The browser keeps nothing of the setup URL: no storage, no URL change.
    expect(AWS_GUIDED_SCRIPT).not.toMatch(/localStorage|sessionStorage|history\.|location\./u);
    expect(AWS_GUIDED_SCRIPT).not.toMatch(/mfaCode|mfaSerial|--mfa/u);
  });

  it('labels every input and translates every text in all locales', () => {
    const markup = getAwsGuidedMarkup();
    for (const match of markup.matchAll(/<input\b[^>]*\bid="([^"]+)"/gu))
      expect(markup, match[1]).toContain(`for="${match[1]}"`);
    const keys = new Set(
      [
        ...markup.matchAll(/data-i18n="([^"]+)"/gu),
        ...AWS_GUIDED_SCRIPT.matchAll(/'(aws(?:Web|Guided)\.[A-Za-z0-9.]+)'/gu),
      ].map((match) => match[1] as string)
    );
    expect(keys.size).toBeGreaterThan(50);
    for (const [locale, messages] of Object.entries(LOCALES))
      for (const key of keys)
        if (!key.endsWith('.')) expect(messages, `${locale} ${key}`).toHaveProperty([key]);
    for (let step = 1; step <= 9; step += 1)
      for (const part of ['label', 'title', 'aside'])
        for (const messages of Object.values(LOCALES))
          expect(messages).toHaveProperty([`awsWeb.step.${step}.${part}`]);
    expect(ja['awsWeb.platformDescription']).not.toBe(en['awsWeb.platformDescription']);
    expect(ja['awsWeb.signIn.body']).not.toBe(en['awsWeb.signIn.body']);
  });
});

/** A small DOM for the AWS script: enough for the notices and the sign-in help. */
function scriptHarness() {
  class Element {
    id = '';
    className = '';
    textContent = '';
    disabled = false;
    children: Element[] = [];
    attributes = new Map<string, string>();
    hidden = new Set<string>();
    classList = {
      add: (name: string) => this.hidden.add(name),
      remove: (name: string) => this.hidden.delete(name),
      toggle: (name: string, on?: boolean) =>
        (on ?? !this.hidden.has(name)) ? this.hidden.add(name) : this.hidden.delete(name),
      contains: (name: string) => this.hidden.has(name),
    };
    value = '';
    style: Record<string, string> = {};
    setAttribute(name: string, value: string) {
      this.attributes.set(name, value);
    }
    removeAttribute(name: string) {
      this.attributes.delete(name);
    }
    focus() {
      return undefined;
    }
    append(...nodes: Element[]) {
      this.children.push(...nodes);
    }
    appendChild(node: Element) {
      this.children.push(node);
    }
    replaceChildren() {
      this.children = [];
    }
    get text(): string {
      return this.textContent + this.children.map((child) => child.text).join(' ');
    }
  }
  const elements = new Map<string, Element>();
  const get = (elementId: string) => {
    if (!elements.has(elementId)) elements.set(elementId, new Element());
    return elements.get(elementId) as Element;
  };
  const api = vi.fn();
  const context = vm.createContext({
    document: {
      getElementById: get,
      createElement: () => new Element(),
      querySelector: () => null,
    },
    _translations: en,
    t: (key: string, params: Record<string, string> = {}) =>
      (en[key as keyof typeof en] ?? key).replace(
        /\{\{(\w+)\}\}/gu,
        (_, name) => params[name] ?? ''
      ),
    api,
    escapeHtml: (value: string) => value,
    showSection: vi.fn(),
    sections: {},
    selectedSetupPlatform: 'aws',
    currentStep: 1,
    setTimeout,
    clearTimeout,
  });
  vm.runInContext(AWS_GUIDED_SCRIPT, context);
  return { context, get, api };
}

describe('web wizard AWS path script', () => {
  it('asks for a terminal sign-in and never runs it', async () => {
    const harness = scriptHarness();
    harness.get('aws-profile').textContent = '';
    (harness.get('aws-profile') as unknown as { value: string }).value = 'admin';
    harness.get('aws-prereq-region-field').classList.add('hidden');
    harness.api.mockResolvedValue({
      status: 'blocked',
      code: 'aws_setup_login_required',
      group: 'login',
      signInRequired: true,
    });
    await vm.runInContext('awsCheckProfile()', harness.context);
    expect(harness.api).toHaveBeenCalledWith('/aws/derive', {
      method: 'POST',
      body: { profile: 'admin' },
    });
    const signIn = harness.get('aws-prereq-signin');
    expect(signIn.classList.contains('hidden')).toBe(false);
    expect(signIn.text).toContain('aws login --profile admin');
    expect(signIn.text).toContain(en['awsWeb.signIn.body']);
    expect(harness.get('aws-prereq-message').textContent).toContain('aws_setup_login_required');
    expect(harness.get('btn-aws-prereq-next').disabled).toBe(true);
  });

  it('shows an engine code without other text, and a safe fallback for unknown codes', () => {
    const harness = scriptHarness();
    const text = (reason: unknown) =>
      vm.runInContext(`awsReasonText(${JSON.stringify(reason)})`, harness.context) as string;
    expect(text({ code: 'aws_setup_access_denied', group: 'access' })).toContain(
      en['awsGuided.blocked.access'].slice(0, 20)
    );
    expect(text({ code: 'aws_web_build_failed_console' })).toContain(
      en['awsWeb.failed.buildConsole'].slice(0, 20)
    );
    expect(text({ code: '<img src=x>', message: 'password=PRIVATE' })).not.toMatch(/img|PRIVATE/u);
  });

  const adminSnapshot = (state: string, phase: string, extra: Record<string, unknown> = {}) => ({
    state,
    job: 'admin',
    name: 'prod',
    phase,
    configured: true,
    stages: [],
    records: [],
    hostRecords: [],
    cancelRequests: 0,
    ...extra,
  });

  // Finding 4: "new link" while the old link is awaited keeps the form open across polls.
  it('keeps the new-link form open while the old link is still awaited', () => {
    const harness = scriptHarness();
    const view = (snapshot: unknown, ui: unknown) =>
      vm.runInContext(
        `awsAdminView(${JSON.stringify(snapshot)}, ${JSON.stringify(ui)})`,
        harness.context
      ) as Record<string, boolean>;
    const waiting = adminSnapshot('running', 'enrolment', { linkExpiresAt: 1 });
    expect(view(waiting, { linkShown: true, reissuing: false })).toMatchObject({
      form: false,
      newLink: true,
      pending: false,
    });
    expect(view(waiting, { linkShown: true, reissuing: true })).toMatchObject({
      form: true,
      newLink: false,
      pending: false,
    });
    // After a reload (no address on this page) the same holds once "new link" was chosen.
    expect(view(waiting, { linkShown: false, reissuing: true })).toMatchObject({
      form: true,
      pending: false,
    });
    expect(
      view(adminSnapshot('done', 'awaiting-admin', { linkIssuedEarlier: true }), {
        linkShown: false,
        reissuing: true,
      })
    ).toMatchObject({ form: true, waitExisting: false, newLink: false });
    expect(
      view(adminSnapshot('done', 'complete'), { linkShown: true, reissuing: true })
    ).toMatchObject({ complete: true, form: false, clearLink: true });
    // Through the page's own render: a poll does not close the form the operator opened.
    harness.context.currentStep = 9;
    harness.context.sections = { awsComplete: harness.get('section-aws-complete') };
    vm.runInContext('awsNewLink()', harness.context);
    vm.runInContext(`awsRender(${JSON.stringify(waiting)})`, harness.context);
    expect(harness.get('aws-admin-form').classList.contains('hidden')).toBe(false);
    expect(harness.get('btn-aws-new-link').classList.contains('hidden')).toBe(true);
  });

  // Finding 5: a failed re-issue leaves the page on the server's real state.
  it('after a failed re-issue keeps the stopped state, so a retry reaches issue-admin', async () => {
    const harness = scriptHarness();
    harness.context.currentStep = 9;
    harness.context.sections = { awsComplete: harness.get('section-aws-complete') };
    harness.get('aws-admin-email').value = 'admin@example.com';
    let jobState = 'running';
    const calls: string[] = [];
    harness.api.mockImplementation(async (path: string) => {
      const sub = path.replace('/aws/', '');
      calls.push(sub);
      if (sub === 'snapshot') return adminSnapshot(jobState, 'enrolment', { profile: 'saved-ops' });
      if (sub === 'cancel') {
        jobState = 'cancelled';
        return adminSnapshot('stopping', 'enrolment');
      }
      if (sub === 'issue-admin')
        return {
          status: 'blocked',
          code: 'aws_setup_login_required',
          group: 'login',
          signInRequired: true,
        };
      throw new Error(sub);
    });
    vm.runInContext(
      `awsGuided.name = 'prod'; awsGuided.profile = 'typed-in-step-1'; awsGuided.snapshot = ${JSON.stringify(adminSnapshot('running', 'enrolment'))};`,
      harness.context
    );
    await vm.runInContext('awsIssueLink()', harness.context);
    await vi.waitFor(() => expect(calls.at(-1)).toBe('snapshot'));
    expect(calls).toEqual(['snapshot', 'cancel', 'snapshot', 'issue-admin', 'snapshot']);
    expect(vm.runInContext('awsGuided.snapshot.state', harness.context)).toBe('cancelled');
    expect(harness.get('aws-admin-message').textContent).toContain('aws_setup_login_required');
    // Round 4: the re-render of the stopped job keeps the sign-in guidance, for the saved profile.
    await new Promise((done) => setTimeout(done, 10));
    const signIn = harness.get('aws-admin-signin');
    expect(signIn.classList.contains('hidden')).toBe(false);
    expect(signIn.text).toContain('aws login --profile saved-ops');
    expect(harness.get('aws-admin-message').textContent).toContain('aws_setup_login_required');
    // Retry after signing in: no /cancel to a finished job, straight to issue-admin.
    calls.length = 0;
    await vm.runInContext('awsIssueLink()', harness.context);
    await vi.waitFor(() => expect(calls.at(-1)).toBe('snapshot'));
    expect(calls.slice(0, 2)).toEqual(['snapshot', 'issue-admin']);
    expect(calls).not.toContain('cancel');
  });

  // Round 2, finding 2: the server accepted /start but the answer was lost.
  it('re-attaches to a job that started although the launch answer was lost', async () => {
    const harness = scriptHarness();
    harness.context.sections = { awsReview: harness.get('section-aws-review') };
    harness.context.currentStep = 7;
    const calls: string[] = [];
    harness.api.mockImplementation(async (path: string) => {
      const sub = path.replace('/aws/', '');
      calls.push(sub);
      if (sub === 'start') throw new Error('The setup server did not answer.');
      return adminSnapshot('running', 'ca', { job: 'infrastructure' });
    });
    vm.runInContext(`awsGuided.inputs = ${JSON.stringify(NEW_INPUT)};`, harness.context);
    await vm.runInContext('awsConfirm()', harness.context);
    expect(calls).toEqual(['start', 'snapshot']);
    expect(vm.runInContext('awsGuided.snapshot.state', harness.context)).toBe('running');
    expect(vm.runInContext('awsGuided.timer !== null', harness.context)).toBe(true);
    expect(harness.get('btn-aws-review-stop').classList.contains('hidden')).toBe(false);
    vm.runInContext('stopAwsGuidedPolling()', harness.context);
  });

  it('offers the confirmation again when the failed launch started nothing', async () => {
    const harness = scriptHarness();
    harness.api.mockImplementation(async (path: string) => {
      if (path === '/aws/start') throw new Error('The setup server did not answer.');
      return { state: 'idle', stages: [], records: [], hostRecords: [], cancelRequests: 0 };
    });
    vm.runInContext(`awsGuided.inputs = ${JSON.stringify(NEW_INPUT)};`, harness.context);
    await vm.runInContext('awsConfirm()', harness.context);
    expect(harness.get('btn-aws-confirm').disabled).toBe(false);
    expect(vm.runInContext('awsGuided.timer', harness.context)).toBeNull();
    expect(vm.runInContext('awsLaunchRecovery(null)', harness.context)).toBe('retry');
  });

  // Round 2, finding 6: a code without its own wording is shown once, with a way forward.
  it('names an unknown code once and explains the unsupported bootstrap principal', () => {
    const harness = scriptHarness();
    const text = (reason: unknown) =>
      vm.runInContext(`awsReasonText(${JSON.stringify(reason)})`, harness.context) as string;
    const unknown = text({ code: 'aws_setup_guided_something_new' });
    expect(unknown.split('aws_setup_guided_something_new')).toHaveLength(2);
    expect(unknown).toContain(en['awsWeb.blocked.generic']);
    const principal = text({
      code: 'aws_setup_guided_bootstrap_principal_unsupported',
      group: 'principalUnsupported',
    });
    expect(principal).toContain(en['awsGuided.blocked.principalUnsupported']);
    expect(principal.split('aws_setup_guided_bootstrap_principal_unsupported')).toHaveLength(2);
    expect(ja['awsGuided.blocked.principalUnsupported']).toMatch(/IAMユーザーかIAMロール/u);
  });
});

describe('web wizard AWS path wording', () => {
  it('labels the profile for the build, leaving the terminal wording as it was', () => {
    const markup = getAwsGuidedMarkup();
    expect(markup).toContain('data-i18n="awsWeb.prereq.profile"');
    expect(markup).not.toContain('data-i18n="awsGuided.q.profile"');
    expect(ja['awsWeb.prereq.profile']).toBe('構築に使うAWS CLIのプロファイル');
    expect(en['awsWeb.prereq.profile']).toBe('AWS CLI profile used for the build');
    expect(ja['awsGuided.q.profile']).toBe('最初に使う管理者のAWS CLIプロファイル');
  });

  it('keeps the Japanese AWS step labels short enough for one line', () => {
    expect(ja['awsWeb.step.5.label']).toBe('DB');
    for (let step = 1; step <= 9; step += 1)
      expect(ja[`awsWeb.step.${step}.label` as keyof typeof ja].length).toBeLessThanOrEqual(4);
  });
});

describe('web wizard AWS path sign-in guidance', () => {
  // Round 3, finding 2: a resumed environment is signed in with its own saved profile.
  it("names the saved environment's profile, not the one typed in step 1", () => {
    const harness = scriptHarness();
    harness.context.currentStep = 8;
    harness.context.sections = { awsRun: harness.get('section-aws-run') };
    vm.runInContext(
      "awsGuided.profile = 'typed-in-step-1'; awsGuided.name = 'prod';",
      harness.context
    );
    const snapshot = {
      state: 'blocked',
      job: 'infrastructure',
      name: 'prod',
      phase: 'run',
      configured: true,
      code: 'aws_setup_login_required',
      group: 'login',
      signInRequired: true,
      profile: 'saved-ops',
      stages: [],
      records: [],
      hostRecords: [],
      cancelRequests: 0,
    };
    vm.runInContext(`awsRender(${JSON.stringify(snapshot)})`, harness.context);
    const guidance = harness.get('aws-run-signin').text;
    expect(guidance).toContain('aws login --profile saved-ops');
    expect(guidance).not.toContain('typed-in-step-1');
    const pick = (typed: string, saved: unknown) =>
      vm.runInContext(
        `awsSignInProfile(${JSON.stringify(typed)}, ${JSON.stringify(saved)})`,
        harness.context
      );
    expect(pick('typed', '')).toBe('typed');
    expect(pick('typed', '--region')).toBe('typed');
    expect(pick('typed', 'saved-ops')).toBe('saved-ops');
  });
});

describe('web wizard AWS path retry after a reload', () => {
  // Round 4, finding 1: a reload during the build lost the inputs; Retry reviews them again.
  it('restores the reviewed inputs from the snapshot and reviews again, never /continue', async () => {
    const harness = scriptHarness();
    harness.context.currentStep = 7;
    harness.context.sections = { awsReview: harness.get('section-aws-review') };
    const calls: string[] = [];
    harness.api.mockImplementation(async (path: string) => {
      calls.push(path.replace('/aws/', ''));
      return { status: 'review', summary: [] };
    });
    const failed = {
      state: 'failed',
      job: 'infrastructure',
      name: 'prod',
      phase: 'build-console',
      code: 'aws_web_build_failed_console',
      inputs: NEW_INPUT,
      stages: [],
      records: [],
      hostRecords: [],
      cancelRequests: 0,
    };
    // A reloaded page: no inputs in the browser, only the server's snapshot.
    vm.runInContext(
      `awsGuided.inputs = null; awsGuided.snapshot = ${JSON.stringify(failed)};`,
      harness.context
    );
    expect(
      vm.runInContext(`awsRetryAction(${JSON.stringify(failed)}, false)`, harness.context)
    ).toBe('review');
    await vm.runInContext('awsRetry()', harness.context);
    expect(calls).toEqual(['review']);
    expect(harness.api).toHaveBeenCalledWith('/aws/review', { method: 'POST', body: NEW_INPUT });
    expect(vm.runInContext('awsGuided.inputs.host', harness.context)).toBe('console.example.com');
    // After the review the operator confirms, and that sends /start.
    expect(
      vm.runInContext(`awsRetryAction(${JSON.stringify(failed)}, true)`, harness.context)
    ).toBe('start');
    // Without restorable inputs it goes back to the inputs instead of /continue.
    const lost = { ...failed, inputs: undefined };
    expect(vm.runInContext(`awsRetryAction(${JSON.stringify(lost)}, false)`, harness.context)).toBe(
      'inputs'
    );
    const tampered = { ...failed, inputs: { ...NEW_INPUT, host: 'https://x' } };
    expect(
      vm.runInContext(`awsRetryAction(${JSON.stringify(tampered)}, false)`, harness.context)
    ).toBe('inputs');
    // A configured environment continues as before.
    expect(
      vm.runInContext(
        `awsRetryAction(${JSON.stringify({ ...failed, configured: true })}, false)`,
        harness.context
      )
    ).toBe('continue');
  });
});

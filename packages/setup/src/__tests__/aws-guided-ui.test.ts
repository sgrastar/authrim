import { readdirSync } from 'node:fs';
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
import { STAGE_LIST_SCRIPT } from '../web/stage-list-ui.js';
import {
  AWS_GUIDED_DATABASE_CLASSES,
  GUIDED_RUN_STAGES,
  GUIDED_WEB_BLOCKED_GROUPS,
} from '../core/aws-guided-steps.js';
import { awsGuidedEn } from '../i18n/locales/aws-guided.js';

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

  it('defaults console changes to users without showing a writes radio group', () => {
    const markup = awsMarkup(page());
    expect(markup).not.toContain('name="aws-writes"');
    expect(markup).not.toContain('aws-writes-label');
    expect(markup).not.toContain('aws-writes-help');
    for (const key of [
      'awsWeb.writes.title',
      'awsWeb.writes.help',
      'awsWeb.writes.option.clients',
      'awsWeb.writes.option.users',
    ]) {
      for (const [locale, messages] of Object.entries(LOCALES))
        expect(key in messages, `${locale} ${key}`).toBe(false);
    }
  });

  it('keeps nothing of the SAML DR preparation', () => {
    const html = page();
    for (const key of DR_KEYS) {
      expect(html).not.toContain(`"${key}"`);
      for (const [locale, messages] of Object.entries(LOCALES))
        expect(key in messages, `${locale} ${key}`).toBe(false);
    }
    // The host warning names the disaster-recovery twin of an environment; nothing else may.
    const markup = awsMarkup(html).replace(en['awsGuided.hosts.drTwin'], '');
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

  it('offers the database classes with the default checked', () => {
    const markup = getAwsGuidedMarkup();
    const offered = [...markup.matchAll(/name="aws-database-class" value="([^"]+)"( checked)?>/gu)];
    expect(offered.map((match) => match[1])).toEqual(Object.keys(AWS_GUIDED_DATABASE_CLASSES));
    expect(offered.filter((match) => match[2]).map((match) => match[1])).toEqual(['db.t4g.small']);
    expect(markup).toContain('db.t4g.small (default): 11 requests served at the same time');
  });

  it('labels every input and translates every text in all locales', () => {
    const markup = getAwsGuidedMarkup();
    for (const match of markup.matchAll(/<(?:input|select)\b[^>]*\bid="([^"]+)"/gu))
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
    listeners = new Map<string, (() => void)[]>();
    setAttribute(name: string, value: string) {
      this.attributes.set(name, value);
    }
    getAttribute(name: string) {
      return this.attributes.get(name) ?? null;
    }
    removeAttribute(name: string) {
      this.attributes.delete(name);
    }
    addEventListener(type: string, handler: () => void) {
      const handlers = this.listeners.get(type) ?? [];
      handlers.push(handler);
      this.listeners.set(type, handlers);
    }
    dispatch(type: string) {
      for (const handler of this.listeners.get(type) ?? []) handler();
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
    /** The table parts the records table builds: each a child element. */
    private child() {
      const node = new Element();
      this.children.push(node);
      return node;
    }
    createTHead() {
      return this.child();
    }
    createTBody() {
      return this.child();
    }
    insertRow() {
      return this.child();
    }
    insertCell() {
      return this.child();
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
    setupLogToggle: vi.fn(),
    setupLogCopyButton: vi.fn(),
    sections: {},
    selectedSetupPlatform: 'aws',
    currentStep: 1,
    setTimeout,
    clearTimeout,
  });
  // The page loads the shared stage list script before the AWS one.
  vm.runInContext(STAGE_LIST_SCRIPT, context);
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

  it('populates the AWS CLI profile dropdown and supports switching to manual input', async () => {
    const harness = scriptHarness();
    harness.get('aws-profile').value = 'default';
    harness.get('aws-profile-select-field').classList.add('hidden');
    harness.get('aws-prereq-region-field').classList.add('hidden');
    harness.api.mockImplementation(async (path: string, options?: { body?: unknown }) => {
      if (path === '/aws/profiles')
        return { profiles: ['default', 'authrim-setup-bootstrap', '--bad'] };
      if (path === '/aws/snapshot')
        return { state: 'idle', stages: [], records: [], hostRecords: [], cancelRequests: 0 };
      if (path === '/aws/derive') {
        const body = (options?.body ?? {}) as { profile?: string };
        return {
          status: 'derived',
          accountId: '123456789012',
          region: 'ap-northeast-1',
          principal: `arn:aws:iam::123456789012:user/${body.profile ?? 'unknown'}`,
        };
      }
      throw new Error(path);
    });

    await vm.runInContext('initializeAwsGuided()', harness.context);
    await vi.waitFor(() =>
      expect(harness.get('aws-profile-select-field').classList.contains('hidden')).toBe(false)
    );
    const select = harness.get('aws-profile-select');
    expect(select.children.map((opt) => [opt.value, opt.textContent])).toEqual([
      ['default', 'default'],
      ['authrim-setup-bootstrap', 'authrim-setup-bootstrap'],
      [':custom', en['awsWeb.prereq.customProfile']],
    ]);
    expect(select.value).toBe('default');
    expect(harness.get('aws-profile-custom-field').classList.contains('hidden')).toBe(true);

    // Pick another detected profile from the dropdown and check it.
    select.value = 'authrim-setup-bootstrap';
    select.dispatch('change');
    expect(harness.get('aws-profile').value).toBe('authrim-setup-bootstrap');
    expect(harness.get('aws-profile-custom-field').classList.contains('hidden')).toBe(true);
    await vm.runInContext('awsCheckProfile()', harness.context);
    expect(harness.api).toHaveBeenCalledWith('/aws/derive', {
      method: 'POST',
      body: { profile: 'authrim-setup-bootstrap' },
    });
    expect(harness.get('btn-aws-prereq-next').disabled).toBe(false);

    // Switch to manual entry: Next disables and previous account notice clears.
    select.value = ':custom';
    select.dispatch('change');
    expect(harness.get('btn-aws-prereq-next').disabled).toBe(true);
    expect(harness.get('aws-prereq-message').textContent).toBe('');
    expect(harness.get('aws-prereq-message').className).toContain('hidden');
    expect(harness.get('aws-profile-custom-field').classList.contains('hidden')).toBe(false);
    expect(harness.get('aws-profile').value).toBe('');
    expect(harness.get('aws-profile-label').textContent).toBe(
      en['awsWeb.prereq.customProfileLabel']
    );

    harness.get('aws-profile').value = 'custom-ops';
    harness.get('aws-profile').dispatch('input');
    await vm.runInContext('awsCheckProfile()', harness.context);
    expect(harness.api).toHaveBeenCalledWith('/aws/derive', {
      method: 'POST',
      body: { profile: 'custom-ops' },
    });
    expect(harness.get('btn-aws-prereq-next').disabled).toBe(false);

    // Language switch updates the custom option and custom input label in place.
    harness.context._translations = ja;
    harness.context.t = (key: string) => ja[key as keyof typeof ja] ?? key;
    vm.runInContext('refreshAwsGuidedCopy()', harness.context);
    expect(select.children[2]?.textContent).toBe(ja['awsWeb.prereq.customProfile']);
    expect(harness.get('aws-profile-label').textContent).toBe(
      ja['awsWeb.prereq.customProfileLabel']
    );
    expect(harness.get('aws-profile-custom-field').classList.contains('hidden')).toBe(false);
    expect(harness.get('aws-profile').value).toBe('custom-ops');
  });

  it('selects the first detected profile when default is absent, and falls back to text input when empty', async () => {
    const harness = scriptHarness();
    harness.get('aws-profile').value = 'default';
    harness.get('aws-profile-select-field').classList.add('hidden');
    harness.api.mockImplementation(async (path: string) => {
      if (path === '/aws/profiles') return { profiles: ['authrim-setup-bootstrap'] };
      return { state: 'idle', stages: [], records: [], hostRecords: [], cancelRequests: 0 };
    });
    await vm.runInContext('initializeAwsGuided()', harness.context);
    await vi.waitFor(() =>
      expect(harness.get('aws-profile').value).toBe('authrim-setup-bootstrap')
    );
    expect(harness.get('aws-profile-select').value).toBe('authrim-setup-bootstrap');
    expect(harness.get('aws-profile-custom-field').classList.contains('hidden')).toBe(true);

    // Fallback when no profiles are returned.
    const emptyHarness = scriptHarness();
    emptyHarness.get('aws-profile').value = 'default';
    emptyHarness.get('aws-profile-select-field').classList.add('hidden');
    emptyHarness.api.mockImplementation(async (path: string) => {
      if (path === '/aws/profiles') return { profiles: [] };
      return { state: 'idle', stages: [], records: [], hostRecords: [], cancelRequests: 0 };
    });
    await vm.runInContext('initializeAwsGuided()', emptyHarness.context);
    expect(emptyHarness.get('aws-profile-select-field').classList.contains('hidden')).toBe(true);
    expect(emptyHarness.get('aws-profile-custom-field').classList.contains('hidden')).toBe(false);
    expect(emptyHarness.get('aws-profile').value).toBe('default');
    expect(emptyHarness.get('aws-profile-label').textContent).toBe(en['awsWeb.prereq.profile']);
  });

  it('preserves in-progress manual typing before profiles arrive and ignores stale check responses', async () => {
    const harness = scriptHarness();
    harness.get('aws-profile').value = 'default';
    harness.get('aws-profile-select-field').classList.add('hidden');
    harness.get('aws-prereq-region-field').classList.add('hidden');

    let resolveProfiles: ((value: { profiles: string[] }) => void) | undefined;
    const profileResolvers: ((value: { profiles: string[] }) => void)[] = [];
    let resolveDerive: ((value: Record<string, unknown>) => void) | undefined;
    harness.api.mockImplementation((path: string) => {
      if (path === '/aws/profiles')
        return new Promise((resolve) => {
          resolveProfiles = resolve;
          profileResolvers.push(resolve);
        });
      if (path === '/aws/derive')
        return new Promise((resolve) => {
          resolveDerive = resolve;
        });
      return Promise.resolve({
        state: 'idle',
        stages: [],
        records: [],
        hostRecords: [],
        cancelRequests: 0,
      });
    });

    await vm.runInContext('initializeAwsGuided()', harness.context);
    // Re-entering AWS starts a second load; an older empty response is ignored.
    await vm.runInContext('initializeAwsGuided()', harness.context);
    // Operator begins typing "development" and is at "dev" when /aws/profiles arrives with "dev".
    harness.get('aws-profile').value = 'dev';
    harness.get('aws-profile').dispatch('input');
    profileResolvers[0]?.({ profiles: [] });
    resolveProfiles?.({ profiles: ['dev', 'prod'] });
    await vi.waitFor(() =>
      expect(harness.get('aws-profile-select-field').classList.contains('hidden')).toBe(false)
    );
    expect(harness.get('aws-profile-select').value).toBe(':custom');
    expect(harness.get('aws-profile-custom-field').classList.contains('hidden')).toBe(false);
    expect(harness.get('aws-profile').value).toBe('dev');

    // Select "dev" from dropdown, start checking, then toggle dev -> prod -> dev before derive returns.
    const select = harness.get('aws-profile-select');
    select.value = 'dev';
    select.dispatch('change');
    const pendingCheck = vm.runInContext('awsCheckProfile()', harness.context) as Promise<void>;
    expect(harness.get('btn-aws-check-profile').disabled).toBe(true);
    select.value = 'prod';
    select.dispatch('change');
    select.value = 'dev';
    select.dispatch('change');
    // Check button stays disabled while the server's exclusive derive is still in flight.
    expect(harness.get('btn-aws-check-profile').disabled).toBe(true);
    resolveDerive?.({
      status: 'derived',
      accountId: '123456789012',
      region: 'ap-northeast-1',
      principal: 'arn:aws:iam::123456789012:user/dev',
    });
    await pendingCheck;
    expect(harness.get('btn-aws-check-profile').disabled).toBe(false);
    expect(harness.get('btn-aws-prereq-next').disabled).toBe(true);
    expect(vm.runInContext('awsGuided.profile', harness.context)).toBe('');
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

  it('lists the public addresses that do not answer as declared, one per line', () => {
    const harness = scriptHarness();
    const text = vm.runInContext(
      `awsReasonText(${JSON.stringify({
        code: 'aws_setup_guided_address_mismatch',
        group: 'addressMismatch',
        addresses: [
          { url: 'https://id.example.com/login', expected: 'served', statusCode: 404 },
          { url: 'https://id.example.com/discover', expected: 'refused', statusCode: 200 },
        ],
      })})`,
      harness.context
    ) as string;
    const lines = text.split('\n');
    expect(lines[0]).toBe(en['awsWeb.blocked.addressMismatch']);
    expect(lines[1]).toBe('https://id.example.com/login: should be available, but answered 404');
    expect(lines[2]).toBe(
      'https://id.example.com/discover: should not be available (404), but answered 200'
    );
    expect(lines[3]).toContain('aws_setup_guided_address_mismatch');
  });

  it('names the address a run gave up waiting for, with or without an answer', () => {
    const harness = scriptHarness();
    const lines = (statusCode: number) =>
      (
        vm.runInContext(
          `awsReasonText(${JSON.stringify({
            code: 'aws_setup_guided_run_timeout',
            group: 'timeout',
            addresses: [
              {
                url: 'https://id.example.com/authorize',
                expected: 'served',
                statusCode,
                waiting: true,
              },
            ],
          })})`,
          harness.context
        ) as string
      ).split('\n');
    expect(lines(0).slice(0, 2)).toEqual([
      en['awsWeb.blocked.timeout'],
      'https://id.example.com/authorize: was not ready yet, and gave no answer',
    ]);
    expect(lines(503)[1]).toBe(
      'https://id.example.com/authorize: was not ready yet, and still answered 503'
    );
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

  it('preserves restored clients writes across Back and Next, and resets to users for a new environment', async () => {
    const harness = scriptHarness();
    harness.context.currentStep = 7;
    harness.context.sections = { awsReview: harness.get('section-aws-review') };
    harness.api.mockImplementation(async (path: string) => {
      if (path === '/aws/profiles') return { profiles: [] };
      if (path === '/aws/snapshot')
        return { state: 'idle', stages: [], records: [], hostRecords: [], cancelRequests: 0 };
      if (path === '/aws/review') return { status: 'review', summary: { rows: [] } };
      if (path === '/aws/start')
        return {
          state: 'running',
          job: 'infrastructure',
          name: 'prod',
          phase: 'ca',
          stages: [],
          records: [],
          hostRecords: [],
          cancelRequests: 0,
        };
      if (path === '/aws/status') return { status: 'status', configured: false };
      if (path === '/aws/derive')
        return {
          status: 'derived',
          accountId: '123456789012',
          region: 'ap-northeast-1',
          principal: 'arn:aws:iam::123456789012:user/admin',
        };
      throw new Error(path);
    });
    await vm.runInContext('initializeAwsGuided()', harness.context);

    const clientsInputs = { ...NEW_INPUT, writes: 'clients' as const };
    const failed = {
      state: 'failed',
      job: 'infrastructure',
      name: 'prod',
      phase: 'configure',
      code: 'aws_setup_guided_failed',
      inputs: clientsInputs,
      stages: [],
      records: [],
      hostRecords: [],
      cancelRequests: 0,
    };
    vm.runInContext(
      `awsGuided.inputs = null; awsGuided.snapshot = ${JSON.stringify(failed)};`,
      harness.context
    );
    await vm.runInContext('awsRetry()', harness.context);
    expect(harness.api).toHaveBeenCalledWith('/aws/review', {
      method: 'POST',
      body: clientsInputs,
    });

    // Navigate Back to Step 06 and click Next without changing anything: writes remains 'clients'.
    harness.get('btn-aws-review-back').dispatch('click');
    expect(harness.context.currentStep).toBe(6);
    harness.api.mockClear();
    harness.get('btn-aws-email-next').dispatch('click');
    await vi.waitFor(() =>
      expect(harness.api).toHaveBeenCalledWith('/aws/review', {
        method: 'POST',
        body: clientsInputs,
      })
    );
    await vm.runInContext('awsConfirm()', harness.context);
    expect(harness.api).toHaveBeenCalledWith('/aws/start', {
      method: 'POST',
      body: clientsInputs,
    });
    vm.runInContext('stopAwsGuidedPolling()', harness.context);

    // Changing to a different environment name in Step 03 resets writes to 'tenants'.
    harness.get('aws-name').value = 'staging';
    await vm.runInContext('awsBasicNext()', harness.context);
    expect(vm.runInContext('awsGuided.writes', harness.context)).toBe('tenants');
    harness.api.mockClear();
    harness.get('btn-aws-email-next').dispatch('click');
    await vi.waitFor(() =>
      expect(harness.api).toHaveBeenCalledWith('/aws/review', {
        method: 'POST',
        body: { ...NEW_INPUT, name: 'staging', writes: 'tenants' },
      })
    );

    // Restore 'clients' again, then click btn-aws-new on Step 02: resets writes to 'tenants' even for same name.
    vm.runInContext(
      `awsGuided.inputs = null; awsGuided.snapshot = ${JSON.stringify(failed)};`,
      harness.context
    );
    await vm.runInContext('awsRetry()', harness.context);
    expect(vm.runInContext('awsGuided.writes', harness.context)).toBe('clients');
    harness.get('btn-aws-new').dispatch('click');
    expect(vm.runInContext('awsGuided.writes', harness.context)).toBe('tenants');
    expect(vm.runInContext('awsGuided.inputs', harness.context)).toBeNull();
  });
});

describe('web wizard AWS path: build stages, log, summary and the first administrator', () => {
  const run = (extra: Record<string, unknown> = {}) => ({
    state: 'running',
    job: 'infrastructure',
    jobId: 1,
    name: 'prod',
    phase: 'run',
    configured: true,
    stages: [],
    log: [],
    logTotal: 0,
    records: [],
    hostRecords: [],
    cancelRequests: 0,
    ...extra,
  });
  const states = (harness: ReturnType<typeof scriptHarness>, snapshot: unknown) =>
    vm.runInContext(`awsStageStates(${JSON.stringify(snapshot)})`, harness.context) as string[];

  it('shows every run stage from the start, with a state each', () => {
    const harness = scriptHarness();
    const all = GUIDED_RUN_STAGES.length;
    expect(states(harness, run({ phase: 'domain' }))).toEqual(Array(all).fill('todo'));
    const at = GUIDED_RUN_STAGES.indexOf('database');
    const running = states(
      harness,
      run({
        stages: [
          { stage: 'bootstrap', status: 'running' },
          { stage: 'database', status: 'running' },
        ],
      })
    );
    expect(running.slice(0, at)).toEqual(Array(at).fill('done'));
    expect(running[at]).toBe('running');
    expect(running.slice(at + 1)).toEqual(Array(all - at - 1).fill('todo'));
    expect(states(harness, run({ stages: [{ stage: 'database', status: 'waiting' }] }))[at]).toBe(
      'waiting'
    );
    // A resumed run: the stages before where the saved run stood are done before any event.
    const resumed = states(harness, run({ runStart: 'database' }));
    expect(resumed.slice(0, at)).toEqual(Array(at).fill('done'));
    expect(resumed[at]).toBe('running');
    // Failed and stopped show on the stage they happened at.
    expect(
      states(
        harness,
        run({ state: 'blocked', stages: [{ stage: 'database', status: 'running' }] })
      )[at]
    ).toBe('failed');
    expect(
      states(
        harness,
        run({ state: 'cancelled', stages: [{ stage: 'database', status: 'running' }] })
      )[at]
    ).toBe('stopped');
    // After the run, and in the administrator's job, every console stage is done; the sign-in
    // side's stages come after the administrator.
    const signIn = GUIDED_RUN_STAGES.indexOf('console-ready') + 1;
    const consoleDone = [...Array(signIn).fill('done'), ...Array(all - signIn).fill('todo')];
    expect(states(harness, run({ phase: 'signing-keys' }))).toEqual(consoleDone);
    expect(states(harness, run({ state: 'done', phase: 'awaiting-admin' }))).toEqual(consoleDone);
    expect(states(harness, run({ job: 'admin', phase: 'enrolment' }))).toEqual(consoleDone);
    // The sign-in side's run: its own stages from the first, the console's done.
    const tenant = states(
      harness,
      run({ job: 'admin', phase: 'tenant', stages: [{ stage: 'complete', status: 'running' }] })
    );
    expect(tenant.slice(0, signIn)).toEqual(Array(signIn).fill('done'));
    expect(tenant[signIn]).toBe('running');
    expect(GUIDED_RUN_STAGES[signIn]).toBe('tenant-bootstrap');
    const enabling = states(
      harness,
      run({
        job: 'admin',
        phase: 'tenant',
        stages: [{ stage: 'tenant-enable', status: 'running' }],
      })
    );
    expect(enabling[GUIDED_RUN_STAGES.indexOf('tenant-enable')]).toBe('running');
    expect(enabling[GUIDED_RUN_STAGES.indexOf('tenant-bootstrap')]).toBe('done');
    expect(
      states(
        harness,
        run({
          state: 'blocked',
          job: 'admin',
          phase: 'tenant',
          stages: [{ stage: 'tenant-ready', status: 'running' }],
        })
      )[GUIDED_RUN_STAGES.indexOf('tenant-ready')]
    ).toBe('failed');
    expect(states(harness, run({ state: 'done', job: 'admin', phase: 'complete' }))).toEqual(
      Array(all).fill('done')
    );
    expect(
      states(harness, run({ state: 'done', phase: 'awaiting-admin', tenant: 'complete' }))
    ).toEqual(Array(all).fill('done'));
  });

  it('renders the stage names once and announces only the stage that changed', () => {
    const harness = scriptHarness();
    vm.runInContext(
      `awsRenderStages(${JSON.stringify(run({ stages: [{ stage: 'bootstrap', status: 'running' }] }))})`,
      harness.context
    );
    const list = harness.get('aws-run-stages');
    expect(list.children).toHaveLength(GUIDED_RUN_STAGES.length);
    const row = (stage: string) => list.children[GUIDED_RUN_STAGES.indexOf(stage)];
    expect(row('foundation')?.text).toContain(en['awsWeb.stage.foundation']);
    expect(row('bootstrap')?.text).toContain(en['awsWeb.stageState.running']);
    expect(row('bootstrap')?.className).toBe('stage-row running');
    // The same markers as before the list was shared.
    expect(row('bootstrap')?.children[2]?.children[0]?.textContent).toBe('▶');
    expect(row('domain')?.children[2]?.children[0]?.textContent).toBe('✓');
    expect(row('foundation')?.children[2]?.children[0]?.textContent).toBe('○');
    expect(row('bootstrap')?.children[0]?.textContent).toBe(
      String(GUIDED_RUN_STAGES.indexOf('bootstrap') + 1).padStart(2, '0')
    );
    expect(row('domain')?.text).toContain(en['awsWeb.stageState.done']);
    expect(row('foundation')?.text).toContain(en['awsWeb.stageState.todo']);
    // First render: nothing announced.
    expect(harness.get('aws-run-stage-live').textContent).toBe('');
    const first = list.children[0];
    vm.runInContext(
      `awsRenderStages(${JSON.stringify(
        run({
          stages: [
            { stage: 'bootstrap', status: 'running' },
            { stage: 'foundation', status: 'running' },
          ],
        })
      )})`,
      harness.context
    );
    // The same rows (not rebuilt); the live region names one stage.
    expect(list.children[0]).toBe(first);
    expect(harness.get('aws-run-stage-live').textContent).toBe(
      `${en['awsWeb.stage.foundation']}: ${en['awsWeb.stageState.running']}`
    );
  });

  it('appends only the new log lines of a job and starts over for a new job', () => {
    const harness = scriptHarness();
    const render = (snapshot: unknown) =>
      vm.runInContext(`awsRenderLog(${JSON.stringify(snapshot)})`, harness.context);
    const output = harness.get('aws-run-log-output');
    render(run({ log: ['a', 'b'], logTotal: 2 }));
    expect(output.textContent).toBe('a\nb');
    render(run({ log: ['b', 'c', 'd'], logTotal: 4 }));
    expect(output.textContent).toBe('a\nb\nc\nd');
    render(run({ log: ['b', 'c', 'd'], logTotal: 4 }));
    expect(output.textContent).toBe('a\nb\nc\nd');
    render(run({ jobId: 2, log: ['x'], logTotal: 1 }));
    expect(output.textContent).toBe('x');
  });

  it('renders the summary as a table of label and value, the note below it', () => {
    const harness = scriptHarness();
    const summary = {
      rows: [
        { label: 'awsWeb.summary.account', value: '123456789012', code: true },
        {
          label: 'awsWeb.summary.dns',
          valueKey: 'awsWeb.summary.dns.automatic',
          valueParams: { zone: 'example.com' },
        },
        { label: 'awsWeb.summary.caDigest', value: 'f'.repeat(64), code: true },
        { label: 'awsWeb.summary.writes', valueKey: 'awsGuided.final.writes.clients' },
        { label: 'awsGuided.summary.account', value: 'not a row' },
        { label: 'awsWeb.summary.name', valueKey: 'web.other.key', value: 'prod' },
      ],
      note: 'awsGuided.summary.identities',
    };
    vm.runInContext(`awsRenderSummary(${JSON.stringify(summary)})`, harness.context);
    const container = harness.get('aws-review-summary');
    const [table, note] = container.children;
    const rows = table?.children[0]?.children ?? [];
    // The row with a label that is not a summary label is left out.
    expect(rows).toHaveLength(5);
    // The write set's own text is shown (a value key the renderer does not know shows nothing).
    expect(rows[3]?.children[1]?.textContent).toBe(en['awsGuided.final.writes.clients']);
    const [head, cell] = rows[0]?.children ?? [];
    expect(head?.attributes.get('scope')).toBe('row');
    expect(head?.textContent).toBe(en['awsWeb.summary.account']);
    expect(cell?.children[0]?.className).toBe('inline');
    expect(cell?.children[0]?.textContent).toBe('123456789012');
    expect(rows[1]?.children[1]?.textContent).toBe(
      'Created automatically in the Route 53 zone example.com'
    );
    // An unknown value key falls back to the plain value, never another text.
    expect(rows[4]?.children[1]?.textContent).toBe('prod');
    expect(note?.textContent).toBe(en['awsGuided.summary.identities']);
  });

  const admin = (state: string, phase: string, extra: Record<string, unknown> = {}) =>
    run({ job: 'admin', state, phase, ...extra });

  it('fixes the address a link was issued for, and says why', () => {
    const harness = scriptHarness();
    harness.context.currentStep = 9;
    harness.context.sections = { awsComplete: harness.get('section-aws-complete') };
    vm.runInContext(
      `awsRender(${JSON.stringify(admin('done', 'link-ended', { adminEmail: 'first@example.com' }))})`,
      harness.context
    );
    const input = harness.get('aws-admin-email') as unknown as { value: string; readOnly: boolean };
    expect(input.value).toBe('first@example.com');
    expect(input.readOnly).toBe(true);
    expect(harness.get('aws-admin-email-fixed').classList.contains('hidden')).toBe(false);
    vm.runInContext(`awsRender(${JSON.stringify(admin('done', 'link-ended'))})`, harness.context);
    expect(input.readOnly).toBe(false);
    expect(harness.get('aws-admin-email-fixed').classList.contains('hidden')).toBe(true);
  });

  it('says the setup is finishing while the link is closed and access enabled', () => {
    const harness = scriptHarness();
    harness.context.currentStep = 9;
    harness.context.sections = { awsComplete: harness.get('section-aws-complete') };
    for (const phase of ['close-admin', 'finalize']) {
      vm.runInContext(`awsRender(${JSON.stringify(admin('running', phase))})`, harness.context);
      expect(harness.get('aws-admin-finishing').classList.contains('hidden'), phase).toBe(false);
      expect(harness.get('aws-final').classList.contains('hidden')).toBe(true);
      expect(harness.get('aws-admin-link').classList.contains('hidden')).toBe(true);
    }
    vm.runInContext(
      `awsRender(${JSON.stringify(admin('done', 'complete', { consoleUrl: 'https://console.example.com' }))})`,
      harness.context
    );
    expect(harness.get('aws-admin-finishing').classList.contains('hidden')).toBe(true);
    expect(harness.get('aws-final').classList.contains('hidden')).toBe(false);
    // The warning is a line of its own above the explanation, so it is not read past.
    expect(en['awsWeb.admin.keepOpen']).toMatch(/Do not close this window/u);
    expect(ja['awsWeb.admin.keepOpen']).toMatch(/閉じないでください/u);
    expect(getAwsGuidedMarkup()).toMatch(
      /id="aws-admin-finishing" class="alert hidden"[^>]*>\s*<div class="a-keep-open" data-i18n="awsWeb.admin.keepOpen"/u
    );
  });

  it('never stops a build that is ending to issue the link; only the wait for an old link', () => {
    const harness = scriptHarness();
    const needs = (snapshot: unknown) =>
      vm.runInContext(`awsAdminNeedsStop(${JSON.stringify(snapshot)})`, harness.context);
    expect(needs(run({ phase: 'signing-keys' }))).toBe(false);
    expect(needs(admin('running', 'enrolment'))).toBe(true);
    expect(needs(admin('done', 'link-ended'))).toBe(false);
  });

  it('waits for DNS before showing a link, and can issue anyway', async () => {
    const harness = scriptHarness();
    harness.context.currentStep = 9;
    harness.context.sections = { awsComplete: harness.get('section-aws-complete') };
    harness.get('aws-admin-email').value = 'admin@example.com';
    const bodies: unknown[] = [];
    let resolves = false;
    harness.api.mockImplementation(async (path: string, options: { body: unknown }) => {
      const sub = path.replace('/aws/', '');
      if (sub === 'snapshot') return admin('done', 'awaiting-admin', { job: 'infrastructure' });
      if (sub === 'issue-admin') {
        bodies.push(options.body);
        const body = options.body as { skipDnsCheck?: boolean };
        return resolves || body.skipDnsCheck
          ? { setupUrl: 'https://console.example.com/setup/complete?token=T', expiresAt: 1 }
          : { status: 'dns-pending', host: 'console.example.com' };
      }
      throw new Error(sub);
    });
    vm.runInContext("awsGuided.name = 'prod';", harness.context);
    await vm.runInContext('awsIssueLink(false)', harness.context);
    expect(harness.get('aws-admin-dns').classList.contains('hidden')).toBe(false);
    expect(harness.get('aws-admin-dns-text').textContent).toContain('console.example.com');
    expect(harness.get('aws-admin-link-url').textContent).toBe('');
    expect(vm.runInContext('awsGuided.dnsTimer !== null', harness.context)).toBe(true);
    // "Issue the link anyway" sends the one boolean that skips the check.
    await vm.runInContext('awsIssueLink(true)', harness.context);
    expect(bodies.at(-1)).toEqual({ name: 'prod', email: 'admin@example.com', skipDnsCheck: true });
    expect(harness.get('aws-admin-dns').classList.contains('hidden')).toBe(true);
    expect(harness.get('aws-admin-link-url').textContent).toContain('/setup/complete');
    expect(vm.runInContext('awsGuided.dnsTimer', harness.context)).toBeNull();
    vm.runInContext('stopAwsGuidedPolling()', harness.context);
  });

  it('shows the link and starts the wait again when the server could not start it', async () => {
    const harness = scriptHarness();
    harness.context.currentStep = 9;
    harness.context.sections = { awsComplete: harness.get('section-aws-complete') };
    harness.get('aws-admin-email').value = 'admin@example.com';
    const calls: string[] = [];
    harness.api.mockImplementation(async (path: string) => {
      const sub = path.replace('/aws/', '');
      calls.push(sub);
      if (sub === 'snapshot') return admin('done', 'awaiting-admin', { job: 'infrastructure' });
      if (sub === 'issue-admin')
        return {
          setupUrl: 'https://console.example.com/setup/complete?token=T',
          expiresAt: 1,
          waitStarted: false,
          waitCode: 'aws_web_operation_running',
        };
      if (sub === 'wait-admin') return admin('running', 'enrolment');
      throw new Error(sub);
    });
    vm.runInContext("awsGuided.name = 'prod';", harness.context);
    await vm.runInContext('awsIssueLink(false)', harness.context);
    await vi.waitFor(() => expect(calls).toContain('wait-admin'));
    expect(harness.get('aws-admin-link').classList.contains('hidden')).toBe(false);
    expect(harness.get('aws-admin-link-url').textContent).toContain('/setup/complete');
    vm.runInContext('stopAwsGuidedPolling()', harness.context);
  });

  it('has every stage, state, summary and message text in every locale', () => {
    const keys = [
      ...GUIDED_RUN_STAGES.map((stage) => `awsWeb.stage.${stage}`),
      ...['todo', 'running', 'waiting', 'done', 'failed', 'stopped'].map(
        (state) => `awsWeb.stageState.${state}`
      ),
      ...Object.keys(GUIDED_WEB_BLOCKED_GROUPS)
        .map((group) => `awsWeb.blocked.${group}`)
        .filter((key) => key in en),
      'awsWeb.run.heading',
      'awsWeb.log.title',
      'awsWeb.admin.dnsPending',
      'awsWeb.admin.issueAnyway',
      'awsWeb.admin.emailFixed',
    ];
    for (const [locale, messages] of Object.entries(LOCALES))
      for (const key of keys) expect(messages, `${locale} ${key}`).toHaveProperty([key]);
    for (const group of Object.keys(GUIDED_WEB_BLOCKED_GROUPS))
      expect(`awsWeb.blocked.${group}` in ja || `awsGuided.blocked.${group}` in ja, group).toBe(
        true
      );
    // The build heading fits one line; the time it takes is in the step's description.
    expect(ja['awsWeb.run.heading']).toBe('リソースを作成中');
    expect(ja['awsWeb.step.8.aside']).toContain('40分');
    expect(ja['awsWeb.blocked.adminPendingConflict']).toContain('別のメールアドレス');
  });
});

describe('web wizard AWS path: the public hosts and the sign-in side', () => {
  const read = (harness: ReturnType<typeof scriptHarness>, issuer: string, login: string) => {
    harness.get('aws-host').value = 'console.example.com';
    harness.get('aws-issuer-host').value = issuer;
    harness.get('aws-login-host').value = login;
    return vm.runInContext('awsReadHosts()', harness.context) as Record<string, string> | null;
  };

  it('reads three hosts with their defaults, in every layout', () => {
    const harness = scriptHarness();
    expect(read(harness, '', '')).toEqual({
      host: 'console.example.com',
      issuerHost: '',
      loginHost: '',
    });
    // The login screen defaults to the issuer host, not to the console host.
    expect(read(harness, 'auth.example.com', '')).toEqual({
      host: 'console.example.com',
      issuerHost: 'auth.example.com',
      loginHost: '',
    });
    expect(read(harness, ' Auth.Example.com ', 'LOGIN.example.com')).toEqual({
      host: 'console.example.com',
      issuerHost: 'auth.example.com',
      loginHost: 'login.example.com',
    });
    // The login screen on the console host while the issuer is elsewhere: named, not a default.
    expect(read(harness, 'auth.example.com', 'console.example.com')).toEqual({
      host: 'console.example.com',
      issuerHost: 'auth.example.com',
      loginHost: 'console.example.com',
    });
    // All three on one host is the default layout.
    expect(read(harness, 'console.example.com', 'console.example.com')).toEqual({
      host: 'console.example.com',
      issuerHost: '',
      loginHost: '',
    });
    expect(read(harness, 'https://auth.example.com', '')).toBeNull();
    expect(harness.get('aws-issuer-host-error').style.display).toBe('block');
  });

  it('checks the hosts together, and a changed host needs a new check', async () => {
    const harness = scriptHarness();
    harness.api.mockImplementation(async () => ({
      status: 'derived',
      dns: 'route53',
      zone: 'example.com',
    }));
    vm.runInContext(
      "awsGuided.profile = 'admin'; awsGuided.region = 'ap-northeast-1';",
      harness.context
    );
    read(harness, 'auth.example.com', 'login.example.com');
    await vm.runInContext('awsCheckHost()', harness.context);
    expect(harness.api).toHaveBeenCalledWith('/aws/derive', {
      method: 'POST',
      body: {
        profile: 'admin',
        region: 'ap-northeast-1',
        host: 'console.example.com',
        issuerHost: 'auth.example.com',
        loginHost: 'login.example.com',
      },
    });
    harness.get('aws-login-host').value = 'signin.example.com';
    vm.runInContext('awsDomainNext()', harness.context);
    expect(harness.get('aws-domain-message').textContent).toBe(en['awsWeb.domain.checkFirst']);
    harness.get('aws-login-host').value = 'login.example.com';
    vm.runInContext('awsDomainNext()', harness.context);
    expect(harness.context.currentStep).toBe(5);
    harness.get('aws-email').value = 'admin@example.com';
    vm.runInContext("awsGuided.name = 'prod'; awsEmailNext();", harness.context);
    expect(
      JSON.parse(vm.runInContext('JSON.stringify(awsGuided.inputs)', harness.context))
    ).toEqual({
      ...NEW_INPUT,
      issuerHost: 'auth.example.com',
      loginHost: 'login.example.com',
      writes: 'tenants',
    });
  });

  it('restores the hosts of the reviewed inputs after a reload', () => {
    const harness = scriptHarness();
    const failed = {
      state: 'failed',
      job: 'infrastructure',
      inputs: { ...NEW_INPUT, issuerHost: 'auth.example.com', loginHost: 'login.example.com' },
    };
    expect(
      vm.runInContext(`awsRestorableInputs(${JSON.stringify(failed)})`, harness.context)
    ).toMatchObject({ issuerHost: 'auth.example.com', loginHost: 'login.example.com' });
    const tampered = { ...failed, inputs: { ...failed.inputs, loginHost: 'https://x' } };
    expect(
      vm.runInContext(`awsRestorableInputs(${JSON.stringify(tampered)})`, harness.context)
    ).toBeNull();
  });

  it('names every manual host in the records', () => {
    const harness = scriptHarness();
    const snapshot = {
      host: 'console.example.com',
      manualHosts: ['console.example.com', 'auth.example.com', 'login.example.com'],
    };
    vm.runInContext(
      `awsGuided.snapshot = ${JSON.stringify(snapshot)};
       awsRecordsTable('aws-review-records', 'awsGuided.domain.manualIntro',
         [{ name: '_a.auth.example.com', type: 'CNAME', value: '_a.acm.aws' }]);`,
      harness.context
    );
    const text = harness.get('aws-review-records').text;
    expect(text).toContain('console.example.com, auth.example.com, login.example.com');
    expect(text).toContain('_a.auth.example.com');
    expect(vm.runInContext('typeof awsLoginPendingNotes', harness.context)).toBe('undefined');
  });

  it('runs the sign-in side on the administrator page after the administrator, and says where it stands', () => {
    const harness = scriptHarness();
    const step = (snapshot: unknown) =>
      vm.runInContext(`awsStepForSnapshot(${JSON.stringify(snapshot)})`, harness.context);
    expect(step({ job: 'infrastructure', phase: 'tenant' })).toBe(9);
    const status = vm.runInContext(
      `awsStatusText(${JSON.stringify({
        state: 'running',
        phase: 'tenant',
        stages: [{ stage: 'tenant-enable', status: 'running' }],
      })})`,
      harness.context
    );
    expect(status).toBe(`${en['awsGuided.phase.tenant-enable']}...`);
    const view = vm.runInContext(
      `awsAdminView(${JSON.stringify({ state: 'running', job: 'admin', phase: 'tenant' })}, { linkShown: true, reissuing: false })`,
      harness.context
    );
    expect(view).toMatchObject({ clearLink: true, finishing: false, complete: false });
    vm.runInContext(
      `awsProgressRows(${JSON.stringify({ run: 'complete', console: 'complete', signingKeys: true, issueAdmin: true, enrolled: true, closed: true, finalized: 'complete', tenant: 'blocked' })})`,
      harness.context
    );
    const rows = harness.get('aws-resume-progress').text;
    expect(rows).toContain(en['awsGuided.step.tenant']);
    expect(rows).toContain(en['awsGuided.state.blocked']);
  });

  it('has every AWS text of the English map in every locale file', async () => {
    const directory = new URL('../i18n/locales/', import.meta.url);
    const files = readdirSync(directory).filter(
      (file) => file.endsWith('.ts') && file !== 'aws-guided.ts'
    );
    expect(files.length).toBeGreaterThanOrEqual(11);
    const keys = Object.keys(awsGuidedEn).filter((key) => /^aws(Guided|Web)\./u.test(key));
    for (const file of files) {
      const messages = ((await import(new URL(file, directory).href)) as { default: object })
        .default;
      const missing = keys.filter((key) => !(key in messages));
      expect(missing, file).toEqual([]);
    }
  });
});

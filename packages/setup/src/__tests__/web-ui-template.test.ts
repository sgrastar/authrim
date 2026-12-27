import { describe, expect, it } from 'vitest';
import vm from 'node:vm';
import { WILDCARD_DNS_MANUAL_COPY } from '../core/wildcard-dns-manual-action.js';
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
import { SETUP_WEB_FONT_FACE } from '../web/ui-fonts.js';
import { CONTROL_OPERATION_RESULT_TRANSLATION_KEYS, getHtmlTemplate } from '../web/ui.js';
import { SETUP_WEB_UI_STYLE } from '../web/ui-style.js';
import { STAGE_LIST_COPY_BY_LOCALE, STAGE_LIST_SCRIPT } from '../web/stage-list-ui.js';

/** The shared stage list script on a small DOM, translated with a locale's stage copy. */
function stageListHarness(messages: Record<string, string>) {
  class Element {
    className = '';
    textContent = '';
    children: Element[] = [];
    attributes = new Map<string, string>();
    setAttribute(name: string, value: string) {
      this.attributes.set(name, value);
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
  }
  const elements = new Map<string, Element>();
  const get = (elementId: string) => {
    if (!elements.has(elementId)) elements.set(elementId, new Element());
    return elements.get(elementId) as Element;
  };
  const copy: Record<string, string> = {
    ...STAGE_LIST_COPY_BY_LOCALE.en,
    ...STAGE_LIST_COPY_BY_LOCALE[messages.__locale ?? 'ja'],
  };
  const context = vm.createContext({
    document: { getElementById: get, createElement: () => new Element() },
    t: (key: string, params: Record<string, unknown> = {}) =>
      (messages[key] ?? copy[key] ?? key).replace(/\{\{(\w+)\}\}/gu, (_, name: string) =>
        String(params[name] ?? '')
      ),
  });
  vm.runInContext(`${STAGE_LIST_SCRIPT}\nglobalThis.render = renderServerStageList;`, context);
  const render = (context as { render: (prefix: string, snapshot: unknown) => void }).render;
  return { get, render };
}

function extractInlineScripts(html: string): string[] {
  const scripts: string[] = [];
  const lower = html.toLowerCase();
  let offset = 0;

  while (offset < html.length) {
    const openStart = lower.indexOf('<script', offset);
    if (openStart < 0) {
      break;
    }

    const openEnd = html.indexOf('>', openStart);
    if (openEnd < 0) {
      break;
    }

    const closeStart = lower.indexOf('</script', openEnd + 1);
    if (closeStart < 0) {
      break;
    }

    const closeEnd = html.indexOf('>', closeStart);
    if (closeEnd < 0) {
      break;
    }

    scripts.push(html.slice(openEnd + 1, closeStart));
    offset = closeEnd + 1;
  }

  return scripts;
}

function extractInlineObject(
  html: string,
  variableName: string
): Record<string, Record<string, string> | string[]> {
  const marker = `const ${variableName} = `;
  const markerIndex = html.indexOf(marker);
  const objectStart = html.indexOf('{', markerIndex);
  let depth = 0;
  let quote: string | null = null;
  let escaped = false;

  expect(markerIndex, `${variableName} declaration`).toBeGreaterThanOrEqual(0);
  expect(objectStart, `${variableName} object`).toBeGreaterThanOrEqual(0);

  for (let index = objectStart; index < html.length; index += 1) {
    const character = html[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === quote) quote = null;
      continue;
    }
    if (character === "'" || character === '"' || character === '`') {
      quote = character;
      continue;
    }
    if (character === '{') depth += 1;
    else if (character === '}' && --depth === 0) {
      return vm.runInNewContext(`(${html.slice(objectStart, index + 1)})`);
    }
  }

  throw new Error(`Could not extract ${variableName}`);
}

it('uses theme colors for visited deletion notice links and keyboard focus', () => {
  expect(SETUP_WEB_UI_STYLE).toContain(
    '#delete-result .alert a,\n#delete-result .alert a:visited {\n  color: var(--primary);'
  );
  expect(SETUP_WEB_UI_STYLE).toContain(
    '#delete-result .alert a:focus-visible {\n  outline: 2px solid var(--primary);'
  );
});

describe('getHtmlTemplate', () => {
  it.each([true, false])(
    'sends a second deletion request only after R2 adoption confirmation: %s',
    async (confirmed) => {
      const html = getHtmlTemplate('token', false, 'en', en, SUPPORTED_LOCALES);
      const source = html.slice(
        html.indexOf('    async function requestEnvironmentDeletion('),
        html.indexOf('    async function confirmR2OwnershipAdoption(')
      );
      expect(source).toContain('adoptR2Ownership: true');
      const calls: Array<{ body: Record<string, unknown> }> = [];
      const candidates = [
        {
          name: '<bucket>',
          binding: 'PUBLIC_ASSETS',
          creationDate: '2026-08-31T00:00:00.000Z',
          ownershipId: '11111111-1111-4111-8111-111111111111',
        },
      ];
      const context = vm.createContext({
        api: async (_path: string, options: { body: Record<string, unknown> }) => {
          calls.push(options);
          return calls.length === 1
            ? { success: false, adoptionCandidates: candidates }
            : { success: true };
        },
        confirmR2OwnershipAdoption: async (rows: unknown) => {
          expect(rows).toEqual(candidates);
          return confirmed
            ? candidates.map(({ name, creationDate, ownershipId }) => ({
                name,
                creationDate,
                ownershipId,
              }))
            : null;
        },
      });
      vm.runInContext(source, context);
      const result = await vm.runInContext(
        "requestEnvironmentDeletion('test', { deleteR2: true })",
        context
      );
      expect(calls).toHaveLength(confirmed ? 2 : 1);
      expect(calls[0].body).toEqual({ deleteR2: true });
      if (confirmed)
        expect(calls[1].body).toEqual({
          deleteR2: true,
          adoptR2Ownership: true,
          confirmedR2Adoption: candidates.map(({ name, creationDate, ownershipId }) => ({
            name,
            creationDate,
            ownershipId,
          })),
        });
      else expect(result.adoptionCancelled).toBe(true);
    }
  );

  it('reopens the adoption dialog for changed candidates before resending confirmed identities', async () => {
    const html = getHtmlTemplate('token', false, 'en', en, SUPPORTED_LOCALES);
    const source = html.slice(
      html.indexOf('    async function requestEnvironmentDeletion('),
      html.indexOf('    async function confirmR2OwnershipAdoption(')
    );
    const original = {
      name: 'test-public-assets',
      creationDate: '2026-08-31T00:00:00.000Z',
      ownershipId: '11111111-1111-4111-8111-111111111111',
    };
    const replacement = {
      ...original,
      creationDate: '2026-09-01T00:00:00.000Z',
      ownershipId: '22222222-2222-4222-8222-222222222222',
    };
    const dialogs: unknown[] = [];
    const bodies: unknown[] = [];
    const context = vm.createContext({
      api: async (_path: string, options: { body: unknown }) => {
        bodies.push(options.body);
        if (bodies.length === 1) return { adoptionCandidates: [original] };
        if (bodies.length === 2)
          return { errorCode: 'r2_adoption_candidates_changed', adoptionCandidates: [replacement] };
        return { success: true };
      },
      confirmR2OwnershipAdoption: async (rows: unknown[]) => {
        dialogs.push(rows);
        return rows;
      },
    });
    vm.runInContext(source, context);
    expect(
      await vm.runInContext("requestEnvironmentDeletion('test', {deleteR2:true})", context)
    ).toEqual({ success: true });
    expect(dialogs).toEqual([[original], [replacement]]);
    expect(bodies).toEqual([
      { deleteR2: true },
      { deleteR2: true, adoptR2Ownership: true, confirmedR2Adoption: [original] },
      { deleteR2: true, adoptR2Ownership: true, confirmedR2Adoption: [replacement] },
    ]);
  });

  it.each(['ja', 'en'])(
    'returns only the identities displayed by the real adoption dialog: %s',
    async (locale) => {
      const html = getHtmlTemplate('token', false, 'en', en, SUPPORTED_LOCALES);
      const source = html.slice(
        html.indexOf('    async function confirmR2OwnershipAdoption('),
        html.indexOf('    async function initializeManageOnly(')
      );
      type Element = {
        tag: string;
        children: Element[];
        listeners: Record<string, () => void>;
        textContent: string;
        returnValue: string;
        append: (...children: Element[]) => void;
        appendChild: (child: Element) => void;
        addEventListener: (event: string, fn: () => void) => void;
        close: (value: string) => void;
        showModal: () => void;
        focus: () => void;
        remove: () => void;
        className: string;
      };
      const nodes: Element[] = [];
      const createElement = (tag: string): Element => {
        const node: Element = {
          tag,
          children: [],
          listeners: {},
          textContent: '',
          returnValue: '',
          className: '',
          append: (...children) => {
            node.children.push(...children);
          },
          appendChild: (child) => {
            node.children.push(child);
          },
          addEventListener: (event, fn) => {
            node.listeners[event] = fn;
          },
          close: (value) => {
            node.returnValue = value;
            node.listeners.close();
          },
          showModal: () => {},
          focus: () => {},
          remove: () => {},
        };
        nodes.push(node);
        return node;
      };
      const candidate = {
        name: 'test-public-assets',
        creationDate: '2026-08-31T00:00:00.000Z',
        ownershipId: '11111111-1111-4111-8111-111111111111',
        binding: 'PUBLIC_ASSETS',
        ownershipMarkerKey: 'marker',
      };
      const expected = {
        name: candidate.name,
        creationDate: candidate.creationDate,
        ownershipId: candidate.ownershipId,
      };
      const context = vm.createContext({
        _currentLocale: locale,
        document: { createElement, body: { appendChild: () => {} } },
        candidates: [candidate],
      });
      vm.runInContext(source, context);
      const result = vm.runInContext('confirmR2OwnershipAdoption(candidates)', context);
      expect(nodes.find((node) => node.tag === 'li')!.textContent).toContain(
        candidate.creationDate
      );
      candidate.creationDate = '2026-09-01T00:00:00.000Z';
      nodes.filter((node) => node.tag === 'button')[1].listeners.click();
      expect(await result).toEqual([expected]);
    }
  );

  it('does not ask for R2 adoption when another preflight blocks deletion', async () => {
    const html = getHtmlTemplate('token', false, 'en', en, SUPPORTED_LOCALES);
    const source = html.slice(
      html.indexOf('    async function requestEnvironmentDeletion('),
      html.indexOf('    async function confirmR2OwnershipAdoption(')
    );
    let dialogs = 0;
    let requests = 0;
    const context = vm.createContext({
      api: async () => {
        requests++;
        return {
          success: false,
          adoptionReady: false,
          adoptionCandidates: [{ name: 'test-public-assets' }],
          errors: ['DNS ownership mismatch'],
        };
      },
      confirmR2OwnershipAdoption: async () => {
        dialogs++;
        return null;
      },
    });
    vm.runInContext(source, context);
    const result = await vm.runInContext("requestEnvironmentDeletion('test',{})", context);
    expect(dialogs).toBe(0);
    expect(requests).toBe(1);
    expect(result.errors).toEqual(['DNS ownership mismatch']);
  });

  it.each(['unregistered', 'unknown', 'registered', 'request_failed'])(
    'shows administrator status and permits registration only when confirmed absent: %s',
    async (state) => {
      const html = getHtmlTemplate('session-token', false, 'en', en, SUPPORTED_LOCALES);
      const source = html.slice(
        html.indexOf('    async function checkAndShowAdminSetup('),
        html.indexOf('    // Helper to render resource list')
      );
      const element = () => {
        const classes = new Set<string>();
        return {
          className: 'hidden',
          textContent: '',
          disabled: false,
          classList: {
            add: (name: string) => classes.add(name),
            remove: (name: string) => classes.delete(name),
          },
          setAttribute: () => undefined,
          removeAttribute: () => undefined,
        };
      };
      const heading = element();
      const description = element();
      const section = {
        ...element(),
        querySelector: (name: string) => (name === 'p' ? description : heading),
      };
      const button = element();
      const result = element();
      const context = vm.createContext({
        selectedEnvForDetail: { env: 'test' },
        document: {
          getElementById: (id: string) =>
            id === 'admin-setup-section'
              ? section
              : id === 'btn-start-admin-setup'
                ? button
                : result,
        },
        t: (key: string) => key,
        console: { error: () => undefined },
        api: async () => {
          if (state === 'request_failed') throw new Error('Network unavailable');
          return {
            success: true,
            statusKnown: state !== 'unknown',
            adminSetupCompleted: state === 'registered',
          };
        },
      });
      vm.runInContext(source, context);
      await vm.runInContext("checkAndShowAdminSetup('namespace', 'test')", context);
      expect(section.className).not.toContain('hidden');
      expect(button.disabled).toBe(state !== 'unregistered');
      if (state === 'unknown' || state === 'request_failed') {
        expect(description.textContent).toBe('web.envDetail.adminStatusUnavailable');
      }
    }
  );

  it('retranslates visible prerequisite errors and preserves diagnostic details', () => {
    const html = getHtmlTemplate('session-token', false, 'en', en, SUPPORTED_LOCALES);
    const source = html.slice(
      html.indexOf('    function renderPrereqFailureMessage('),
      html.indexOf('    async function loadRuntimeContext(')
    );
    type Element = { textContent: string; children: Element[]; appendChild: (el: Element) => void };
    const element = (): Element => ({
      textContent: '',
      children: [],
      appendChild(el) {
        this.children.push(el);
      },
    });
    const content = element();
    let translations: Record<string, string> = ja;
    const context = vm.createContext({
      lastPrereqFailure: null,
      document: { getElementById: () => content, createElement: element },
      t: (key: string) => translations[key],
    });
    vm.runInContext(source, context);
    for (const [key, detail] of [
      ['web.error.notLoggedIn', 'wrangler login'],
      ['web.error.wranglerNotInstalled', 'npm install -g wrangler'],
      ['web.error.checkingPrereq', '<network failure>'],
    ]) {
      translations = ja;
      vm.runInContext(
        `renderPrereqFailureMessage(${JSON.stringify(key)}, ${JSON.stringify(detail)})`,
        context
      );
      for (const locale of [en, es, zhCN, zhTW, pt, fr, de, ko, ru, id, ja]) {
        translations = locale;
        vm.runInContext('renderPrereqFailureMessage()', context);
        const alert = content.children.at(-1)!;
        expect(alert.children[0].textContent).toBe(locale['web.status.error']);
        expect(alert.children[1].textContent).toBe(
          `${locale[key as keyof typeof locale]} ${detail}`
        );
      }
    }
    vm.runInContext("renderPrereqFailureMessage('')", context);
    const count = content.children.length;
    vm.runInContext('renderPrereqFailureMessage()', context);
    expect(content.children).toHaveLength(count);
    expect(content.textContent).toBe('');
    expect(html).toContain(
      'function refreshDynamicLocaleContent() {\n      renderPrereqFailureMessage();'
    );
  });

  it('keeps missing-subdomain rows separate from the block warning style', () => {
    const html = getHtmlTemplate('session-token', false, 'en', en, SUPPORTED_LOCALES);
    const source = html.slice(
      html.indexOf('    function createPrereqCheckLine('),
      html.indexOf('    function renderPrereqCheckRows(')
    );
    const context = vm.createContext({
      getPrereqUiCopy: () => ({ unknown: 'Not loaded' }),
      document: {
        createElement: () => ({ className: '', appendChild() {} }),
        createTextNode: (text: string) => text,
      },
    });
    vm.runInContext(source, context);
    const row = vm.runInContext(
      "createPrereqCheckLine(3, 'workers.dev', 'Fallback origin', '', 'warn')",
      context
    );
    expect(row.className.split(' ')).not.toContain('warn');
    expect(row.className.split(' ')).toContain('checkline');
    expect(SETUP_WEB_UI_STYLE).toContain('.checkline.check-warning .st');
  });

  it('checks the sign-in method: cf by default, a failure when cf cannot run, Wrangler as a choice', () => {
    const html = getHtmlTemplate('session-token', false, 'en', en, SUPPORTED_LOCALES);
    const source = html.slice(
      html.indexOf('    function cfPrereqCheck('),
      html.indexOf('    function renderPrereqCheckRows(')
    );
    const context = vm.createContext({ _currentLocale: 'en' });
    vm.runInContext(source, context);
    const check = (result: Record<string, unknown>) =>
      vm.runInContext(`cfPrereqCheck(${JSON.stringify(result)})`, context) as {
        status: string;
        detail: string;
        description: string;
      };
    const range = '^22.23.0 || ^24.22.0 || ^26.12.0';
    expect(
      check({ cloudflareCli: 'cf', cfInstalled: true, nodeVersion: '22.23.5', cfNodeRange: range })
    ).toMatchObject({ status: 'pass', detail: 'cf / Node.js 22.23.5' });
    const unsupported = check({
      cloudflareCli: 'cf',
      cfInstalled: false,
      nodeVersion: '24.11.1',
      cfNodeRange: range,
      cfBootstrapUnavailableReason: 'node_unsupported',
    });
    expect(unsupported).toMatchObject({ status: 'fail', detail: 'Node.js 24.11.1 not supported' });
    expect(unsupported.description).toContain(range);
    expect(unsupported.description).toContain('AUTHRIM_CLOUDFLARE_CLI=wrangler');
    expect(
      check({
        cloudflareCli: 'cf',
        cfInstalled: false,
        cfBootstrapUnavailableReason: 'cf_not_installed',
      })
    ).toMatchObject({ status: 'fail', detail: 'cf missing' });
    expect(check({ cloudflareCli: 'wrangler', cfInstalled: false })).toMatchObject({
      status: 'warn',
      detail: 'Wrangler',
    });
    // A failed sign-in method blocks the continue button and is the first row.
    expect(html).toContain("const baseOk = wranglerOk && authOk && cfCheck.status !== 'fail';");
    expect(html).toContain('createPrereqCheckLine(1, cfCheck.name');
  });

  const localeCases = [
    { locale: 'en', translations: en, expected: 'Choose How to Start' },
    { locale: 'ja', translations: ja, expected: '開始方法を選択' },
    { locale: 'zh-CN', translations: zhCN, expected: '选择开始方式' },
    { locale: 'zh-TW', translations: zhTW, expected: '選擇開始方式' },
    { locale: 'es', translations: es, expected: 'Elige cómo empezar' },
    { locale: 'pt', translations: pt, expected: 'Escolha como começar' },
    { locale: 'fr', translations: fr, expected: 'Choisir comment démarrer' },
    { locale: 'de', translations: de, expected: 'Startmethode wählen' },
    { locale: 'ko', translations: ko, expected: '시작 방법 선택' },
    { locale: 'ru', translations: ru, expected: 'Выберите способ начала' },
    { locale: 'id', translations: id, expected: 'Pilih cara memulai' },
  ] as const;

  it('renders start screen and step hero copy for every supported locale', () => {
    expect(localeCases.map((entry) => entry.locale).sort()).toEqual(
      SUPPORTED_LOCALES.map((entry) => entry.code).sort()
    );

    for (const { locale, translations, expected } of localeCases) {
      const html = getHtmlTemplate(
        'session-token',
        false,
        locale,
        translations as Record<string, string>,
        SUPPORTED_LOCALES
      );

      expect(html).toContain(`<html lang="${locale}">`);
      expect(html).toContain(expected);
      expect(html).toContain('const _setupUiCopy =');
      expect(html).toContain('function refreshSetupCopyElements()');
      expect(html).toContain('data-setup-copy="startNewTitle"');
    }
  });

  it('resolves every setup web UI translation key for every supported locale', () => {
    const keyPattern = /^[a-z][a-z0-9]*(\.[a-zA-Z0-9_-]+)+$/;
    const collectMatches = (html: string, regex: RegExp) => {
      const keys = new Set<string>();
      let match: RegExpExecArray | null;
      while ((match = regex.exec(html)) !== null) {
        if (keyPattern.test(match[1])) keys.add(match[1]);
      }
      return keys;
    };

    for (const { locale, translations } of localeCases) {
      const html = getHtmlTemplate(
        'session-token',
        false,
        locale,
        translations as Record<string, string>,
        SUPPORTED_LOCALES
      );
      const usedKeys = new Set<string>([
        ...collectMatches(html, /data-i18n="([^"]+)"/g),
        ...collectMatches(html, /data-i18n-placeholder="([^"]+)"/g),
        ...collectMatches(html, /data-i18n-title="([^"]+)"/g),
        ...collectMatches(html, /t\('([^']+)'/g),
      ]);
      const fallbackKeys = collectMatches(
        html,
        /['"]([a-z][a-z0-9]*(?:\.[a-zA-Z0-9_-]+)+)['"]\s*:/g
      );
      const missing = [...usedKeys].filter(
        (key) =>
          !(key in translations) &&
          !fallbackKeys.has(key) &&
          !key.startsWith('setup.step.') &&
          !key.startsWith('setup.start.')
      );

      expect(missing, `${locale} missing translations`).toEqual([]);
    }
  });

  it('localizes Control operation outcomes, R2 recovery, and progress copy', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'ja',
      ja as Record<string, string>,
      SUPPORTED_LOCALES
    );

    expect(CONTROL_OPERATION_RESULT_TRANSLATION_KEYS).toMatchObject({
      succeeded: 'web.control.operationSucceeded',
      awaiting_quarantine: 'web.control.operationAwaitingQuarantine',
      blocked: 'web.control.operationBlocked',
    });
    expect(Object.keys(CONTROL_OPERATION_RESULT_TRANSLATION_KEYS)).toEqual([
      'awaiting_migration',
      'awaiting_worker_bindings',
      'awaiting_smoke',
      'awaiting_quarantine',
      'retry_required',
      'lease_unavailable',
      'succeeded',
      'blocked',
    ]);
    expect(html).toContain('CONTROL_OPERATION_RESULT_TRANSLATION_KEYS[result.result?.state]');
    expect(html).toContain("t('web.envDetail.r2OwnershipRecoverySummary'");
    expect(html).toContain("t('web.envDetail.r2IdentityMismatchSummary'");
    expect(html).toContain("t('web.stage.state.' + state)");
    expect(html).toContain("t('web.status.resourceProgress'");
    expect(html).not.toContain("status.textContent = 'Running provisioning operation...'");
    expect(html).not.toContain("result.error || 'Could not create the Cloudflare token link.'");
  });

  it('provides explicit environment-management copy instead of English fallback', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'en',
      en as Record<string, string>,
      SUPPORTED_LOCALES
    );
    const base = extractInlineObject(html, 'envManagementCopyByLocale');
    const dynamic = extractInlineObject(html, 'envDynamicCopyByLocale');
    const rows = extractInlineObject(html, 'envManagementSupplementalRows') as Record<
      string,
      string[]
    >;
    const supplementalLocales = SUPPORTED_LOCALES.map(({ code }) => code).filter(
      (locale) => locale !== 'en' && locale !== 'ja'
    );
    const english = {
      ...(base.en as Record<string, string>),
      ...(dynamic.en as Record<string, string>),
    };

    for (const [localeIndex, locale] of supplementalLocales.entries()) {
      const baseLocale = (base[locale] ?? {}) as Record<string, string>;
      const dynamicLocale = (dynamic[locale] ?? {}) as Record<string, string>;
      const supplemental = Object.fromEntries(
        Object.entries(rows).map(([key, translations]) => {
          expect(translations, `${key} translations`).toHaveLength(supplementalLocales.length);
          expect(translations[localeIndex], `${locale} ${key}`).toBeTruthy();
          return [key, translations[localeIndex]];
        })
      );
      const keysRequiringExplicitTranslation = Object.keys(english).filter(
        (key) => !(key in baseLocale) && !(key in dynamicLocale)
      );

      expect(
        keysRequiringExplicitTranslation.filter((key) => !(key in supplemental)),
        `${locale} environment-management English fallbacks`
      ).toEqual([]);

      for (const key of keysRequiringExplicitTranslation) {
        const expectedPlaceholders = english[key].match(/{{[a-zA-Z0-9_-]+}}/g) ?? [];
        const actualPlaceholders = supplemental[key].match(/{{[a-zA-Z0-9_-]+}}/g) ?? [];
        expect(actualPlaceholders.sort(), `${locale} ${key} placeholders`).toEqual(
          expectedPlaceholders.sort()
        );
      }
    }
  });

  it('localizes setup-operation conflicts from their stable API error code', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'ja',
      ja as Record<string, string>,
      SUPPORTED_LOCALES
    );

    expect(html).toContain("result?.errorCode === 'setup_operation_in_progress'");
    expect(html).toContain("result.error = t('web.status.operationInProgress')");
    expect(html).toContain(".replaceAll('⚠️', t('web.status.warning'))");
  });

  it('explains a lost Setup server connection instead of showing the raw fetch error', async () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'ja',
      ja as Record<string, string>,
      SUPPORTED_LOCALES
    );
    const start = html.indexOf('async function api(endpoint');
    const end = html.indexOf('function apiErrorMessages', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);

    const run = async (fetchImpl: () => Promise<unknown>) => {
      const context = vm.createContext({
        SESSION_TOKEN: 'session-token',
        inFlightMutationRequests: 0,
        fetch: fetchImpl,
        t: (key: string) => key,
      });
      vm.runInContext(`${html.slice(start, end)}\nglobalThis.api = api;`, context);
      return (context as { api: (endpoint: string, options?: object) => Promise<unknown> }).api(
        '/email/configure',
        { method: 'POST', body: {} }
      );
    };

    // Safari reports a refused or reset connection as TypeError("Load failed").
    await expect(run(() => Promise.reject(new TypeError('Load failed')))).rejects.toThrow(
      'web.status.serverUnreachable'
    );
    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
    await expect(run(() => Promise.reject(abort))).rejects.toThrow('aborted');
    await expect(
      run(() => Promise.resolve({ json: async () => ({ success: true }) }))
    ).resolves.toEqual({ success: true });
    expect(en['web.status.serverUnreachable']).toContain('Setup server');
    expect(ja['web.status.serverUnreachable']).toContain('Setup サーバー');
  });

  it('renders the Cloudflare stage list from the plan the server sent', () => {
    const harness = stageListHarness(ja as Record<string, string>);
    const plan = {
      operation: 'provision',
      runId: 3,
      stages: [
        { id: 'keys', state: 'done' },
        { id: 'preflight', state: 'done' },
        { id: 'd1', state: 'running', count: 6 },
        { id: 'kv', state: 'todo', count: 9 },
        { id: 'queues', state: 'skipped' },
        { id: 'r2', state: 'todo', count: 6 },
        { id: 'workerConfig', state: 'todo' },
      ],
    };
    harness.render('provision', plan);
    const list = harness.get('provision-stages');
    // Exactly the server's rows, numbered, with their names and states.
    expect(list.children.map((row) => row.attributes.get('data-stage'))).toEqual(
      plan.stages.map((stage) => stage.id)
    );
    expect(list.children.map((row) => row.children[0]?.textContent)).toEqual([
      '01',
      '02',
      '03',
      '04',
      '05',
      '06',
      '07',
    ]);
    const row = (id: string) =>
      list.children.find((item) => item.attributes.get('data-stage') === id);
    expect(row('d1')?.children[1]?.textContent).toBe('D1データベース（6）');
    expect(row('queues')?.children[1]?.textContent).toBe('キュー');
    expect(row('d1')?.className).toBe('stage-row running');
    expect(row('d1')?.children[2]?.children[1]?.textContent).toBe('実行中');
    expect(row('queues')?.className).toBe('stage-row skipped');
    expect(row('queues')?.children[2]?.children[0]?.textContent).toBe('–');
    expect(row('queues')?.children[2]?.children[1]?.textContent).toBe('スキップ');
    expect(row('kv')?.children[2]?.children[1]?.textContent).toBe('未実行');
    expect(harness.get('provision-stage-live').textContent).toBe('');

    // Updated in place; only the stage that changed is announced, a failure included.
    const firstRow = list.children[0];
    harness.render('provision', {
      ...plan,
      stages: plan.stages.map((stage) =>
        stage.id === 'd1' ? { ...stage, state: 'failed' } : stage
      ),
    });
    expect(list.children[0]).toBe(firstRow);
    expect(row('d1')?.className).toBe('stage-row failed');
    expect(row('d1')?.children[2]?.children[0]?.textContent).toBe('✕');
    expect(harness.get('provision-stage-live').textContent).toBe('D1データベース（6）: 失敗');

    // A deployment list uses the deployment names; a waiting stage shows as waiting.
    harness.render('deploy', {
      operation: 'deploy',
      runId: 4,
      stages: [
        { id: 'prepare', state: 'done' },
        { id: 'build', state: 'done' },
        { id: 'dns', state: 'waiting' },
        { id: 'workers', state: 'todo', count: 14 },
      ],
    });
    const deploy = harness.get('deploy-stages');
    expect(deploy.children.map((item) => item.children[1]?.textContent)).toEqual([
      'デプロイの準備',
      'パッケージのビルド',
      'ワイルドカードDNS',
      'APIのデプロイ（14）',
    ]);
    expect(deploy.children[2]?.children[2]?.children[1]?.textContent).toBe('待機中');
  });

  it('shows only the stage list of the run it started, and redraws it for a new locale', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'en',
      en as Record<string, string>,
      SUPPORTED_LOCALES
    );
    const glue = html.match(
      /const cloudflareStageRuns = \{[\s\S]*?(?=\n\s{4}function updateProgressBarVisual)/u
    )?.[0];
    expect(glue).toBeTruthy();
    const rendered: Array<[string, unknown, unknown]> = [];
    let nextToken = 0;
    const context = vm.createContext({
      renderServerStageList: (prefix: string, snapshot: unknown, rebuild?: unknown) =>
        rendered.push([prefix, snapshot, rebuild]),
      document: { getElementById: () => null },
      crypto: { randomUUID: () => `token-${++nextToken}` },
    });
    vm.runInContext(
      `${glue}\nglobalThis.glue = { begin: beginCloudflareStageRun, show: showCloudflareStageList, refresh: refreshCloudflareStageLists, clear: clearCloudflareStageList };`,
      context
    );
    const glueApi = (
      context as {
        glue: {
          begin: (prefix: string) => string;
          show: (prefix: string, statusResult: unknown) => void;
          refresh: () => void;
          clear: (prefix: string) => void;
        };
      }
    ).glue;
    const list = (runId: number, token: string | null, state = 'running') => ({
      operation: 'provision',
      runId,
      token,
      outcome: state === 'running' ? 'running' : state === 'failed' ? 'failed' : 'done',
      stages: [{ id: 'd1', state }],
    });
    const token = glueApi.begin('provision');
    expect(token).toBe('token-1');
    // Before a run starts, no list is shown at all.
    glueApi.show('deploy', { status: 'deploying', stageProgress: list(1, 'token-1') });
    // Another run's list (an earlier run, another tab, the run the lock refused this one for)
    // and another operation's list are ignored, whatever their runId.
    glueApi.show('provision', { status: 'provisioning', stageProgress: list(9, 'other-tab') });
    glueApi.show('provision', { status: 'provisioning', stageProgress: list(9, null) });
    glueApi.show('provision', {
      status: 'provisioning',
      stageProgress: { ...list(9, token), operation: 'deploy' },
    });
    glueApi.show('provision', { status: 'provisioning', stageProgress: null });
    glueApi.show('provision', null);
    expect(rendered).toEqual([]);

    // The shared status may still be the previous run's ('complete'): the run's own outcome
    // decides, so the run is not ended and later updates still apply.
    const starting = { ...list(8, token), stages: [{ id: 'preflight', state: 'running' }] };
    glueApi.show('provision', { status: 'complete', stageProgress: starting });
    expect(rendered).toEqual([['provision', starting, undefined]]);
    const running = list(8, token);
    glueApi.show('provision', { status: 'complete', stageProgress: running });
    expect(rendered).toEqual([
      ['provision', starting, undefined],
      ['provision', running, undefined],
    ]);
    rendered.splice(0, 1);
    // The run ended; a status read sent before that and answered late does not undo it.
    const failed = list(8, token, 'failed');
    glueApi.show('provision', { status: 'error', stageProgress: failed });
    glueApi.show('provision', { status: 'provisioning', stageProgress: running });
    expect(rendered.at(-1)).toEqual(['provision', failed, undefined]);
    expect(rendered).toHaveLength(2);
    // A list older than the one shown is never applied.
    glueApi.show('provision', { status: 'error', stageProgress: list(7, token, 'done') });
    expect(rendered).toHaveLength(2);

    // A locale change rebuilds the shown list (names are translated on build).
    glueApi.refresh();
    expect(rendered.at(-1)).toEqual(['provision', failed, true]);
    glueApi.clear('provision');
    glueApi.refresh();
    expect(rendered).toHaveLength(3);
    // A new run has a new token: the previous run's list is not shown for it.
    expect(glueApi.begin('provision')).toBe('token-2');
    glueApi.show('provision', { status: 'error', stageProgress: failed });
    expect(rendered).toHaveLength(3);

    // Wiring: each run sends its token, polls the server list and reads it once more at the end.
    expect(
      html.match(/const stageRunToken = beginCloudflareStageRun\('(provision|deploy)'\);/gu)
    ).toHaveLength(2);
    expect(html.match(/^\s+stageRunToken,$/gmu)).toHaveLength(2);
    expect(html).not.toContain('readStageRunId');
    expect(html).toContain("showCloudflareStageList('provision', statusResult)");
    expect(html).toContain("showCloudflareStageList('deploy', statusResult)");
    expect(html).toContain('showProvisionStages(statusResult);');
    expect(html).toContain('showDeployStages(statusResult);');
    expect(html).toContain('showDeployStages(finalStatus);');
    expect(html.match(/showProvisionStages\(await api\('\/deploy\/status'\)/gu)).toHaveLength(2);
    expect(html).toContain('refreshCloudflareStageLists();');
    // The old per-step progress displays are gone.
    expect(html).not.toContain('id="provision-spinner"');
    expect(html).not.toContain('id="provision-percent"');
    expect(html).not.toContain('function createProvisionProgressTracker');
    expect(html).not.toContain('function renderDeploymentSnapshot');
    expect(html).not.toContain('id="deploy-phase-rail"');
  });

  it('stops the deletion spinner when there was nothing to delete or the deletion failed', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'ja',
      ja as Record<string, string>,
      SUPPORTED_LOCALES
    );
    const source = html.match(
      /function updateProgressBarVisual[\s\S]*?(?=\n\s{4}\/\/ Progress UI update helper)/u
    )?.[0];
    expect(source).toBeTruthy();
    const elements = new Map<string, Record<string, unknown>>();
    const element = (id: string) => {
      if (!elements.has(id))
        elements.set(id, {
          style: { display: 'block', width: '0%' },
          textContent: '',
          classList: { toggle: () => undefined },
          closest: () => null,
        });
      return elements.get(id)!;
    };
    const context = vm.createContext({
      document: { getElementById: element },
    });
    vm.runInContext(
      `${source}\nglobalThis.api = { finish: finishProgressUI, fail: markProgressBarError };`,
      context
    );
    const api = (context as { api: { finish: (p: string) => void; fail: (p: string) => void } })
      .api;

    // 0/0 is what a deletion with nothing left to remove reports.
    api.finish('delete');
    expect((element('delete-spinner').style as { display: string }).display).toBe('none');
    expect(element('delete-percent').textContent).toBe('100');

    (element('delete-spinner').style as { display: string }).display = 'block';
    api.fail('delete');
    expect((element('delete-spinner').style as { display: string }).display).toBe('none');

    // Other operations keep their own spinner handling.
    api.finish('deploy');
    expect((element('deploy-spinner').style as { display: string }).display).toBe('block');

    // The last resource finishing does not end a deletion: the spinner keeps going until the
    // POST response, and a late poll response cannot repaint a finished run.
    const progressSource = html.match(
      /function updateProgressUI\(prefix[\s\S]*?(?=\n\s{4}\/\/ Parse progress message)/u
    )?.[0];
    expect(progressSource).toBeTruthy();
    const spinnerEl = { style: { display: 'block' } };
    const progressContext = vm.createContext({
      document: {
        getElementById: (id: string) => (id === 'delete-spinner' ? spinnerEl : null),
      },
      t: (key: string) => key,
      updateProgressBarVisual: () => undefined,
    });
    vm.runInContext(`${progressSource}\nglobalThis.update = updateProgressUI;`, progressContext);
    (progressContext as { update: (...args: unknown[]) => void }).update('delete', 1, 1);
    expect(spinnerEl.style.display).toBe('block');
    expect(html).toContain('if (deleteRunFinished) return;');
    expect(html.match(/deleteRunFinished = true;/gu)).toHaveLength(2);

    // Both success branches settle the bar after the final update.
    expect(html.match(/finishProgressUI\('delete'\);/gu)).toHaveLength(2);
  });

  it('shows retryable deletion inventory errors without an empty error alert', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'ja',
      ja as Record<string, string>,
      SUPPORTED_LOCALES
    );

    expect(html).toContain("result?.errorCode === 'environment_inventory_unavailable'");
    expect(html).toContain("result.error = t('web.delete.inventoryUnavailable')");
    expect(html).toContain('function apiErrorMessages(result)');
    expect(html).toContain("summary !== messages.join(', ')");
    expect(html).toContain("messages.length > 0 ? messages : [t('web.status.unknownError')]");
    expect(html).not.toContain("(deleteResult.errors || []).join(', ')");
  });

  it('distinguishes final environment cleanup from a successful partial deletion', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'ja',
      ja as Record<string, string>,
      SUPPORTED_LOCALES
    );

    expect(html).toContain('deleteResult.environmentDeleted === true');
    expect(html).toContain("'web.delete.success' : 'web.delete.partialSuccess'");
    expect(html).toContain('環境と残りのローカル状態は保持されています。');
  });

  it('finishes an empty environment without making unobserved legacy Pages inventory strict', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'ja',
      ja as Record<string, string>,
      SUPPORTED_LOCALES
    );

    for (const resourceType of ['queues', 'r2']) {
      expect(html).toContain(`document.getElementById('delete-${resourceType}').checked = true;`);
    }
    expect(html).toContain(
      "document.getElementById('delete-pages').checked = (env.pages || []).length > 0;"
    );
    expect(html).toContain('finalizeEnvironment: true,');
    expect(html).not.toContain(
      "document.getElementById('delete-queues').checked = env.queues.length > 0;"
    );
    expect(html).not.toContain("document.getElementById('delete-r2').checked = env.r2.length > 0;");
  });

  it('renders R2 and DNS deletion manual actions independently with dashboard links', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'ja',
      ja as Record<string, string>,
      SUPPORTED_LOCALES
    );

    expect(html).toContain('function appendManualR2CleanupNotice(parent, targets)');
    expect(html).toContain('function appendManualDnsCleanupNotice(parent, issues)');
    expect(html).toContain('function appendManualControlTokenCleanupNotice(parent, targets)');
    expect(html).toContain(
      "item.textContent = t('web.delete.manualControlTokenId', { tokenId: String(tokenId) });"
    );
    expect(html).toContain('if (manualR2Targets.length > 0)');
    expect(html).toContain('if (manualDnsIssues.length > 0)');
    expect(html).toContain('const environmentDeleted = deleteResult.environmentDeleted === true;');
    expect(html).toContain(
      "t(environmentDeleted ? 'web.delete.complete' : 'web.delete.manualActionRequired')"
    );
    expect(html).toContain("backLabel.textContent = t('web.env.backToList')");
    expect(html).toContain('appendManualR2CleanupNotice(result, manualR2Targets)');
    expect(html).toContain('appendManualDnsCleanupNotice(result, manualDnsIssues)');
    expect(html).toContain(
      'appendManualControlTokenCleanupNotice(result, manualControlTokenTargets)'
    );
    expect(html).toContain('if (environmentDeleted) {');
    expect(html).toContain('await loadEnvironments();');
    expect(html).toContain('if (target.dashboardUrl)');
    expect(html).toContain('link.href = target.dashboardUrl');
    expect(html).toContain("t('web.deploy.openCloudflareDns')");
    expect(html).toContain("'https://dash.cloudflare.com/'");
  });

  it('reports key replacement only after guarded generation succeeds', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'ja',
      ja as Record<string, string>,
      SUPPORTED_LOCALES
    );

    expect(html).toContain('keyResult.reusedExistingKeys === true');
    expect(html).toContain('Existing environment keys reused');
    expect(html).not.toContain("output.textContent += '   Existing keys will be overwritten.");
  });

  it('shows one description and one example for each user ID format', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'en',
      en as Record<string, string>,
      SUPPORTED_LOCALES
    );

    expect(html).toContain('data-i18n="userId.nanoidDesc"');
    expect(html).toContain('data-i18n="userId.uuidDesc"');
    expect(html).toContain('V1StGXR8_Z5jdHi6B-myT');
    expect(html).toContain('550e8400-e29b-41d4-a716-446655440000');
    expect(html).toContain('id="user-id-format-description"');
    expect(html).toContain('id="user-id-format-example-value"');
    expect(html).toContain("descriptionKey = selected === 'uuid'");
  });

  it('embeds multilingual API domain copy for dynamic tenant URL hints', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'ja',
      en as Record<string, string>,
      SUPPORTED_LOCALES
    );

    expect(html).toContain('<html lang="ja">');
    expect(html).toContain('最初のテナントID');
    expect(html).toContain('テナントID');
    expect(html).toContain(
      'テナント識別子です。1〜63文字で、先頭は小文字の英字、使用できるのは小文字英字・数字・ハイフンです。URLに使わない場合でも内部設定に使います。'
    );
    expect(html).toContain('テナントURLの見え方');
    expect(html).toContain('ID des ersten Tenants');
    expect(html).toContain("copyByLocale[locale.split('-')[0]]");
    expect(html).toContain('copyByLocale.en');
  });

  it('renders the tenant ID input editable by default', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'en',
      en as Record<string, string>,
      SUPPORTED_LOCALES
    );

    expect(html).toContain(
      '<input class="f-input" type="text" id="tenant-name" placeholder="default" value="default"'
    );
    expect(html).toContain(
      '<button type="button" id="tenant-name-random" class="btn btn-ghost sm" data-i18n="web.domain.generateRandom">Generate Random</button>'
    );
    expect(html).toContain('function generateRandomTenantIdInBrowser()');
    expect(html).toContain('start with a lowercase letter');
    expect(html).toContain('1-63 characters');
    expect(html).not.toContain(
      '<input class="f-input" type="text" id="tenant-name" placeholder="default" value="default" disabled readonly'
    );
  });

  it('embeds browser-safe domain helpers without dev-transform helpers', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'en',
      en as Record<string, string>,
      SUPPORTED_LOCALES
    );

    expect(html).toContain('function isValidCustomDomain(domain)');
    expect(html).toContain('function validateSetupDomainInputs(input)');
    expect(html).toContain('function computeApiDomainUiState(input)');
    expect(html).not.toContain('__name');
  });

  it('emits syntactically valid inline browser scripts', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'en',
      en as Record<string, string>,
      SUPPORTED_LOCALES
    );
    const scripts = extractInlineScripts(html);

    expect(scripts.length).toBeGreaterThan(0);
    scripts.forEach((script, index) => {
      expect(() => new vm.Script(script, { filename: `setup-inline-${index}.js` })).not.toThrow();
    });
  });

  it('renders deletion progress from structured resource counts without irreversible footer copy', () => {
    const html = getHtmlTemplate(
      'session-token',
      true,
      'ja',
      ja as Record<string, string>,
      SUPPORTED_LOCALES
    );

    expect(html).toContain('data-i18n="web.delete.resourcesLabel">resources</span>');
    expect(html).not.toContain('web.delete.resourcesIrreversible');
    expect(html).not.toContain('リソース - 戻すことはできません');
    expect(html).not.toContain('This action is irreversible');
    expect(html).not.toMatch(/cannot be undone|取り消せません|irreversible/iu);
    expect(en['web.delete.warning']).not.toMatch(/irreversible|cannot be undone/iu);
    expect(ja['web.delete.warning']).not.toMatch(/取り消せません|元に戻せません/iu);
    expect(html).toContain("statusResult.operationProgress?.operation === 'delete'");
    expect(html).toContain("progressBar.classList.toggle('indeterminate', indeterminate)");
    expect(SETUP_WEB_UI_STYLE).toContain('.setup-progress-fill.indeterminate');
    expect(SETUP_WEB_UI_STYLE).toContain('@keyframes delete-progress-indeterminate');
  });

  it('uses the shared solid progress treatment in light and dark themes', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'en',
      en as Record<string, string>,
      SUPPORTED_LOCALES
    );

    // Provisioning and deployment show a stage list instead of a bar.
    for (const progressBarId of ['delete-progress-bar', 'release-update-progress-bar']) {
      expect(html).toMatch(
        new RegExp(`id="${progressBarId}"[^>]*class="[^"]*setup-progress-fill`, 'u')
      );
    }
    expect(html.match(/class="[^"]*setup-progress-track[^"]*"/gu)).toHaveLength(2);
    expect(html).toContain('function updateProgressBarVisual(');
    expect(html).toContain("progressBar.classList.toggle('is-complete', status === 'complete')");
    expect(html).toContain("progressBar.classList.toggle('is-error', status === 'error')");
    expect(html).toContain("markProgressBarError('delete')");

    expect(SETUP_WEB_UI_STYLE).toContain('--progress-fill: #9a7b36;');
    expect(SETUP_WEB_UI_STYLE).toContain('--progress-fill: #c9a86a;');
    expect(SETUP_WEB_UI_STYLE).toContain('.setup-progress-fill::after');
    expect(SETUP_WEB_UI_STYLE).toContain('background: var(--progress-head);');
    expect(SETUP_WEB_UI_STYLE).toContain('.setup-progress-fill.is-complete');
    expect(SETUP_WEB_UI_STYLE).toContain('.setup-progress-fill.is-error');
    expect(SETUP_WEB_UI_STYLE).toContain('@media (prefers-reduced-motion: reduce) {');
    expect(SETUP_WEB_UI_STYLE).not.toContain('repeating-linear-gradient');
  });

  it('offers in-place initial deployment recovery after a failed deploy request', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'en',
      en as Record<string, string>,
      SUPPORTED_LOCALES
    );

    expect(html).toContain(
      "recoveryStatus = await api('/deploy/recovery/' + encodeURIComponent(config.env))"
    );
    expect(html).toContain("btn.textContent = t('web.envDetail.initialDeployRecoveryAction')");
    expect(html).toContain('describeInitialDeploymentRecovery(recoveryStatus)');
    expect(html).toContain("result?.status === 'recreate_required'");
    expect(html).toContain("result.reasonCode === 'initial_manifest_changed'");
    expect(html).toContain('Delete this incomplete environment and create it again.');
    expect(html).toContain(
      "document.getElementById('btn-resume-initial-deploy')?.classList.add('hidden')"
    );
    expect(html).toContain('class="inline-action-spinner hidden"');
    expect(html).toContain("spinner?.classList.remove('hidden')");
    expect(html).toContain("button.setAttribute('aria-busy', 'true')");
    expect(html).toContain('const envName = selectedEnvForDetail?.env || config?.env');
    expect(html).toContain("'/deploy/recovery/' + encodeURIComponent(envName)");
    expect(html).toContain('recoveryStatus.requiresWorkerOwnershipRecovery === true');
    expect(html).toContain('resumeWorkerOwnershipRecovery ? { recoverWorkerOwnership: true } : {}');
    expect(html).toContain("'/config?env=' + encodeURIComponent(envName)");
    expect(html).toContain('recoveryStatus.requiresBootstrapToken !== true');
    expect(html).toContain('!resumeControlBootstrapReady');
  });

  it('does not label endpoint URLs as verified before initial deployment verification completes', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'ja',
      ja as Record<string, string>,
      SUPPORTED_LOCALES
    );

    expect(html).toContain('id="detail-url-deployment-status"');
    expect(html).toContain("status.textContent = t('web.envDetail.deploymentChecking')");
    expect(html).toContain("result.status === 'complete'");
    expect(html).toContain('result.completedSteps?.verificationComplete === true');
    expect(html).toContain("status.textContent = t('web.envDetail.deploymentIncomplete')");
    expect(html).toContain("status.dataset.state = 'incomplete'");
    expect(html).toContain("status.textContent = t('web.envDetail.deploymentStatusUnknown')");
    expect(html).toContain('デプロイ未完了');
    expect(html).not.toContain('<em data-i18n="web.envDetail.verified">verified ✓</em>');
  });

  it('restores credential prerequisites when a DNS preflight pauses deployment', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'en',
      en as Record<string, string>,
      SUPPORTED_LOCALES
    );

    expect(html).toContain(
      "restoreSetupProgressPreludes([\n            'control-token-bootstrap-row',\n            'deploy-manual-wildcard-warning'"
    );
    expect(html).toContain('DNS validation happens before Control token consumption.');
  });

  it('renders the Classic setup chrome from the extracted stylesheet', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'en',
      en as Record<string, string>,
      SUPPORTED_LOCALES
    );

    expect(html).not.toContain('<style></style>');
    expect(html).not.toContain('fonts.googleapis.com');
    expect(html).not.toContain('fonts.gstatic.com');
    expect(html).toContain('Public Sans');
    expect(html).toContain('Spline Sans Mono');
    expect(html).toContain('class="setup-masthead"');
    expect(html).toContain('class="setup-wordmark">Authrim<sup>SETUP</sup>');
    expect(html).toContain('class="setup-hero setup-enter"');
    expect(html).toContain('id="section-platform" class="setup-start-section setup-section-enter"');
    expect(html).toContain('id="section-prerequisites" class="setup-prereq-section hidden"');
    expect(html).toContain('function replaySetupEntrance(section)');
    expect(html).toContain("hero.classList.add('setup-enter')");
    expect(html).toContain("section.classList.add('setup-section-enter')");
    expect(html).toContain('id="setup-hero-number"');
    expect(html).toContain('data-label="Prepare"');
    expect(html).toContain('data-label="Complete"');
    expect(html).toContain('id="step-9"');
    expect(html).toContain('for (let i = 1; i <= 9; i++)');
    expect(html).toContain("el.className = 'step ' + (i < step ? 'step-complete'");
    expect(html).toContain('class="modepanel primary" id="menu-new-setup"');
    expect(html).toContain('class="modepanel" id="menu-load-config"');
    expect(html).not.toContain('class="modepanel selected" id="menu-load-config"');
    expect(html).not.toContain('Continue after the checks pass');
    expect(html).not.toContain('Preparation is complete');
    expect(html).not.toContain('Check complete');
    expect(html).not.toContain('wrangler login and re-check');
    expect(html).not.toContain('API Token Permissions');
    expect(html).not.toContain('APIトークン権限');
    expect(html).not.toContain('prereq-capability-checks');
    expect(html).not.toContain('Workers Scripts:Edit');
    expect(html).not.toContain('D1:Edit');
    expect(html).not.toContain('Zone DNS:Edit');
    expect(html).not.toContain('saved locally');
    expect(html).toContain('placeholder="prod, main, tokyo, acme-dev"');
    expect(html).not.toContain('value="prod" data-i18n-placeholder="web.form.envNamePlaceholder"');
    expect(html).not.toContain("document.getElementById('env').value = 'prod'");
    expect(html).not.toContain('class="mp-num">02 — A</span>');
    expect(html).not.toContain('class="mp-num">02 — B</span>');
    expect(html).not.toContain('class="mp-num">02 — C</span>');
    expect(html).toContain('<span class="st"></span>');
    expect(html).toContain("status.textContent = '';");
    expect(html).not.toContain('status.textContent = isSelected');
    expect(html).not.toContain('Detected environments');
    expect(html).not.toContain('last scan');
    expect(html).not.toContain('setup-runtime-meta');
    expect(html).not.toContain('setup-auth-status');
    expect(html).not.toContain('root-level');
    expect(html).not.toContain('both supported');
    expect(html).not.toContain('Progress</td>');
    expect(html).not.toContain("components.saml ? 'SAML'");
    expect(html).toContain('confirmLoadedConfigEnvironmentConflict');
    expect(html).toContain('function formatEnvironmentExistsAlert(envName, existingEnv)');
    expect(html).toContain("t('env.alreadyExists', { env: envName })");
    expect(html).toContain('別の名前を選択するか、「環境を管理する」から先に削除してください。');
    expect(html).not.toContain(
      'Please choose a different name or use "Manage Environments" to delete it first.'
    );
    expect(html).toContain("spinner.className = 'check-spinner'");
    expect(html).toContain('updateEnvCardIssuerFromConfig');
    expect(html).toContain('resolveEnvDetailIssuerUrl(env, configResponse.config)');
    expect(html).toContain('getEnvironmentModePreview(env, configResponse.config)');
    expect(html).toContain("'e-kv-mode'");
    expect(html).toContain('getEnvironmentModePreview(env, config)');
    expect(html).not.toContain('const hasLogin = (env.workers || [])');
    expect(html).toContain('class="env-loading-indicator"');
    expect(html).toContain("row.className = 'e-kv e-kv-issuer'");
    expect(html).not.toContain("className = 'e-st");
    expect(html).not.toContain('admin-badge');
    expect(html).toContain('if (response.adminSetupCompleted) {');
    expect(html).toContain('if (response.statusKnown === false) {');
    expect(html).toContain("'?env=' + encodeURIComponent(envName)");
    expect(html).toContain("section.className = 'alert ok';");
    expect(html).toContain("heading.setAttribute('data-i18n', 'web.env.adminConfigured');");
    expect(html).toContain("description.classList.add('hidden');");
    expect(html).not.toContain('If every administrator is locked out');
    expect(html).not.toContain('管理者が全員ロックアウト');
    expect(html).toContain('class="setup-recap"');
    expect(html).toContain('data-i18n="web.common.setupTool">Setup Tool</span> v0.5.2');
    expect(html).not.toContain('Mock list');
    expect(html).not.toContain('v0.9.4');
    expect(html).not.toContain('4分12秒で完了');
    expect(html).not.toContain('completed in 4m');
    expect(html).not.toContain('構成は authrim-config.json に記録済みです。');
    expect(html).not.toContain('Configuration was recorded in authrim-config.json.');
    expect(html).not.toContain('14 Worker・3 D1・9 KVのデプロイがすべてエラーなしで完了しました。');
    expect(html).not.toContain(
      '14 Workers, 3 D1 databases, and 9 KV namespaces completed without errors.'
    );
    expect(html).not.toContain('管理者をパスキーで登録');
    expect(html).not.toContain('OAuthクライアントを作成');
    expect(html).not.toContain('アプリにOIDCを設定');
    expect(html).not.toContain('適合性テストを実行');
    expect(html).not.toContain('Register the administrator with a passkey');
    expect(html).not.toContain('Create an OAuth client');
    expect(html).not.toContain('Configure OIDC in your app');
    expect(html).not.toContain('Run conformance tests');
    expect(html).toContain('function getCompleteHeroAside()');
    expect(html).toContain("const workerLabel = t('web.envDetail.workers');");
    expect(html).toContain("const completeLabel = t('web.status.complete')");
    expect(html).toContain('const hasDeploySummary = hasApiSummary || hasUiSummary;');
    expect(html).toContain('const success = hasDeploySummary ? apiSuccess + uiSuccess : 0;');
    expect(html).toContain('if (!workers.hasDeploySummary) {');
    expect(html).not.toContain('<div class="mode-icon">🆕</div>');
    expect(html).not.toContain('<div class="mode-icon">📂</div>');
    expect(html).not.toContain('<div class="mode-icon">⚙️</div>');
    expect(html).toContain('function runThemeTransition(newTheme)');
    expect(html).toContain('window.requestAnimationFrame(applyTheme)');
    expect(html).toContain('themeTransitionCleanupTimer = window.setTimeout');
    expect(html).toContain('class="twocol ui-update-grid"');
    expect(html).toContain('id="env-release-update"');
    expect(html).toContain('id="btn-start-release-update"');
    expect(html).toContain('id="btn-start-database-only-update"');
    expect(html).toContain('startReleaseUpdate(true)');
    expect(html).toContain('response.inProgress === true');
    expect(html).toContain("api('/update/release'");
    expect(html).toContain('loadReleaseUpdateStatus(env.env)');
    expect(html).toContain('class="bigtable ui-update-card"');
    expect(html).toContain('id="full-environment-deploy-card"');
    expect(html).toContain('id="btn-deploy-full-environment"');
    expect(html).toContain('id="full-environment-deploy-progress"');
    expect(html).toContain('onlyChanged: false');
    expect(html).toContain("'/deploy/component/' + encodeURIComponent(componentName)");
    expect(html).toContain('getFullDeployUiComponents');
    expect(html).toContain("'theme-transition-to-dark'");
    expect(html).toContain("'theme-transition-to-light'");
    expect(SETUP_WEB_UI_STYLE).toContain('--paper: #f9f8f3');
    expect(SETUP_WEB_UI_STYLE).toContain('--fill-strong: #234168');
    expect(SETUP_WEB_UI_STYLE).toContain('@keyframes authrim-rise');
    expect(SETUP_WEB_UI_STYLE).toContain('@keyframes authrim-dusk');
    expect(SETUP_WEB_UI_STYLE).toContain('@keyframes authrim-dawn');
    expect(SETUP_WEB_UI_STYLE).toContain('html.theme-transitioning::after');
    expect(SETUP_WEB_UI_STYLE).toContain('html.theme-transitioning *');
    expect(SETUP_WEB_UI_STYLE).toContain('transition-duration: 1800ms !important;');
    expect(SETUP_WEB_UI_STYLE).not.toContain('html.theme-transitioning .setup-wordmark');
    expect(SETUP_WEB_UI_STYLE).not.toContain('html.theme-transitioning .setup-hero-title');
    expect(SETUP_WEB_UI_STYLE).not.toContain('radial-gradient(circle at 18% 12%');
    expect(SETUP_WEB_UI_STYLE).toContain('.setup-hero.setup-enter .setup-hero-number');
    expect(SETUP_WEB_UI_STYLE).toContain('body.env-management-mode .setup-hero-number');
    expect(SETUP_WEB_UI_STYLE).toContain('.env-management-surface .tabpane.env-tab-enter');
    expect(SETUP_WEB_UI_STYLE).toContain('.env-full-deploy-card');
    expect(SETUP_WEB_UI_STYLE).toContain('.release-update-card');
    expect(SETUP_WEB_UI_STYLE).toContain('.env-release-badge');
    expect(SETUP_WEB_UI_STYLE).toContain(
      '.env-management-surface #env-control-automatic-provisioning:not(.hidden)'
    );
    expect(SETUP_WEB_UI_STYLE).toContain('.setup-section-enter .row');
    expect(SETUP_WEB_UI_STYLE).toContain('.setup-section-enter .modepanel:nth-child(3)');
    expect(SETUP_WEB_UI_STYLE).toContain('.setup-masthead');
    expect(SETUP_WEB_UI_STYLE).toContain('.setup-hero');
    expect(SETUP_WEB_UI_STYLE).toContain('.rowlabel .idx');
    expect(SETUP_WEB_UI_STYLE).toContain('.domain-row .domain-default');
    expect(SETUP_WEB_UI_STYLE).toContain('.fieldset.domain-row');
    expect(SETUP_WEB_UI_STYLE).toContain('#tenant-url-examples td');
    expect(SETUP_WEB_UI_STYLE).toContain('overflow-wrap: anywhere');
    expect(SETUP_WEB_UI_STYLE).toContain('.inline-input-row .f-input');
    expect(SETUP_WEB_UI_STYLE).toContain('[data-theme="dark"] .step-active');
    expect(SETUP_WEB_UI_STYLE).toContain('[data-theme="dark"] .step-complete');
    expect(SETUP_WEB_UI_STYLE).toContain('[data-theme="dark"] .checkitem.on:not(.lock) .sq');
    expect(html).toContain("activePane.classList.add('env-tab-enter');");
    expect(html).toContain("t('web.env.adminConfigured')");
    expect(html).toContain("button.classList.add('hidden');");
    expect(SETUP_WEB_UI_STYLE).toContain('[data-theme="dark"] .radiocard.on .dot');
    expect(SETUP_WEB_UI_STYLE).toContain('[data-theme="dark"] .switchline:has(input:checked) .sw');
    expect(SETUP_WEB_UI_STYLE).toContain('.region .dot::before');
    expect(SETUP_WEB_UI_STYLE).toContain(
      '[data-theme="dark"] .region:has(input:checked) .dot::before'
    );
    expect(SETUP_WEB_UI_STYLE).toContain('.modepanel:hover');
    expect(SETUP_WEB_UI_STYLE).toContain('.step-complete::before');
    expect(SETUP_WEB_UI_STYLE).toContain('[data-theme="dark"] .modal-content');
    expect(SETUP_WEB_UI_STYLE).toContain(
      'background: color-mix(in srgb, var(--card) 94%, var(--paper));'
    );
    expect(SETUP_WEB_UI_STYLE).not.toContain('.st.pass::before');
    expect(SETUP_WEB_UI_STYLE).toContain(
      'grid-template-columns: 72px minmax(0, 1fr) minmax(260px, max-content);'
    );
    expect(SETUP_WEB_UI_STYLE).toContain('.checkline:not(.loading) .st');
    expect(SETUP_WEB_UI_STYLE).toContain('.env-management-surface .tab.on .cnt');
    expect(SETUP_WEB_FONT_FACE).toContain('@font-face');
    expect(SETUP_WEB_FONT_FACE).toContain('/assets/fonts/');
    expect(SETUP_WEB_FONT_FACE).not.toContain('fonts.gstatic.com');
  });

  it('extracts inline browser scripts with case and closing tag whitespace variants', () => {
    const scripts = extractInlineScripts(
      '<SCRIPT type="module">const first = 1;</script ><script>const second = 2;</SCRIPT>'
    );

    expect(scripts).toEqual(['const first = 1;', 'const second = 2;']);
  });

  it('renders multi-tenant preview labels and access paths consistently', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'en',
      en as Record<string, string>,
      SUPPORTED_LOCALES
    );

    expect(html).toContain('data-i18n="web.domain.loginUiOrigin"');
    expect(html).toContain('data-i18n="web.preview.tenantDiscover"');
    expect(html).toContain('preview-component-badge');
    expect(html).toContain('data-i18n="web.preview.conflictWarningTitle"');
    expect(html).toContain('⚠️ Configuration issue');
    expect(html).toContain(
      '</div>\n' +
        '            <div id="preview-config-warning" class="hint-box error-hint" style="display:none;" role="alert">'
    );
    expect(html).toContain(
      "tenantDiscoverTable.textContent = 'https://' + loginUiBase + '/discover'"
    );
    expect(html).toContain("previewAdmin.textContent = 'https://' + adminUiBase + '/admin'");
    expect(html).toContain("adminApiModeEl.textContent = 'cross-site-proxy'");
    expect(html).toContain('id="preview-admin">{env}-ar-admin-ui.workers.dev</td>');
    expect(html).not.toContain('id="preview-workers"');
    expect(html).not.toContain('Login UI (Worker):');
    expect(html).not.toContain('id="section-mode"');
    expect(html).not.toContain('id="mode-quick"');
  });

  it('renders Login UI and Admin UI as selectable components while advanced API components stay hidden', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'en',
      en as Record<string, string>,
      SUPPORTED_LOCALES
    );

    expect(html).toContain('class="checkitem lock"');
    expect(html).toContain('data-i18n="web.config.apiRequired"');
    expect(html).toContain('data-i18n="web.config.apiDesc"');
    expect(html).toContain('data-i18n="web.comp.loginUiDesc"');
    expect(html).toContain('data-i18n="web.comp.adminUiDesc"');
    expect(html).not.toContain('Login UI (ar-login-ui)');
    expect(html).not.toContain('Admin UI (ar-admin-ui)');
    expect(html).not.toContain('They can also be deployed later from environment management.');
    expect(html).not.toContain(
      'UUIDs are only recommended when preserving existing external IDs during migration.'
    );
    expect(html).not.toContain('id="comp-api"');
    expect(html).toContain('id="comp-login-ui"');
    expect(html).toContain('id="comp-admin-ui"');
    expect(html).toContain("document.getElementById('comp-login-ui')");
    expect(html).toContain("document.getElementById('comp-admin-ui')");
    expect(html).not.toContain('<div class="standard-component-title">');
    expect(html).not.toContain('standard-component-badge');
    expect(html).not.toContain('<span class="preview-component-badge">SAML IdP</span>');
    expect(html).not.toContain('<span class="preview-component-badge">Device Flow/CIBA</span>');
    expect(html).not.toContain('<span class="preview-component-badge">VC SD-JWT</span>');
    expect(html).not.toContain("'SAML IdP', 'Device Flow/CIBA', 'VC SD-JWT'");
    expect(html).toContain('loginUi: loginUiEnabled');
    expect(html).toContain('adminUi: adminUiEnabled');
    expect(html).toContain('adminUiVariant: getAdminUiVariant()');
    expect(html).toContain('name="admin-ui-variant" value="legacy" checked');
    expect(html).toContain('name="admin-ui-variant" value="console"');
    expect(html).toContain('data-i18n="web.comp.adminUiConsoleDesc"');
    expect(html).toContain('setAdminUiVariant(config.components.adminUiVariant)');
  });

  it('renders Cloudflare Queues as an explicit disabled-by-default setup choice', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'en',
      en as Record<string, string>,
      SUPPORTED_LOCALES
    );

    expect(html).toContain('id="feature-queue-enabled"');
    expect(html).toContain('Disabled by default');
    expect(html).toContain('data-i18n="features.queuePrompt"');
    expect(html).toContain('data-i18n="web.email.queuePlanGuide"');
    expect(html).toContain('data-i18n="web.email.queueResourceNote"');
    expect(html).toContain('class="setup-email-section hidden"');
    expect(html).toContain('class="radiocard email-choice-card"');
    expect(html).toContain('value="later" checked');
    expect(html).not.toContain('value="resend" checked');
    expect(html).toContain(
      'class="region auto-region"><input type="radio" name="db-core-location" value="auto" checked>'
    );
    expect(html).toContain(
      'class="region auto-region"><input type="radio" name="db-pii-location" value="auto" checked>'
    );
    expect(html).toContain('<h2 data-i18n="web.db.controlPlaneTitle">D1 Control Plane</h2>');
    expect(html).toContain('name="automatic-provisioning" value="on" checked');
    expect(SETUP_WEB_UI_STYLE).toContain('.topo tr');
    expect(SETUP_WEB_UI_STYLE).toContain('.region.auto-region');
    expect(SETUP_WEB_UI_STYLE).toContain('.db-profile-card .st');
    expect(SETUP_WEB_UI_STYLE).toContain('.email-choice-card .st');
    expect(html).toContain('queue: { enabled: false }');
    expect(html).toContain('createQueues: config.features?.queue?.enabled === true');
  });

  it('renders the Cloudflare sending-domain notices and loads the domain status', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'en',
      en as Record<string, string>,
      SUPPORTED_LOCALES
    );

    expect(html).toContain('id="cloudflare-sending-domain-notice"');
    expect(html).toContain('id="env-email-sending-domain"');
    expect(html).toContain('id="env-email-sending-limits"');
    expect(html).toContain("'/email/cloudflare/domain-status'");
    expect(html).toContain('showSendingDomainNotice(');
    expect(html).not.toContain('Domain setup in the Cloudflare dashboard is still manual');
  });

  it('renders the keys saved panel with classic styles and a copy button', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'en',
      en as Record<string, string>,
      SUPPORTED_LOCALES
    );

    expect(html).toContain('id="keys-saved-info" class="cred"');
    expect(html).toContain('class="c-v" id="keys-path"');
    expect(html).toContain('.authrim-keys/prod/');
    expect(html).not.toContain('.authrim/prod/keys/');
    expect(html).toContain('class="copy" id="keys-copy-btn"');
    expect(html).toContain('data-copy-label');
    expect(html).toContain(
      "copyTextWithFeedback(document.getElementById('keys-copy-btn'), keysPath)"
    );
  });

  it('renders copy buttons for detailed progress logs', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'en',
      en as Record<string, string>,
      SUPPORTED_LOCALES
    );

    expect(html).toContain('.progress-log-copy-btn');
    expect(html).toContain('id="provision-log-copy-btn"');
    expect(html).toContain('id="deploy-log-copy-btn"');
    expect(html).toContain('id="delete-log-copy-btn"');
    expect(html).not.toContain('id="provision-ledger"');
    expect(SETUP_WEB_UI_STYLE).toContain('.provgrid-progress-only');
    expect(SETUP_WEB_UI_STYLE).toContain('scroll-behavior: smooth;');
    expect(html).toContain("const target = element.querySelector?.('pre') || element;");
    expect(html).toContain("setupLogCopyButton('provision-log-copy-btn', 'provision-output')");
    expect(html).toContain("setupLogCopyButton('deploy-log-copy-btn', 'deploy-output')");
    expect(html).toContain("setupLogCopyButton('delete-log-copy-btn', 'delete-output')");
  });

  it('starts the deployment screen in a clean ready state without mock progress data', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'en',
      en as Record<string, string>,
      SUPPORTED_LOCALES
    );

    expect(html).toContain('id="deploy-ready-text" class="deploy-ready-card"');
    expect(html).toContain('id="deploy-progress-ui" class="deploy-progress-panel hidden"');
    expect(html).toContain('class="logbox hidden" id="deploy-log"');
    // The stage list starts empty: its rows come from the server's plan of the run.
    expect(html).toContain(
      '<div class="stage-list" id="deploy-stages" role="list"></div>\n          <p id="deploy-stage-live" class="stage-list-live" aria-live="polite" aria-atomic="true"></p>'
    );
    expect(html).toContain("clearCloudflareStageList('deploy');");
    expect(html).toContain("setLogVisibility('deploy-log-toggle', 'deploy-log', false)");
    expect(html).toContain('deployedWorkerNames.clear()');
    expect(html).toContain('updateDeployedWorkerCount(progress)');
    expect(html).toContain('deployedWorkerNames.size +');
    expect(html).not.toContain("'<b>0</b> / 14'");
    expect(html).toContain("const finalStatus = await api('/deploy/status')");
    expect(html).not.toContain("btnCancel.classList.remove('hidden')");
    expect(html).not.toContain("btnGotoComplete.classList.remove('hidden')");
    expect(html).not.toContain('prod-ar-userinfo uploading...');
    expect(html).not.toContain('bindings: D1(3) KV(9) DO(12)');
    expect(SETUP_WEB_UI_STYLE).toContain('.deploy-ready-card');
    expect(SETUP_WEB_UI_STYLE).toContain('.stage-list .stage-row.running .st');
    expect(SETUP_WEB_UI_STYLE).toContain('.stage-list .stage-row.skipped .nm');
    // The running mark is the spinner, still for those who asked for less motion; the waiting mark
    // keeps its character.
    expect(SETUP_WEB_UI_STYLE).toMatch(
      /\.stage-list \.stage-row\.running \.st \.mk \{[^}]*animation: authrim-spin /u
    );
    expect(SETUP_WEB_UI_STYLE).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{\s*\.inline-action-spinner,\s*\.stage-list \.stage-row\.running \.st \.mk \{\s*animation: none;/u
    );
    expect(SETUP_WEB_UI_STYLE).not.toContain('.stage-row.waiting .st .mk');
    expect(SETUP_WEB_UI_STYLE).not.toContain('.deploy-phase-rail');
    expect(SETUP_WEB_UI_STYLE).not.toContain('.ora-log-line');
  });

  it('dismisses setup guidance when provisioning or deployment starts', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'en',
      en as Record<string, string>,
      SUPPORTED_LOCALES
    );

    expect(html).toContain('id="provision-preflight-row" data-setup-progress-prelude');
    expect(html).toContain('id="control-token-bootstrap-row" data-setup-progress-prelude');
    expect(html).toContain('id="deploy-manual-wildcard-warning" data-setup-progress-prelude');
    expect(html).toContain("dismissSetupProgressPreludes(['provision-preflight-row'])");
    expect(html).toContain(
      "'control-token-bootstrap-row',\n        'deploy-manual-wildcard-warning'"
    );
    expect(html).toContain("window.matchMedia('(prefers-reduced-motion: reduce)').matches");
    expect(SETUP_WEB_UI_STYLE).toContain('.setup-progress-prelude-exit');
    expect(SETUP_WEB_UI_STYLE).toContain('authrim-prelude-exit 0.22s');
  });

  it('hides running-stage guidance and restores only explicitly requested manual guidance', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'en',
      en as Record<string, string>,
      SUPPORTED_LOCALES
    );
    const transitionSource = html.match(
      /const setupProgressPreludeHideTimers = new Map\(\);[\s\S]*?(?=\n\s{4}function showSection\(name\))/u
    )?.[0];
    expect(transitionSource).toBeTruthy();

    const classes = new Set<string>();
    const element = {
      dataset: {} as Record<string, string>,
      classList: {
        add: (...names: string[]) => names.forEach((name) => classes.add(name)),
        contains: (name: string) => classes.has(name),
        remove: (...names: string[]) => names.forEach((name) => classes.delete(name)),
      },
    };
    let finishTransition: (() => void) | undefined;
    const context = vm.createContext({
      clearTimeout: () => undefined,
      document: {
        getElementById: (id: string) => (id === 'prelude' ? element : null),
      },
      setTimeout: (callback: () => void) => {
        finishTransition = callback;
        return 1;
      },
      window: {
        matchMedia: () => ({ matches: false }),
      },
    });

    vm.runInContext(`${transitionSource}\ndismissSetupProgressPreludes(['prelude']);`, context);
    expect(classes.has('setup-progress-prelude-exit')).toBe(true);
    expect(element.dataset.setupProgressPreludeWasVisible).toBe('true');

    expect(finishTransition).toBeTypeOf('function');
    finishTransition?.();
    expect(classes.has('setup-progress-prelude-exit')).toBe(false);
    expect(classes.has('hidden')).toBe(true);

    vm.runInContext("restoreSetupProgressPreludes(['prelude']);", context);
    expect(classes.has('hidden')).toBe(false);
    expect(element.dataset.setupProgressPreludeWasVisible).toBeUndefined();

    expect(html).toContain('function restoreSetupProgressPreludes(ids)');
    expect(html).toContain(
      "restoreSetupProgressPreludes([\n            'control-token-bootstrap-row',\n            'deploy-manual-wildcard-warning'"
    );
  });

  it('names every Cloudflare stage and state in every supported locale', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'ja',
      ja as Record<string, string>,
      SUPPORTED_LOCALES
    );
    const stageCopy = extractInlineObject(html, 'stageListCopyByLocale');
    const english = stageCopy.en as Record<string, string>;
    expect(Object.keys(english)).toContain('web.provision.stage.d1');
    expect(Object.keys(english)).toContain('web.deploy.stage.workers');
    expect(Object.keys(english)).toContain('web.stage.state.skipped');
    for (const { code } of SUPPORTED_LOCALES) {
      const localized = stageCopy[code] as Record<string, string>;
      expect(localized, `${code} stage copy`).toBeTruthy();
      expect(Object.keys(localized).sort(), `${code} stage keys`).toEqual(
        Object.keys(english).sort()
      );
      for (const value of Object.values(localized)) expect(value.trim()).not.toBe('');
      expect(localized['web.stage.withCount']).toContain('{{name}}');
      expect(localized['web.stage.withCount']).toContain('{{count}}');
    }
    const japanese = stageCopy.ja as Record<string, string>;
    expect(japanese['web.provision.stage.d1']).toBe('D1データベース');
    expect(japanese['web.provision.stage.kv']).toBe('KVネームスペース');
    expect(japanese['web.deploy.stage.workers']).toBe('APIのデプロイ');
    expect(japanese['web.stage.state.todo']).toBe('未実行');
    expect(japanese['web.stage.state.done']).toBe('終了');
    expect(japanese['web.stage.state.skipped']).toBe('スキップ');
    expect(html).toContain('...(stageListCopyByLocale[language] || {})');
    expect(html).not.toContain("'web.deploy.phase.preparation'");
    expect(html.match(/'web.delete.manualR2Summary'/gu)).toHaveLength(SUPPORTED_LOCALES.length + 1);
    expect(html.match(/'web.delete.manualActionRequired'/gu)).toHaveLength(
      SUPPORTED_LOCALES.length + 1
    );
  });

  it('resets deletion UI when a new environment is selected without resetting locale refreshes', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'en',
      en as Record<string, string>,
      SUPPORTED_LOCALES
    );

    expect(html).toContain('function showDeleteConfirmation(env, resetState = true)');
    expect(html).toContain('if (resetState) {\n        resetDeleteSection();\n      }');
    expect(html).toContain('showDeleteConfirmation(selectedEnvForDelete, false)');
    expect(html).toContain("document.getElementById('delete-output').textContent = ''");
    expect(html).toContain("resetProgressContainer('delete')");
    expect(html).toContain("resetLogToggle('delete-log-toggle', 'delete-log')");
  });

  it('localizes deletion inventory progress for every supported locale', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'en',
      en as Record<string, string>,
      SUPPORTED_LOCALES
    );
    const progressCopy = extractInlineObject(html, 'deleteProgressCopyByLocale');
    const english = progressCopy.en as Record<string, string>;

    for (const { code } of SUPPORTED_LOCALES) {
      const localized = progressCopy[code] as Record<string, string>;
      expect(localized, `${code} deletion progress copy`).toBeTruthy();
      expect(Object.keys(localized).sort(), `${code} deletion progress keys`).toEqual(
        Object.keys(english).sort()
      );
      for (const [key, englishText] of Object.entries(english)) {
        const expectedPlaceholders = englishText.match(/{{[a-zA-Z0-9_-]+}}/g) ?? [];
        const actualPlaceholders = localized[key].match(/{{[a-zA-Z0-9_-]+}}/g) ?? [];
        expect(actualPlaceholders.sort(), `${code} ${key} placeholders`).toEqual(
          expectedPlaceholders.sort()
        );
      }
    }

    const parserSource = html.match(
      /function getDeleteProgressTask\(message\) \{[\s\S]*?(?=\n\s{4}\/\/ Safe DOM element creation helpers)/u
    )?.[0];
    expect(parserSource).toBeTruthy();
    const context = vm.createContext({
      t: (key: string, params?: { resource?: string }) =>
        params?.resource ? `${key}:${params.resource}` : key,
    });
    vm.runInContext(parserSource!, context);

    expect(vm.runInContext("getDeleteProgressTask('Scanning R2 buckets...')", context)).toBe(
      'web.delete.progress.scanningResource:R2'
    );
    expect(
      vm.runInContext(
        "getDeleteProgressTask('🔎 Verifying Cloudflare inventory after deletion...')",
        context
      )
    ).toBe('web.delete.progress.verifyingInventory');
    expect(html).toContain('getDeleteProgressTask(msg) || parseProgressMessage(msg)');
  });

  it('hides stale environment counts while a Cloudflare rescan is running', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'en',
      en as Record<string, string>,
      SUPPORTED_LOCALES
    );

    expect(html).toContain('id="env-list-progress-summary"');
    expect(html).toContain(
      'function renderEnvironmentListSummary(count, scanState = environmentScanState)'
    );
    expect(html).toContain("environmentScanState = 'scanning'");
    expect(html).toContain("summary.textContent = t('web.env.scanningEnvironments')");
    expect(html).toContain("summary.setAttribute('aria-busy', 'true')");
    expect(html).toContain("environmentScanState = 'complete'");
    expect(html).toContain(
      'renderEnvironmentListSummary(detectedEnvironments.length, environmentScanState)'
    );
    expect(html).toContain('const scanGeneration = ++environmentScanGeneration');
    expect(html).toContain('refreshButton.disabled = true');
    expect(html).toContain('scanGeneration !== environmentScanGeneration');
    const loadEnvironmentsBody = html.match(
      /async function loadEnvironments\(\) \{[\s\S]*?(?=\n\s{4}function getEnvironmentIssuerPreview)/u
    )?.[0];
    expect(loadEnvironmentsBody).not.toContain("api('/deploy/status')");
  });

  it('hydrates Cloudflare account context in manage-only mode', () => {
    const html = getHtmlTemplate(
      'session-token',
      true,
      'ja',
      ja as Record<string, string>,
      SUPPORTED_LOCALES
    );

    expect(html).toContain('async function loadRuntimeContext()');
    expect(html).toContain("const result = await api('/prerequisites')");
    expect(html).toContain('async function initializeManageOnly()');
    expect(html).toContain("setEnvManagementHero('envList')");
    expect(html).toContain('await Promise.allSettled([runtimeContextPromise, loadEnvironments()])');
    expect(html).toContain('unknownAccountValues.has(recapAccount)');
    expect(html).toContain('initializeManageOnly();');
  });

  it('previews every fixed D1 database and the initial tenant shards', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'en',
      en as Record<string, string>,
      SUPPORTED_LOCALES
    );

    for (const dbType of [
      'core-db',
      'pii-db',
      'admin-db',
      'control-db',
      'lookup-db',
      'plugin-runner-db',
    ]) {
      expect(html).toContain(`"${dbType}"`);
    }
    expect(html).toContain('String(resources.d1.length + 3)');
    expect(html).toContain(
      "appendPreviewRow(d1List, 'Control Plane bootstrap tenant shards', '3 D1')"
    );
  });

  it('stores the validated environment before rendering the domain step header', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'en',
      en as Record<string, string>,
      SUPPORTED_LOCALES
    );
    const configureHandler = html.match(
      /document\.getElementById\('btn-configure'\)[\s\S]*?(?=document\.getElementById\('btn-back-domain')/u
    )?.[0];

    expect(configureHandler).toBeTruthy();
    expect(configureHandler?.indexOf('config = { ...(config || {}), env };')).toBeLessThan(
      configureHandler?.indexOf('setStep(4);') ?? -1
    );
  });

  it('renders prerequisite capability list styles and client-side renderer', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'en',
      en as Record<string, string>,
      SUPPORTED_LOCALES
    );

    expect(html).toContain('.prereq-capability-list');
    expect(html).toContain('.prereq-capability-pill.ok');
    expect(html).toContain('.prereq-capability-pill.review');
    expect(html).toContain('function renderPrereqCapabilities(container, result)');
    expect(html).toContain('Estimated Feature Availability');
    expect(html).toContain('PREREQ_CAPABILITY_COPY');
    expect(html).toContain('"review":"Review"');
    expect(html).toContain('"review":"需确认"');
    expect(html).toContain('createPrereqCustomDomainReviewAlert');
    expect(html).toContain('domain.prereq.reviewTitle');
    expect(html).toContain('domain.action.reloadPage');
  });

  it('renders structured zone diagnostics with action buttons', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'en',
      en as Record<string, string>,
      SUPPORTED_LOCALES
    );

    expect(html).toContain('class="domain-check-status"');
    expect(html).toContain('id="login-domain-zone-status"');
    expect(html).toContain('id="admin-domain-zone-status"');
    expect(html).toContain('function uiDomainRequiresOwnRoute(domain)');
    expect(html).toContain("checkUiCustomDomainZone('login'");
    expect(html).toContain("checkUiCustomDomainZone('admin'");
    expect(html).toContain('createZoneDiagnosticAlert');
    expect(html).toContain('createZoneActionButton');
    expect(html).toContain('Open Cloudflare Dashboard');
    expect(html).toContain('Custom-domain checks need a quick review');
  });

  it('embeds manual wildcard DNS guidance for deploy warnings', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'ja',
      en as Record<string, string>,
      SUPPORTED_LOCALES
    );

    expect(html).toContain('function getWildcardDnsManualCopy()');
    expect(html).toContain('deploy-manual-wildcard-warning');
    expect(html).toContain(
      '<section class="row wide hidden" id="deploy-manual-wildcard-warning" data-setup-progress-prelude>'
    );
    expect(html).toContain('data-i18n="web.deploy.manualDnsSectionTitle"');
    expect(html).toContain('deploy-manual-wildcard-dashboard-link');
    expect(html).toContain('deploy-manual-wildcard-docs-link');
    expect(html).toContain('deploy-manual-wildcard-example-image');
    expect(html).toContain('manual-guide-visual');
    expect(html).toContain('data:image/png;base64,');
    expect(html).toContain('ワイルドカード DNS の手動設定が必要です');
    expect(html).toContain('Manual wildcard DNS setup is required');
    expect(html).toContain('Cloudflare Edge 証明書も必要です');
    expect(html).toContain('Certificate note: a Cloudflare Edge certificate must also cover');
    expect(Object.keys(WILDCARD_DNS_MANUAL_COPY).sort()).toEqual(
      SUPPORTED_LOCALES.map((locale) => locale.code).sort()
    );
    for (const locale of SUPPORTED_LOCALES) {
      const copy = WILDCARD_DNS_MANUAL_COPY[locale.code];
      const steps = copy.steps(
        '{zoneName}',
        '*.{baseDomain}',
        '{baseDomain}',
        '{dashboardRecordName}'
      );
      expect(html).toContain(steps.at(-1));
    }
    expect(html).toContain('WILDCARD_DNS_MANUAL_COPY_DATA');
    expect(html).toContain('CLOUDFLARE_DNS_RECORDS_DOCS');
    const warningRenderer = html.match(
      /function renderDeployManualWildcardWarning\(\) \{[\s\S]*?(?=\n\s{4}\/\/ Step navigation)/u
    )?.[0];
    expect(warningRenderer).toContain('const target = config?.manualAction?.target || baseDomain;');
    expect(warningRenderer).not.toContain("envName + '-ar-router.' + workersSubdomain");
    expect(html).toContain("status.textContent = t('web.deploy.manualWildcardTitle');");
    expect(html).toContain(
      "document.getElementById('deploy-manual-wildcard-recheck').addEventListener('click'"
    );
    expect(html).not.toContain('recheckButton.disabled = true;');
    expect(html).toContain('deployButton.click();');
  });

  it('downloads config files with the environment name in the filename', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'en',
      en as Record<string, string>,
      SUPPORTED_LOCALES
    );

    expect(html).toContain("a.download = 'authrim-' + env + '-config.json';");
  });

  it('keeps Automatic provisioning optional and handles bootstrap input as a password', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'en',
      en as Record<string, string>,
      SUPPORTED_LOCALES
    );
    expect(html).toContain('name="automatic-provisioning" value="on" checked');
    expect(html).toContain('name="automatic-provisioning" value="off"');
    expect(html).toContain('id="btn-create-control-bootstrap-token"');
    expect(html).toContain('data-i18n="web.deploy.bootstrapTokenDescription"');
    expect(en['web.deploy.bootstrapTokenRequired']).toContain('Control Worker needs');
    expect(en['web.deploy.bootstrapTokenRequired']).toContain('D1, Workers, KV, and R2');
    expect(html).toMatch(/type="password"\s+id="control-bootstrap-token"\s+autocomplete="off"/u);
    expect(html).toContain("api('/cloudflare/control-token-template'");
    expect(html).toContain("bootstrapTokenInput.value = '';");
    expect(html).toContain('id="env-control-automatic-provisioning"');
    expect(html).toMatch(
      /type="password"\s+id="env-control-bootstrap-token"\s+autocomplete="off"/u
    );
    expect(html).toContain("api('/control/automatic-provisioning/prepare'");
    expect(html).toContain("api('/deploy/component/ar-control'");
    expect(html).toContain('initialControlBootstrap: true');
    expect(html).toContain("api('/control/automatic-provisioning/complete'");
    expect(html).toContain("api('/control/automatic-provisioning/cleanup-bootstrap'");
    expect(html).toContain("api('/control/automatic-provisioning/cancel-pending'");
    expect(html).toContain('error.cleanupRequired === false');
    expect(html).toContain('completionError.bootstrapRetainedForRetry =');
    expect(html).toContain('completionError.cutoverPending = completed.cutoverPending === true');
    expect(html).toContain("const recoveringCutover = envControlBootstrapPhase !== 'none'");
    expect(html).toContain('if (!recoveringCutover) {');
    expect(html).toContain('if (recoveringCutover || error.cutoverPending === true)');
    expect(html).toContain('if (error.bootstrapRetainedForRetry === true)');
    expect(html).toContain('if (!bootstrapSubmitted && bootstrapToken)');
    expect(html).toContain("t('web.envDetail.bootstrapNotSubmittedForRetry')");
    expect(html).toContain("t('web.envDetail.bootstrapRetainedForRetry')");
    expect(html.indexOf('if (error.bootstrapRetainedForRetry === true)')).toBeLessThan(
      html.indexOf("api('/control/automatic-provisioning/cleanup-bootstrap'")
    );
    expect(html).toContain('Automatic provisioning returned to Off.');
    expect(html).toContain("api('/control/automatic-provisioning/status?env='");
    expect(html).toContain('if (!bootstrapToken && !recoveringCutover) {');
    expect(html).not.toContain('if (!bootstrapToken || !envControlBootstrapOwnership)');
    expect(html).toContain('if (error.recoveryTokenRequired === true)');
    expect(html.indexOf("api('/deploy/component/ar-control'")).toBeLessThan(
      html.indexOf("api('/control/automatic-provisioning/complete'")
    );
    expect(html).not.toContain('body: { env: envName, dryRun: false, bootstrapToken');
    expect(html).not.toContain('CLOUDFLARE_D1_API_TOKEN: bootstrapToken');
    expect(html).toContain("bootstrapToken = '';");
  });

  it('prioritizes canonical pending Control operations without tenant reselection', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'en',
      en as Record<string, string>,
      SUPPORTED_LOCALES
    );
    expect(html).toContain('id="pending-control-operations"');
    expect(html).toContain("api('/control/pending-operations')");
    expect(html).toContain('pendingControlOperations.find(isPendingControlOperationExecutable)');
    expect(html).toContain("t('web.control.pendingObserving')");
    expect(html).toContain('pendingControlPollTimer = setTimeout');
    expect(html).toContain('operation.tenantId');
    expect(html).toContain("api('/control/pending-operations/execute'");
    expect(html).toContain('Run pending operation');
    expect(html).toContain('let inFlightMutationRequests = 0;');
    expect(html).toContain('inFlightMutationRequests === 0');
    expect(html).not.toContain('pending.tenantId =');
  });

  it('stops provisioning and keeps deploy blocked when key generation fails', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'en',
      en as Record<string, string>,
      SUPPORTED_LOCALES
    );

    const keyRequest = html.indexOf("api('/keys/generate'");
    const keyGuard = html.indexOf('if (!keyResult.success)', keyRequest);
    const keySuccessOutput = html.indexOf('RSA key pair generated', keyRequest);
    const provisionRequest = html.indexOf("api('/provision'", keyRequest);

    expect(keyRequest).toBeGreaterThanOrEqual(0);
    expect(keyGuard).toBeGreaterThan(keyRequest);
    expect(keySuccessOutput).toBeGreaterThan(keyGuard);
    expect(provisionRequest).toBeGreaterThan(keyGuard);
    expect(html).toContain("throw new Error(apiErrorMessages(keyResult).join('; '))");
    expect(html).toContain('btnGotoDeploy.disabled = !provisioningCompleted;');
  });

  it('offers the same server-owned capacity profiles without raw D1 inputs', () => {
    const html = getHtmlTemplate(
      'session-token',
      false,
      'en',
      en as Record<string, string>,
      SUPPORTED_LOCALES
    );
    expect(html).toContain('id="control-capacity-profile"');
    expect(html).toContain('value="minimum"');
    expect(html).toContain('value="recommended" selected');
    expect(html).toContain('value="extra_headroom"');
    expect(html).toContain('id="control-capacity-scope"');
    expect(html).toContain("api('/control/capacity/' + action");
    expect(html).toContain("'/control/capacity/tenants?environmentId='");
    expect(html).not.toContain('id="control-capacity-database-name"');
    expect(html).not.toContain('id="control-capacity-binding-ref"');
    expect(html).not.toContain('id="control-capacity-d1-count"');
  });
});

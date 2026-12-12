/**
 * Authentication Methods API
 *
 * Public endpoint to retrieve available authentication methods and UI configuration.
 * Used by Login UI to dynamically render authentication options.
 *
 * GET /api/auth/authentication-methods
 *   - No authentication required (public endpoint)
 *   - Rate limited with lenient profile
 *   - Returns enabled authentication methods + UI config
 *
 * Data sources:
 *   - SETTINGS KV ("settings:tenant:{tenantId}:authentication-methods") → built-in and external methods
 *   - SETTINGS KV ("settings:tenant:{tenantId}:directory-connectors") → directory password method
 *   - SETTINGS KV ("settings:tenant:{tenantId}:login-ui") → UI theme
 *   - EXTERNAL_IDP service binding → enabled external login providers
 *
 * Security:
 *   - No secrets or internal config exposed
 *   - Rate limited to prevent abuse
 *   - Short cache TTL to balance Login UI performance and Admin UI update propagation
 */

import { samlDrAll } from '@authrim/ar-lib-core/services/tenant-portability/saml-dr-writer';
import { isFederationSourceServable } from '@authrim/ar-lib-core/utils/saml-federation-policy';
import {
  readLiteModeAuthoritative,
  readLiteModeState,
} from '@authrim/ar-lib-core/services/lite-policy';
import { checkLiteLogoDataUri } from '@authrim/ar-lib-core/utils/lite-logo';
import {
  parseLoginUIImageFilters,
  type LoginUIImageFilter,
} from '@authrim/ar-lib-core/utils/login-ui-image-filters';
import {
  isValidLoginUIThemeColor,
  LOGIN_UI_THEME_COLOR_NAMES,
  parseLoginUIDarkColors,
  type LoginUIThemeColorName,
  type LoginUIThemeColors,
} from '@authrim/ar-lib-core/utils/login-ui-theme-colors';
import type { Context } from 'hono';
import type {
  Env,
  HumanVerificationUnavailableReason,
  LoginUITextLocalizations,
} from '@authrim/ar-lib-core';
import {
  environmentBannerNotice,
  readEnvironmentBanner,
  layerTenantSettingsDocument,
  isLoginUiPresetAssetPath,
  HUMAN_VERIFICATION_FLOWS,
  humanVerificationConfigValid,
  humanVerificationProviderAvailability,
  humanVerificationSelectionFromSettings,
  isHumanVerificationPluginEnabled,
  isHumanVerificationRequired,
  readHumanVerificationSelection,
  getRequestHost,
  createLogger,
  getLogger,
  getTenantIdFromContext,
  resolveGuestSettings,
  loadClientContractCached,
  profileForTotpPreset,
  AUTHENTICATION_METHODS_RESPONSE_SHAPE_VERSION,
  bridgeExternalProvidersListed,
  readAuthenticationMethodsCacheRevision,
  resolveSamlEnabled,
  resolveAuthCorePersistenceAdapterFromEnv,
  requireDedicatedAdminDatabaseAdapter,
  SELF_SERVICE_DEFAULTS,
  VALIDATION_LIMITS,
  validateAccountPagePath,
  validateLoginUICustomCss,
  DEFAULT_LOGIN_UI_PALETTE,
  DEFAULT_LOGIN_UI_TEMPLATE,
  LOGIN_UI_PALETTE_IDS,
  LOGIN_UI_TEMPLATE_IDS,
  type LoginUIPaletteId,
  type LoginUITemplateId,
} from '@authrim/ar-lib-core';
import {
  LOGIN_UI_LOCALES,
  parseConfiguredPrimaryLoginUILocales,
  resolveEffectivePrimaryLoginUILocales,
  type LoginUILocale,
} from '@authrim/ar-lib-core/types/login-ui-languages';
import {
  decryptSecretFields,
  getPluginEncryptionKey,
  type EncryptedConfig,
} from '@authrim/ar-lib-plugin';

// =============================================================================
// Types
// =============================================================================

interface PasskeyMethod {
  enabled: boolean;
  loginEnabled: boolean;
  signupEnabled: boolean;
  reauthEnabled: boolean;
  accountLinkEnabled: boolean;
  capabilities: string[];
}

interface EmailCodeMethod {
  enabled: boolean;
  loginEnabled: boolean;
  signupEnabled: boolean;
  reauthEnabled: boolean;
  accountLinkEnabled: boolean;
  steps: string[];
}

interface TotpMethod {
  enabled: boolean;
  loginEnabled: boolean;
  signupEnabled: boolean;
  reauthEnabled: boolean;
  accountLinkEnabled: boolean;
  preset: 'compatible' | 'strong';
  algorithm: 'SHA1' | 'SHA256';
  digits: number;
  period: number;
  window: number;
  defaultAcr: string;
  requirement: {
    mode: 'optional' | 'required';
  };
  steps: string[];
}

interface DirectoryPasswordMethod {
  enabled: boolean;
  label: string;
  steps: string[];
}

type HumanVerificationProvider = string;
type HumanVerificationFailurePolicy = 'fail_closed';
type HumanVerificationWidgetMode = 'managed' | 'checkbox' | 'invisible' | 'score';

interface HumanVerificationMethod {
  /** The widget is shown for at least one flow (the provider is on and a flow asks for it). */
  enabled: boolean;
  provider: HumanVerificationProvider;
  siteKey: string | null;
  /** Per flow: the widget is shown (the flow asks for it and the provider is on). */
  loginEnabled: boolean;
  signupEnabled: boolean;
  reauthEnabled: boolean;
  /** At least one flow's settings ask for human verification, whether or not the provider is on. */
  required: boolean;
  /** Per flow: the settings ask for human verification (the server refuses without a token). */
  requiredFor: { login: boolean; signup: boolean; reauth: boolean };
  /** The provider can verify a token (it is enabled and has credentials). */
  available: boolean;
  /**
   * Why it cannot. A flow in `requiredFor` with `available: false` cannot be completed: the
   * server refuses it, so the UI says so instead of showing no widget.
   */
  reason: HumanVerificationUnavailableReason | null;
  failurePolicy: HumanVerificationFailurePolicy;
  widget: {
    actionPrefix: string;
    theme: 'auto';
    size: 'flexible';
    mode: HumanVerificationWidgetMode;
  };
}

type ExternalLoginProviderType = 'oidc' | 'oauth2' | 'saml' | 'vc' | 'custom';
type ExternalLoginStartMode = 'oauth_redirect' | 'saml_sp';

interface ExternalLoginProvider {
  id: string;
  name: string;
  type: ExternalLoginProviderType;
  startMode: ExternalLoginStartMode;
  enabled: boolean;
  loginEnabled: boolean;
  signupEnabled: boolean;
  reauthEnabled: boolean;
  accountLinkEnabled: boolean;
  autoLinkEmail?: boolean;
  slug?: string;
  iconUrl?: string;
  iconName?: string;
  buttonColor?: string;
  buttonText?: string;
  startUrl?: string;
  /** The provider's stable id, for matching its saved usage; never returned. */
  stableId?: string;
}

interface ExternalAuthenticationMethod {
  enabled: boolean;
  providers: ExternalLoginProvider[];
}

interface AuthenticationMethods {
  guest: { enabled: boolean; deletionAfterDays: number | null };
  passkey: PasskeyMethod;
  emailCode: EmailCodeMethod;
  totp: TotpMethod;
  directoryPassword: DirectoryPasswordMethod;
  humanVerification: HumanVerificationMethod;
  external: ExternalAuthenticationMethod;
}

type LoginUITopbarPosition =
  | 'below_card'
  | 'in_card'
  | 'top_right'
  | 'bottom_left'
  | 'bottom_center'
  | 'bottom_right'
  | 'form_bottom_left'
  | 'form_bottom_center'
  | 'form_bottom_right'
  | 'header_left'
  | 'header_center'
  | 'header_right'
  | 'footer_left'
  | 'footer_center'
  | 'footer_right'
  | 'hidden';

const LOGIN_UI_TOPBAR_POSITIONS: readonly LoginUITopbarPosition[] = [
  'below_card',
  'in_card',
  'top_right',
  'bottom_left',
  'bottom_center',
  'bottom_right',
  'form_bottom_left',
  'form_bottom_center',
  'form_bottom_right',
  'header_left',
  'header_center',
  'header_right',
  'footer_left',
  'footer_center',
  'footer_right',
  'hidden',
];

const LOGIN_UI_BAR_ALIGNS = ['left', 'center', 'right'] as const;
type LoginUIBarAlign = (typeof LOGIN_UI_BAR_ALIGNS)[number];

interface UIConfig {
  /**
   * The tenant's lite Login UI. `mode` comes from the tenant's LitePolicyStore: `unknown` when the
   * store could not be read (the Login UI answers 503 then, and this answer is not cached).
   * `logo` is the lite logo (a checked `data:` URI), sent only while `mode` is `always`.
   */
  lite: {
    mode: 'off' | 'always' | 'unknown';
    logo: string | null;
  };
  /** Tenant default mode: `auto` follows the visitor's device. */
  theme: 'auto' | 'light' | 'dark';
  /** With `theme` light/dark: that mode always applies and the Login UI hides its toggle. */
  themeFixed: boolean;
  /**
   * @deprecated Derived from `pageTemplate.palette` / `pageTemplate.template`.
   * New code reads `pageTemplate.palette` and `.template`.
   */
  themeTemplate: 'classic' | 'clean' | 'split-brand-panel' | 'fullbleed-glass';
  branding: {
    logoUrl: string | null;
    faviconUrl: string | null;
    brandName: string;
    /** Name shown in the header; empty means the brand name. */
    headerName: string;
  };
  pageTemplate: {
    /** Layout / placement. */
    template: LoginUITemplateId;
    /** Built-in colour and shape palette id (see LOGIN_UI_PALETTE_IDS in ar-lib-core). */
    palette: LoginUIPaletteId;
    /** @deprecated Derived from `template` (split is split_panel, anything else centered_card). */
    layout: 'centered_card' | 'split_panel';
    fontFamily: 'system' | 'rounded' | 'serif' | 'mono';
    fontScale: 'compact' | 'comfortable' | 'spacious';
    backgroundColor: string;
    accentColor: string;
    titleColor: string;
    textColor: string;
    copyColor: string;
    formAreaColor: string;
    brandPanelBackgroundColor: string;
    fieldColor: string;
    secondaryButtonColor: string;
    themeToggleBackgroundColor: string;
    languageSelectBackgroundColor: string;
    linkColor: string;
    headerBackgroundColor: string;
    headerTextColor: string;
    footerBackgroundColor: string;
    footerTextColor: string;
    /** Dark-mode colours by name; a colour not listed follows the palette in dark mode. */
    darkColors: LoginUIThemeColors;
    logoDisplay: 'auto' | 'image' | 'text' | 'hidden';
    brandPanelLogoDisplay: 'inherit' | 'auto' | 'image' | 'text' | 'hidden';
    logoLayout: 'stack' | 'row';
    headerEnabled: boolean;
    subtitleEnabled: boolean;
    footerEnabled: boolean;
    poweredByEnabled: boolean;
    authSwitchLinkEnabled: boolean;
    topbarPosition: LoginUITopbarPosition;
    themeToggleEnabled: boolean;
    languageSelectEnabled: boolean;
    languageSwitcherPosition: 'below_card' | 'top_right' | 'hidden';
    headerStyle: 'center' | 'bar';
    footerStyle: 'simple' | 'bar';
    headerAlign: LoginUIBarAlign;
    footerAlign: LoginUIBarAlign;
    splitFrame: 'full' | 'card';
    formFrame: 'full' | 'card';
    splitPanelSide: 'left' | 'right';
    splitPanelWidth: 'narrow' | 'wide';
    splitBackgroundMode: 'shared' | 'brand' | 'panel';
    loginPanelBackgroundColor: string;
    loginPanelBackgroundGradientColor: string;
    loginPanelBackgroundOpacity: number;
    loginPanelBackgroundGrayscale: boolean;
    brandContentMode: 'logo_copy' | 'logo' | 'none';
    brandPosition: 'top' | 'center' | 'bottom';
    brandAlign: 'left' | 'center' | 'right';
    brandPanelTitle: string | null;
    brandPanelText: string | null;
  };
  appearance: {
    backgroundImageUrl: string | null;
    /** The dark-mode logo; null (or a null logo) uses the light logo in dark mode too. */
    darkImages: DarkImageUrls | null;
    backgroundImageOpacity: number;
    /** 0–100: how much each picture is darkened in dark mode (page, form area, brand panel). */
    backgroundImageDarkDim: number;
    loginPanelBackgroundDarkDim: number;
    brandPanelImageDarkDim: number;
    backgroundImageGrayscale: boolean;
    backgroundImageFilters: LoginUIImageFilter[];
    /**
     * Filters on the form-area and brand panel pictures, in order. An older grayscale switch
     * (pageTemplate.loginPanelBackgroundGrayscale, brandPanelImageGrayscale) is served as a full
     * grayscale filter first, unless a grayscale filter is set.
     */
    loginPanelBackgroundImageFilters: LoginUIImageFilter[];
    brandPanelImageFilters: LoginUIImageFilter[];
    loginPanelBackgroundImageUrl: string | null;
    brandPanelImageUrl: string | null;
    brandPanelImageOpacity: number;
    brandPanelImageGrayscale: boolean;
    thumbnailUrl: string | null;
    customCss: string | null;
    headerText: string | null;
    textLocalizations: LoginUITextLocalizations;
    footerText: string | null;
    footerLinks: Array<{ label: string; url: string }>;
    customBlocks: Array<{
      position: string;
      type: string;
      content: string;
      url?: string;
      alt?: string;
    }>;
  };
  supportedLocales: string[];
  defaultLocale: string;
  primaryLocales: string[];
  showEnglishLanguageNames: boolean;
  selfService: {
    accountPageEnabled: boolean;
    accountPagePath: string;
  };
}

/**
 * The images set apart for dark mode: the logo only. The page and form-area pictures are the same
 * in both modes, each darkened in dark mode by its own dimming (`backgroundImageDarkDim`…).
 */
interface DarkImageUrls {
  logoUrl: string | null;
}

interface AuthenticationMethodsMeta {
  cacheTTL: number;
  revision: string;
}

/**
 * The platform's environment banner (a notice, not a security control). `text` and
 * `textLocalizations` are present only while the banner is enabled and has something to say;
 * `noindex` asks the Login UI to keep itself out of search engines. The whole object is absent
 * when neither applies.
 */
interface EnvironmentBannerAnswer {
  text?: string;
  textLocalizations?: Readonly<Record<string, string>>;
  noindex: boolean;
}

interface AuthenticationMethodsResponse {
  methods: AuthenticationMethods;
  ui: UIConfig;
  /** Platform-wide, never tenant-overridable. */
  environmentBanner?: EnvironmentBannerAnswer;
  meta: AuthenticationMethodsMeta;
}

interface AuthenticationMethodsErrorResponse {
  error: {
    code: string;
    message: string;
  };
}

// =============================================================================
// Defaults
// =============================================================================

const DEFAULT_CACHE_TTL = 60; // seconds
const DEFAULT_EDGE_CACHE_TTL = 24 * 60 * 60; // seconds
const MAX_EDGE_CACHE_TTL = 7 * 24 * 60 * 60; // seconds
const EDGE_CACHE_KEY_ORIGIN = 'https://authrim.internal';
const DIAGNOSTIC_SESSION_ID_HEADER = 'X-Diagnostic-Session-Id';
const MAX_DIAGNOSTIC_SESSION_ID_LENGTH = 128;
type AuthenticationMethodsEdgeCache = {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
};
type WaitUntilExecutionContext = {
  waitUntil(promise: Promise<unknown>): void;
};
type AuthenticationMethodsCacheStatus = 'hit' | 'miss' | 'bypass';
type AuthenticationMethodsDiagnosticLogger = {
  info(message: string, metadata?: Record<string, unknown>): void;
};
interface AuthenticationMethodsTimingSpan {
  name: string;
  durationMs: number;
}
interface AuthenticationMethodsDiagnosticTiming {
  enabled: boolean;
  sessionId: string | null;
  startedAt: number;
  spans: AuthenticationMethodsTimingSpan[];
  completed: boolean;
}
const MAX_EXTERNAL_LOGIN_PROVIDERS = 20;
const MAX_STRING_LENGTH = 256;
const MAX_URL_LENGTH = 2048;
const LEGACY_DEFAULT_LOGIN_UI_LOCALES = [
  'en',
  'ja',
  'zh-CN',
  'zh-TW',
  'es',
  'pt',
  'fr',
  'de',
  'ko',
  'ru',
  'id',
] as const;

function isLegacyDefaultLoginUILocaleSet(locales: readonly string[]): boolean {
  return (
    locales.length === LEGACY_DEFAULT_LOGIN_UI_LOCALES.length &&
    LEGACY_DEFAULT_LOGIN_UI_LOCALES.every((locale) => locales.includes(locale))
  );
}

const LOGIN_PROVIDER_ICON_NAMES = new Set([
  'buildings',
  'house',
  'house-simple',
  'bank',
  'building',
  'city',
  'graduation-cap',
  'student',
  'books',
  'chalkboard-teacher',
  'globe',
  'globe-hemisphere-east',
  'shield-check',
  'seal-check',
  'certificate',
  'identification-card',
  'fingerprint',
  'key',
  'briefcase',
  'users-three',
  'network',
  'share-network',
  'tree-structure',
  'handshake',
  'cloud',
  'cloud-check',
  'database',
  'hard-drives',
  'devices',
  'terminal-window',
  'book-open',
  'presentation-chart',
  'rocket-launch',
  'compass',
  'none',
]);

const DEFAULT_UI_CONFIG: UIConfig = {
  lite: { mode: 'off', logo: null },
  theme: 'auto',
  themeFixed: false,
  themeTemplate: 'clean',
  branding: {
    logoUrl: null,
    faviconUrl: null,
    brandName: 'Authrim',
    headerName: '',
  },
  pageTemplate: {
    template: DEFAULT_LOGIN_UI_TEMPLATE,
    palette: DEFAULT_LOGIN_UI_PALETTE,
    layout: 'centered_card',
    fontFamily: 'system',
    fontScale: 'comfortable',
    backgroundColor: '',
    accentColor: '',
    titleColor: '',
    textColor: '',
    copyColor: '',
    formAreaColor: '',
    brandPanelBackgroundColor: '',
    fieldColor: '',
    secondaryButtonColor: '',
    themeToggleBackgroundColor: '',
    languageSelectBackgroundColor: '',
    linkColor: '',
    headerBackgroundColor: '',
    headerTextColor: '',
    footerBackgroundColor: '',
    footerTextColor: '',
    darkColors: {},
    logoDisplay: 'auto',
    brandPanelLogoDisplay: 'inherit',
    logoLayout: 'stack',
    headerEnabled: true,
    subtitleEnabled: true,
    footerEnabled: true,
    poweredByEnabled: true,
    authSwitchLinkEnabled: true,
    topbarPosition: 'below_card',
    themeToggleEnabled: true,
    languageSelectEnabled: true,
    languageSwitcherPosition: 'below_card',
    headerStyle: 'center',
    footerStyle: 'simple',
    headerAlign: 'left',
    footerAlign: 'center',
    splitFrame: 'full',
    formFrame: 'full',
    splitPanelSide: 'left',
    splitPanelWidth: 'narrow',
    splitBackgroundMode: 'shared',
    loginPanelBackgroundColor: '',
    loginPanelBackgroundGradientColor: '',
    loginPanelBackgroundOpacity: 70,
    loginPanelBackgroundGrayscale: false,
    brandContentMode: 'logo_copy',
    brandPosition: 'center',
    brandAlign: 'left',
    brandPanelTitle: null,
    brandPanelText: null,
  },
  appearance: {
    backgroundImageUrl: null,
    darkImages: null,
    backgroundImageOpacity: 100,
    backgroundImageDarkDim: 0,
    loginPanelBackgroundDarkDim: 0,
    brandPanelImageDarkDim: 0,
    backgroundImageGrayscale: false,
    backgroundImageFilters: [],
    loginPanelBackgroundImageFilters: [],
    brandPanelImageFilters: [],
    loginPanelBackgroundImageUrl: null,
    brandPanelImageUrl: null,
    brandPanelImageOpacity: 100,
    brandPanelImageGrayscale: false,
    thumbnailUrl: null,
    customCss: null,
    headerText: null,
    textLocalizations: {},
    footerText: null,
    footerLinks: [],
    customBlocks: [],
  },
  supportedLocales: [
    'en',
    'ja',
    'zh-CN',
    'zh-TW',
    'es',
    'pt',
    'fr',
    'de',
    'ko',
    'ru',
    'id',
    'ar',
    'it',
    'th',
    'vi',
    'hi',
    'bn',
    'tr',
    'sw',
    'am',
    'pl',
  ],
  defaultLocale: 'en',
  primaryLocales: resolveEffectivePrimaryLoginUILocales(LOGIN_UI_LOCALES, null),
  showEnglishLanguageNames: false,
  selfService: {
    accountPageEnabled: SELF_SERVICE_DEFAULTS['self-service.account_page_enabled'],
    accountPagePath: SELF_SERVICE_DEFAULTS['self-service.account_page_path'],
  },
};

// =============================================================================
// Internal helpers
// =============================================================================

/**
 * Login UI settings stored in AUTHRIM_CONFIG KV (settings-v2 format)
 */
interface LoginUIKVSettings {
  'login-ui.lite_logo'?: string;
  'login-ui.theme'?: string;
  'login-ui.theme_fixed'?: boolean | string;
  'login-ui.template'?: string;
  'login-ui.palette'?: string;
  /** Deprecated: read only to derive `palette` when `login-ui.palette` was never set. */
  'login-ui.theme_template'?: string;
  /** Deprecated: read only to derive `template` when `login-ui.template` was never set. */
  'login-ui.page_layout'?: string;
  'login-ui.font_family'?: string;
  'login-ui.font_scale'?: string;
  'login-ui.background_color'?: string;
  'login-ui.accent_color'?: string;
  'login-ui.title_color'?: string;
  'login-ui.text_color'?: string;
  'login-ui.copy_color'?: string;
  'login-ui.form_area_color'?: string;
  'login-ui.brand_panel_background_color'?: string;
  'login-ui.field_color'?: string;
  'login-ui.secondary_button_color'?: string;
  'login-ui.theme_toggle_background_color'?: string;
  'login-ui.language_select_background_color'?: string;
  'login-ui.link_color'?: string;
  'login-ui.header_background_color'?: string;
  'login-ui.header_text_color'?: string;
  'login-ui.footer_background_color'?: string;
  'login-ui.footer_text_color'?: string;
  'login-ui.dark_colors'?: string;
  'login-ui.dark_images'?: string;
  'login-ui.brand_name'?: string;
  'login-ui.header_name'?: string;
  'login-ui.logo_url'?: string;
  'login-ui.favicon_url'?: string;
  'login-ui.thumbnail_url'?: string;
  'login-ui.logo_display'?: string;
  'login-ui.logo_layout'?: string;
  'login-ui.brand_panel_logo_display'?: string;
  'login-ui.brand_panel_title'?: string;
  'login-ui.brand_panel_text'?: string;
  'login-ui.supported_locales'?: string;
  'login-ui.default_locale'?: string;
  'login-ui.primary_locales'?: unknown;
  'login-ui.show_english_language_names'?: boolean | string;
  'login-ui.background_image_url'?: string;
  'login-ui.background_image_opacity'?: number | string;
  'login-ui.background_image_dark_dim'?: number | string;
  'login-ui.login_panel_background_dark_dim'?: number | string;
  'login-ui.brand_panel_image_dark_dim'?: number | string;
  'login-ui.background_image_grayscale'?: boolean | string;
  'login-ui.background_image_filters'?: string;
  'login-ui.login_panel_background_filters'?: string;
  'login-ui.brand_panel_image_filters'?: string;
  'login-ui.login_panel_background_image_url'?: string;
  'login-ui.brand_panel_image_url'?: string;
  'login-ui.brand_panel_image_opacity'?: number | string;
  'login-ui.brand_panel_image_grayscale'?: boolean | string;
  'login-ui.custom_css'?: string;
  'login-ui.header_enabled'?: boolean | string;
  'login-ui.subtitle_enabled'?: boolean | string;
  'login-ui.footer_enabled'?: boolean | string;
  'login-ui.powered_by_enabled'?: boolean | string;
  'login-ui.auth_switch_link_enabled'?: boolean | string;
  'login-ui.topbar_position'?: string;
  'login-ui.theme_toggle_enabled'?: boolean | string;
  'login-ui.language_select_enabled'?: boolean | string;
  'login-ui.language_switcher_position'?: string;
  'login-ui.header_style'?: string;
  'login-ui.footer_style'?: string;
  'login-ui.header_align'?: string;
  'login-ui.footer_align'?: string;
  'login-ui.split_frame'?: string;
  'login-ui.form_frame'?: string;
  'login-ui.split_panel_side'?: string;
  'login-ui.split_panel_width'?: string;
  'login-ui.split_background_mode'?: string;
  'login-ui.login_panel_background_color'?: string;
  'login-ui.login_panel_background_gradient_color'?: string;
  'login-ui.login_panel_background_opacity'?: number | string;
  'login-ui.login_panel_background_grayscale'?: boolean | string;
  'login-ui.brand_content_mode'?: string;
  'login-ui.brand_position'?: string;
  'login-ui.brand_align'?: string;
  'login-ui.header_text'?: string;
  'login-ui.text_localizations'?: string;
  'login-ui.footer_text'?: string;
  'login-ui.footer_links'?: string;
  'login-ui.custom_blocks'?: string;
  'login-ui.custom_themes'?: string;
}

interface AuthenticationMethodKVSettings {
  'authentication-methods.cache_ttl'?: number;
  'authentication-methods.passkey.enabled'?: boolean | string;
  'authentication-methods.passkey.login_enabled'?: boolean | string;
  'authentication-methods.passkey.signup_enabled'?: boolean | string;
  'authentication-methods.passkey.reauth_enabled'?: boolean | string;
  'authentication-methods.passkey.account_link_enabled'?: boolean | string;
  'authentication-methods.email_otp.enabled'?: boolean | string;
  'authentication-methods.email_otp.login_enabled'?: boolean | string;
  'authentication-methods.email_otp.signup_enabled'?: boolean | string;
  'authentication-methods.email_otp.reauth_enabled'?: boolean | string;
  'authentication-methods.email_otp.account_link_enabled'?: boolean | string;
  'authentication-methods.totp.enabled'?: boolean | string;
  'authentication-methods.totp.login_enabled'?: boolean | string;
  'authentication-methods.totp.signup_enabled'?: boolean | string;
  'authentication-methods.totp.reauth_enabled'?: boolean | string;
  'authentication-methods.totp.account_link_enabled'?: boolean | string;
  'authentication-methods.totp.preset'?: string;
  'authentication-methods.totp.default_acr'?: string;
  'authentication-methods.totp.requirement_policy'?: string | Record<string, unknown>;
  'authentication-methods.human_verification.provider'?: string;
  'authentication-methods.human_verification.login_enabled'?: boolean | string;
  'authentication-methods.human_verification.signup_enabled'?: boolean | string;
  'authentication-methods.human_verification.reauth_enabled'?: boolean | string;
  'authentication-methods.external_provider_usage'?: string | ExternalLoginProviderUsageConfig[];
  'authentication-methods.external_providers'?: string | ExternalLoginProviderConfig[];
}

interface DirectoryConnectorDiscoverySettings {
  enabled?: unknown;
  default_connector_id?: unknown;
  connectors?: unknown;
}

interface ExternalLoginProviderConfig {
  id?: string;
  name?: string;
  type?: string;
  startMode?: string;
  slug?: string;
  iconUrl?: string;
  iconName?: string;
  buttonColor?: string;
  buttonText?: string;
  startUrl?: string;
  enabled?: boolean;
  loginEnabled?: boolean;
  signupEnabled?: boolean;
  reauthEnabled?: boolean;
  accountLinkEnabled?: boolean;
}

interface ExternalLoginProviderUsageConfig {
  id?: string;
  providerId?: string;
  loginEnabled?: boolean;
  signupEnabled?: boolean;
  reauthEnabled?: boolean;
  accountLinkEnabled?: boolean;
}

/** The Login UI settings the sign-in page uses. */
interface LoginUIResolved {
  /** The saved lite logo when it passes the lite logo check, else null. */
  liteLogo: string | null;
  theme: UIConfig['theme'];
  themeFixed: boolean;
  template: LoginUITemplateId;
  palette: LoginUIPaletteId;
  fontFamily: UIConfig['pageTemplate']['fontFamily'];
  fontScale: UIConfig['pageTemplate']['fontScale'];
  backgroundColor: string;
  accentColor: string;
  titleColor: string;
  textColor: string;
  copyColor: string;
  formAreaColor: string;
  brandPanelBackgroundColor: string;
  fieldColor: string;
  secondaryButtonColor: string;
  themeToggleBackgroundColor: string;
  languageSelectBackgroundColor: string;
  linkColor: string;
  headerBackgroundColor: string;
  headerTextColor: string;
  footerBackgroundColor: string;
  footerTextColor: string;
  darkColors: LoginUIThemeColors;
  /** Whether a scope (platform, tenant or client) wrote the dark set, even an empty one. */
  darkColorsSet: boolean;
  darkImages: DarkImageUrls | null;
  darkImagesSet: boolean;
  brandName: string;
  headerName: string;
  logoUrl: string | null;
  faviconUrl: string | null;
  thumbnailUrl: string | null;
  logoDisplay: UIConfig['pageTemplate']['logoDisplay'];
  brandPanelLogoDisplay: UIConfig['pageTemplate']['brandPanelLogoDisplay'];
  logoLayout: UIConfig['pageTemplate']['logoLayout'];
  brandPanelTitle: string | null;
  brandPanelText: string | null;
  supportedLocales: string[];
  defaultLocale: string;
  primaryLocales: LoginUILocale[] | null;
  showEnglishLanguageNames: boolean;
  backgroundImageUrl: string | null;
  backgroundImageOpacity: number;
  backgroundImageDarkDim: number;
  loginPanelBackgroundDarkDim: number;
  brandPanelImageDarkDim: number;
  backgroundImageGrayscale: boolean;
  backgroundImageFilters: LoginUIImageFilter[];
  loginPanelBackgroundFilters: LoginUIImageFilter[];
  brandPanelImageFilters: LoginUIImageFilter[];
  loginPanelBackgroundImageUrl: string | null;
  brandPanelImageUrl: string | null;
  brandPanelImageOpacity: number;
  brandPanelImageGrayscale: boolean;
  customCss: string | null;
  headerEnabled: boolean;
  subtitleEnabled: boolean;
  footerEnabled: boolean;
  poweredByEnabled: boolean;
  authSwitchLinkEnabled: boolean;
  topbarPosition: UIConfig['pageTemplate']['topbarPosition'];
  themeToggleEnabled: boolean;
  languageSelectEnabled: boolean;
  languageSwitcherPosition: UIConfig['pageTemplate']['languageSwitcherPosition'];
  headerStyle: UIConfig['pageTemplate']['headerStyle'];
  footerStyle: UIConfig['pageTemplate']['footerStyle'];
  headerAlign: UIConfig['pageTemplate']['headerAlign'];
  footerAlign: UIConfig['pageTemplate']['footerAlign'];
  splitFrame: UIConfig['pageTemplate']['splitFrame'];
  formFrame: UIConfig['pageTemplate']['formFrame'];
  splitPanelSide: UIConfig['pageTemplate']['splitPanelSide'];
  splitPanelWidth: UIConfig['pageTemplate']['splitPanelWidth'];
  splitBackgroundMode: UIConfig['pageTemplate']['splitBackgroundMode'];
  loginPanelBackgroundColor: string;
  loginPanelBackgroundGradientColor: string;
  loginPanelBackgroundOpacity: number;
  loginPanelBackgroundGrayscale: boolean;
  brandContentMode: UIConfig['pageTemplate']['brandContentMode'];
  brandPosition: UIConfig['pageTemplate']['brandPosition'];
  brandAlign: UIConfig['pageTemplate']['brandAlign'];
  headerText: string | null;
  textLocalizations: LoginUITextLocalizations;
  footerText: string | null;
  footerLinks: Array<{ label: string; url: string }>;
  customBlocks: Array<{
    position: string;
    type: string;
    content: string;
    url?: string;
    alt?: string;
  }>;
}

/**
 * Safely parse a JSON string into an array, returning empty array on failure.
 * Validates that the result is actually an array.
 */
function safeParseJsonArray<T>(json: string | undefined): T[] {
  if (!json || typeof json !== 'string') return [];
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

const LOGIN_UI_TEXT_FIELDS = new Set([
  'tagline',
  'brandPanelTitle',
  'brandPanelText',
  'footerText',
  'loginTitle',
  'registrationTitle',
  'accountTitle',
]);

function safeParseTextLocalizations(
  json: string | undefined,
  fallback: LoginUITextLocalizations = {}
): LoginUITextLocalizations {
  if (!json || typeof json !== 'string') return fallback;
  try {
    const parsed: unknown = JSON.parse(json);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fallback;

    return Object.fromEntries(
      Object.entries(parsed)
        .filter(
          ([locale, value]) =>
            LOGIN_UI_LOCALES.includes(locale as (typeof LOGIN_UI_LOCALES)[number]) &&
            Boolean(value) &&
            typeof value === 'object' &&
            !Array.isArray(value)
        )
        .flatMap(([locale, value]) => {
          const localized = Object.fromEntries(
            Object.entries(value as Record<string, unknown>)
              .filter(
                ([field, text]) => LOGIN_UI_TEXT_FIELDS.has(field) && typeof text === 'string'
              )
              .map(([field, text]) => [field, (text as string).trim().slice(0, MAX_STRING_LENGTH)])
          );
          return Object.keys(localized).length > 0 ? [[locale, localized]] : [];
        })
    );
  } catch {
    return fallback;
  }
}

function readBoundedIntegerEnvValue(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.min(max, Math.max(min, Math.floor(parsed))) : fallback;
}

function resolveAuthenticationMethodsEdgeCacheTTL(env: Env): number {
  return readBoundedIntegerEnvValue(
    env.AUTHENTICATION_METHODS_EDGE_CACHE_TTL,
    DEFAULT_EDGE_CACHE_TTL,
    0,
    MAX_EDGE_CACHE_TTL
  );
}

function roundDurationMs(durationMs: number): number {
  return Math.round(durationMs * 100) / 100;
}

function sanitizeDiagnosticSessionId(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  return trimmed.replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, MAX_DIAGNOSTIC_SESSION_ID_LENGTH);
}

function createAuthenticationMethodsDiagnosticTiming(
  request: Request
): AuthenticationMethodsDiagnosticTiming {
  const sessionId = sanitizeDiagnosticSessionId(request.headers.get(DIAGNOSTIC_SESSION_ID_HEADER));
  return {
    enabled: Boolean(sessionId),
    sessionId,
    startedAt: performance.now(),
    spans: [],
    completed: false,
  };
}

function recordAuthenticationMethodsTiming(
  timing: AuthenticationMethodsDiagnosticTiming,
  name: string,
  startedAt: number
): void {
  if (!timing.enabled) return;
  timing.spans.push({
    name,
    durationMs: roundDurationMs(performance.now() - startedAt),
  });
}

async function measureAuthenticationMethodsTiming<T>(
  timing: AuthenticationMethodsDiagnosticTiming,
  name: string,
  operation: () => Promise<T>
): Promise<T> {
  const startedAt = performance.now();
  try {
    return await operation();
  } finally {
    recordAuthenticationMethodsTiming(timing, name, startedAt);
  }
}

function finalizeAuthenticationMethodsTiming(
  timing: AuthenticationMethodsDiagnosticTiming
): AuthenticationMethodsTimingSpan[] {
  if (!timing.enabled) return [];
  if (!timing.completed) {
    timing.spans.push({
      name: 'handler_total',
      durationMs: roundDurationMs(performance.now() - timing.startedAt),
    });
    timing.completed = true;
  }
  return timing.spans;
}

function buildServerTimingHeader(spans: AuthenticationMethodsTimingSpan[]): string {
  return spans.map((span) => `${span.name};dur=${span.durationMs}`).join(', ');
}

function attachAuthenticationMethodsDiagnosticHeaders(
  response: Response,
  timing: AuthenticationMethodsDiagnosticTiming,
  spans: AuthenticationMethodsTimingSpan[]
): Response {
  if (!timing.enabled || spans.length === 0) return response;
  const headers = new Headers(response.headers);
  headers.set('Server-Timing', buildServerTimingHeader(spans));
  if (timing.sessionId) {
    headers.set('X-Authrim-Diagnostic-Session-Id', timing.sessionId);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function emitAuthenticationMethodsDiagnosticLog(input: {
  log: AuthenticationMethodsDiagnosticLogger;
  timing: AuthenticationMethodsDiagnosticTiming;
  spans: AuthenticationMethodsTimingSpan[];
  tenantId: string;
  requestedClientId: string | null;
  cacheStatus: AuthenticationMethodsCacheStatus;
  edgeCacheEnabled: boolean;
  edgeCacheTTL: number;
}): void {
  if (!input.timing.enabled) return;
  input.log.info('Authentication methods diagnostics', {
    diagnosticSessionId: input.timing.sessionId,
    tenantId: input.tenantId,
    clientScoped: Boolean(input.requestedClientId),
    cacheStatus: input.cacheStatus,
    edgeCacheEnabled: input.edgeCacheEnabled,
    edgeCacheTTL: input.edgeCacheTTL,
    timingMs: Object.fromEntries(input.spans.map((span) => [span.name, span.durationMs])),
  });
}

function normalizeCacheKeyPart(value: string | null | undefined, fallback: string): string {
  const normalized = value?.trim().toLowerCase();
  return normalized || fallback;
}

function buildAuthenticationMethodsEdgeCacheRequest(input: {
  tenantId: string;
  forwardedHost: string | null;
  clientId: string | null;
  revision: string;
}): Request {
  const url = new URL(
    `/cache/authentication-methods/v2/shape-${AUTHENTICATION_METHODS_RESPONSE_SHAPE_VERSION}`,
    EDGE_CACHE_KEY_ORIGIN
  );
  url.searchParams.set('tenant', input.tenantId);
  url.searchParams.set('host', normalizeCacheKeyPart(input.forwardedHost, '__unknown_host__'));
  url.searchParams.set('client', input.clientId?.trim() || '__tenant__');
  url.searchParams.set('revision', input.revision);
  return new Request(url.toString(), { method: 'GET' });
}

function getAuthenticationMethodsCacheTag(tenantId: string): string {
  const safeTenantId = tenantId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 128) || 'unknown';
  return `authrim-authentication-methods,authrim-authentication-methods-tenant-${safeTenantId}`;
}

function buildAuthenticationMethodsHeaders(input: {
  tenantId: string;
  cacheTTL: number;
  edgeCacheTTL: number;
  cacheStatus: AuthenticationMethodsCacheStatus;
  /** Made without part of the answer (the SAML switch could not be read): kept nowhere. */
  degraded?: boolean;
}): Headers {
  if (input.degraded) {
    // no-store is what the router and the CDN honour; no Cache-Tag, so nothing is tagged to keep.
    return new Headers({
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'Cloudflare-CDN-Cache-Control': 'no-store',
      'X-Authrim-Authentication-Methods-Cache': input.cacheStatus,
      'X-Authrim-Authentication-Methods-Client-TTL': '0',
    });
  }
  const headers = new Headers({
    'Content-Type': 'application/json',
    'Cache-Control': `public, max-age=${input.cacheTTL}`,
    'X-Authrim-Authentication-Methods-Cache': input.cacheStatus,
    'X-Authrim-Authentication-Methods-Client-TTL': String(input.cacheTTL),
  });
  if (input.edgeCacheTTL > 0) {
    headers.set('Cloudflare-CDN-Cache-Control', `public, max-age=${input.edgeCacheTTL}`);
    headers.set('Cache-Tag', getAuthenticationMethodsCacheTag(input.tenantId));
  }
  return headers;
}

function buildAuthenticationMethodsJsonResponse(
  tenantId: string,
  body: AuthenticationMethodsResponse,
  cacheTTL: number,
  edgeCacheTTL: number,
  cacheStatus: AuthenticationMethodsCacheStatus,
  degraded = false
): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: buildAuthenticationMethodsHeaders({
      tenantId,
      cacheTTL,
      edgeCacheTTL,
      cacheStatus,
      degraded,
    }),
  });
}

function getDefaultEdgeCache(): AuthenticationMethodsEdgeCache | null {
  const candidate = (
    globalThis as unknown as {
      caches?: { default?: AuthenticationMethodsEdgeCache };
    }
  ).caches?.default;
  return candidate ?? null;
}

function getWaitUntilExecutionContext(
  c: Context<{ Bindings: Env }>
): WaitUntilExecutionContext | null {
  try {
    return (c as unknown as { executionCtx?: WaitUntilExecutionContext }).executionCtx ?? null;
  } catch {
    return null;
  }
}

async function putAuthenticationMethodsEdgeCache(
  c: Context<{ Bindings: Env }>,
  cache: AuthenticationMethodsEdgeCache,
  request: Request,
  response: Response,
  edgeCacheTTL: number
): Promise<void> {
  const cacheable = new Response(response.body, response);
  cacheable.headers.set('Cache-Control', `public, max-age=${edgeCacheTTL}`);
  const put = cache.put(request, cacheable).catch((error) => {
    getLogger(c)
      .module('LOGIN-METHODS')
      .warn('Failed to store authentication methods edge cache', {}, error as Error);
  });
  const executionCtx = getWaitUntilExecutionContext(c);
  if (executionCtx) {
    executionCtx.waitUntil(put);
    return;
  }
  await put;
}

function cloneCachedAuthenticationMethodsResponse(
  tenantId: string,
  cached: Response,
  edgeCacheTTL: number
): Response {
  const cacheTTL = Math.max(
    0,
    Math.floor(Number(cached.headers.get('X-Authrim-Authentication-Methods-Client-TTL')) || 60)
  );
  return new Response(cached.body, {
    status: cached.status,
    statusText: cached.statusText,
    headers: buildAuthenticationMethodsHeaders({
      tenantId,
      cacheTTL,
      edgeCacheTTL,
      cacheStatus: 'hit',
    }),
  });
}

function readEnum<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && allowed.includes(value as T) ? (value as T) : fallback;
}

async function readAuthenticationMethodKVSettings(
  env: Env,
  tenantId: string
): Promise<AuthenticationMethodKVSettings | null> {
  try {
    const kvJson = await env.SETTINGS?.get(`settings:tenant:${tenantId}:authentication-methods`);
    return kvJson ? (JSON.parse(kvJson) as AuthenticationMethodKVSettings) : null;
  } catch {
    return null;
  }
}

function readBoolean(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return fallback;
}

function readNonEmptyString(value: unknown, fallback: string | null = null): string | null {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, MAX_STRING_LENGTH) : fallback;
}

/** `#rgb`, `#rrggbb` or `#rrggbbaa` (the last one carries an alpha channel), rgb()/rgba() or a name. */
function readHeaderName(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  return value.trim().slice(0, MAX_STRING_LENGTH);
}

/** `#rgb`, `#rrggbb` or `#rrggbbaa` (the last carries alpha), rgb()/rgba() or a colour name. */
/**
 * A colour of a theme read as the shared module checks it (the same rule for its dark-mode value,
 * the Login UI and the admin console), so a value one refuses is refused by all.
 */
function readThemeColor(name: LoginUIThemeColorName, value: unknown, fallback: string): string {
  return isValidLoginUIThemeColor(name, value) ? (value as string).trim() : fallback;
}

function readSafeColor(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (/^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/iu.test(trimmed)) return trimmed;
  if (/^rgb[a]?\(\s*[0-9.,%\s]+\)$/iu.test(trimmed)) return trimmed;
  if (/^[a-z]{3,20}$/iu.test(trimmed)) return trimmed;
  return fallback;
}

/**
 * An accent the Login UI applies (ar-login-ui accent-text.ts): `#rgb`, `#rrggbb` or rgb()/rgba() with
 * 0-255 channels. Anything else falls back to the parent scope here, rather than reaching the page and
 * being dropped there for the theme's own accent, so the API, the pages and the admin preview agree.
 */
function readAccentColor(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/iu.test(trimmed)) return trimmed;
  const rgb = trimmed.match(
    /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*(?:0|1|0?\.\d+))?\s*\)$/iu
  );
  if (rgb && [rgb[1], rgb[2], rgb[3]].every((channel) => Number(channel) <= 255)) return trimmed;
  return fallback;
}

/**
 * A picture's filters with its older grayscale switch folded in: a full grayscale filter first
 * (the switch was applied before any filter), unless the filters have a grayscale of their own.
 */
function withLegacyGrayscale(
  filters: readonly LoginUIImageFilter[],
  grayscale: boolean
): LoginUIImageFilter[] {
  return grayscale && !filters.some((filter) => filter.name === 'grayscale')
    ? [{ name: 'grayscale', value: 100 }, ...filters]
    : [...filters];
}

function readBoundedNumber(value: unknown, fallback: number, min: number, max: number): number {
  // Number('') and Number('  ') are 0, which would read an empty stored value as the minimum.
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : NaN;
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function readCustomCss(value: unknown, fallback: string | null): string | null {
  const validation = validateLoginUICustomCss(value);
  return validation.valid ? validation.sanitizedCss : fallback;
}

/** The palette a deprecated `login-ui.theme_template` value stands for. */
const LEGACY_THEME_TEMPLATE_PALETTE: Record<string, LoginUIPaletteId> = {
  classic: 'classic',
  clean: 'clean',
  'split-brand-panel': 'clean',
  // The old Full-bleed glass look is now the Swiss Grid palette; `glass` is a new palette.
  'fullbleed-glass': 'swiss-grid',
};

/**
 * The template: `login-ui.template` when set, else derived from the deprecated
 * `login-ui.page_layout` (split_panel is split, anything else standard), else the inherited value.
 */
function readTemplate(
  kvSettings: LoginUIKVSettings,
  fallback: LoginUITemplateId
): LoginUITemplateId {
  const configured = readEnum<LoginUITemplateId | ''>(
    kvSettings['login-ui.template'],
    LOGIN_UI_TEMPLATE_IDS,
    ''
  );
  if (configured) return configured;
  const legacyLayout = kvSettings['login-ui.page_layout'];
  if (typeof legacyLayout === 'string' && legacyLayout) {
    return legacyLayout === 'split_panel' ? 'split' : 'standard';
  }
  return fallback;
}

/**
 * The palette: `login-ui.palette` when it names a built-in, else derived from the deprecated
 * `login-ui.theme_template`, else the inherited value (the default `clean` at the root).
 */
function readPalette(kvSettings: LoginUIKVSettings, fallback: LoginUIPaletteId): LoginUIPaletteId {
  const configured = kvSettings['login-ui.palette'];
  if (
    typeof configured === 'string' &&
    (LOGIN_UI_PALETTE_IDS as readonly string[]).includes(configured)
  ) {
    return configured as LoginUIPaletteId;
  }
  const legacyTemplate = kvSettings['login-ui.theme_template'];
  if (
    typeof legacyTemplate === 'string' &&
    Object.hasOwn(LEGACY_THEME_TEMPLATE_PALETTE, legacyTemplate)
  ) {
    return LEGACY_THEME_TEMPLATE_PALETTE[legacyTemplate];
  }
  return fallback;
}

/**
 * The dark-mode colours a resolved Login UI serves. A Login UI fixed to dark mode for which no
 * scope ever wrote a dark set chose its colours for dark mode before there was one: its light
 * colours (as they are served, by their own rules) are its dark ones, as the admin console opens
 * such a theme too. Otherwise a dark colour not set follows the palette's dark colour.
 */
function servedDarkColors(resolved: LoginUIResolved): LoginUIThemeColors {
  return resolved.theme === 'dark' && !resolved.darkColorsSet
    ? lightColorsAsDark(resolved)
    : { ...resolved.darkColors };
}

function readDarkImages(value: unknown): DarkImageUrls {
  const empty: DarkImageUrls = { logoUrl: null };
  if (typeof value !== 'string' || value.length > 12_288) return empty;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return empty;
    const images = parsed as Record<string, unknown>;
    const safe = (url: unknown) =>
      typeof url === 'string' && isValidLoginUIImageUrl(url) ? url : null;
    // Older themes also named dark page and form-area pictures: those are no longer apart.
    return { logoUrl: safe(images.logo) };
  } catch {
    return empty;
  }
}

/** The light colours of a resolved Login UI, as dark-mode colours. */
function lightColorsAsDark(resolved: LoginUIResolved): LoginUIThemeColors {
  const light: Record<LoginUIThemeColorName, string> = {
    background: resolved.backgroundColor,
    form_area: resolved.formAreaColor,
    brand_panel_background: resolved.brandPanelBackgroundColor,
    accent: resolved.accentColor,
    link: resolved.linkColor,
    title: resolved.titleColor,
    text: resolved.textColor,
    copy: resolved.copyColor,
    field: resolved.fieldColor,
    secondary_button: resolved.secondaryButtonColor,
    theme_toggle_background: resolved.themeToggleBackgroundColor,
    language_select_background: resolved.languageSelectBackgroundColor,
    header_background: resolved.headerBackgroundColor,
    header_text: resolved.headerTextColor,
    footer_background: resolved.footerBackgroundColor,
    footer_text: resolved.footerTextColor,
  };
  const dark: LoginUIThemeColors = {};
  for (const name of LOGIN_UI_THEME_COLOR_NAMES) if (light[name]) dark[name] = light[name];
  return dark;
}

function resolveLoginUIFromKVSettings(
  kvSettings: LoginUIKVSettings,
  defaults: LoginUIResolved
): LoginUIResolved {
  const configuredSupportedLocales = kvSettings['login-ui.supported_locales']
    ? kvSettings['login-ui.supported_locales']
        .split(',')
        .map((locale) => locale.trim())
        .filter((locale) => LOGIN_UI_LOCALES.includes(locale as (typeof LOGIN_UI_LOCALES)[number]))
        .filter((locale, index, locales) => locales.indexOf(locale) === index)
    : defaults.supportedLocales;
  const supportedLocales = isLegacyDefaultLoginUILocaleSet(configuredSupportedLocales)
    ? [...LOGIN_UI_LOCALES]
    : configuredSupportedLocales;
  const safeSupportedLocales =
    supportedLocales.length > 0 ? supportedLocales : defaults.supportedLocales;
  const configuredDefaultLocale = kvSettings['login-ui.default_locale'];
  const configuredPrimaryLocales = Object.prototype.hasOwnProperty.call(
    kvSettings,
    'login-ui.primary_locales'
  )
    ? parseConfiguredPrimaryLoginUILocales(kvSettings['login-ui.primary_locales'])
    : defaults.primaryLocales;

  const resolved: LoginUIResolved = {
    theme: readEnum(kvSettings['login-ui.theme'], ['auto', 'light', 'dark'], defaults.theme),
    themeFixed: readBoolean(kvSettings['login-ui.theme_fixed'], defaults.themeFixed),
    template: readTemplate(kvSettings, defaults.template),
    palette: readPalette(kvSettings, defaults.palette),
    fontFamily: readEnum(
      kvSettings['login-ui.font_family'],
      ['system', 'rounded', 'serif', 'mono'],
      defaults.fontFamily
    ),
    fontScale: readEnum(
      kvSettings['login-ui.font_scale'],
      ['compact', 'comfortable', 'spacious'],
      defaults.fontScale
    ),
    backgroundColor: readSafeColor(
      kvSettings['login-ui.background_color'],
      defaults.backgroundColor
    ),
    accentColor: readAccentColor(kvSettings['login-ui.accent_color'], defaults.accentColor),
    titleColor: readSafeColor(kvSettings['login-ui.title_color'], defaults.titleColor),
    textColor: readSafeColor(kvSettings['login-ui.text_color'], defaults.textColor),
    copyColor: readSafeColor(kvSettings['login-ui.copy_color'], defaults.copyColor),
    formAreaColor: readSafeColor(kvSettings['login-ui.form_area_color'], defaults.formAreaColor),
    brandPanelBackgroundColor: readThemeColor(
      'brand_panel_background',
      kvSettings['login-ui.brand_panel_background_color'],
      defaults.brandPanelBackgroundColor
    ),
    fieldColor: readSafeColor(kvSettings['login-ui.field_color'], defaults.fieldColor),
    secondaryButtonColor: readSafeColor(
      kvSettings['login-ui.secondary_button_color'],
      defaults.secondaryButtonColor
    ),
    themeToggleBackgroundColor: readThemeColor(
      'theme_toggle_background',
      kvSettings['login-ui.theme_toggle_background_color'],
      defaults.themeToggleBackgroundColor
    ),
    languageSelectBackgroundColor: readThemeColor(
      'language_select_background',
      kvSettings['login-ui.language_select_background_color'],
      defaults.languageSelectBackgroundColor
    ),
    linkColor: readThemeColor('link', kvSettings['login-ui.link_color'], defaults.linkColor),
    headerBackgroundColor: readThemeColor(
      'header_background',
      kvSettings['login-ui.header_background_color'],
      defaults.headerBackgroundColor
    ),
    headerTextColor: readThemeColor(
      'header_text',
      kvSettings['login-ui.header_text_color'],
      defaults.headerTextColor
    ),
    footerBackgroundColor: readThemeColor(
      'footer_background',
      kvSettings['login-ui.footer_background_color'],
      defaults.footerBackgroundColor
    ),
    footerTextColor: readThemeColor(
      'footer_text',
      kvSettings['login-ui.footer_text_color'],
      defaults.footerTextColor
    ),
    darkColors:
      kvSettings['login-ui.dark_colors'] === undefined
        ? { ...defaults.darkColors }
        : parseLoginUIDarkColors(kvSettings['login-ui.dark_colors']),
    darkColorsSet: defaults.darkColorsSet || kvSettings['login-ui.dark_colors'] !== undefined,
    darkImages:
      kvSettings['login-ui.dark_images'] === undefined
        ? defaults.darkImages
        : readDarkImages(kvSettings['login-ui.dark_images']),
    darkImagesSet: defaults.darkImagesSet || kvSettings['login-ui.dark_images'] !== undefined,
    brandName: kvSettings['login-ui.brand_name'] || defaults.brandName,
    headerName: readHeaderName(kvSettings['login-ui.header_name'], defaults.headerName),
    liteLogo: checkLiteLogoDataUri(kvSettings['login-ui.lite_logo']).ok
      ? kvSettings['login-ui.lite_logo']!
      : defaults.liteLogo,
    logoUrl: isValidLoginUIImageUrl(kvSettings['login-ui.logo_url'])
      ? kvSettings['login-ui.logo_url']!
      : defaults.logoUrl,
    faviconUrl: isValidLoginUIImageUrl(kvSettings['login-ui.favicon_url'])
      ? kvSettings['login-ui.favicon_url']!
      : defaults.faviconUrl,
    thumbnailUrl: isValidLoginUIImageUrl(kvSettings['login-ui.thumbnail_url'])
      ? kvSettings['login-ui.thumbnail_url']!
      : defaults.thumbnailUrl,
    logoDisplay: readEnum(
      kvSettings['login-ui.logo_display'],
      ['auto', 'image', 'text', 'hidden'],
      defaults.logoDisplay
    ),
    brandPanelLogoDisplay: readEnum(
      kvSettings['login-ui.brand_panel_logo_display'],
      ['inherit', 'auto', 'image', 'text', 'hidden'],
      defaults.brandPanelLogoDisplay
    ),
    logoLayout: readEnum(kvSettings['login-ui.logo_layout'], ['stack', 'row'], defaults.logoLayout),
    brandPanelTitle: readNonEmptyString(
      kvSettings['login-ui.brand_panel_title'],
      defaults.brandPanelTitle
    ),
    brandPanelText: readNonEmptyString(
      kvSettings['login-ui.brand_panel_text'],
      defaults.brandPanelText
    ),
    supportedLocales: safeSupportedLocales,
    defaultLocale:
      typeof configuredDefaultLocale === 'string' &&
      safeSupportedLocales.includes(configuredDefaultLocale)
        ? configuredDefaultLocale
        : safeSupportedLocales.includes(defaults.defaultLocale)
          ? defaults.defaultLocale
          : (safeSupportedLocales[0] ?? DEFAULT_UI_CONFIG.defaultLocale),
    primaryLocales: configuredPrimaryLocales,
    showEnglishLanguageNames: readBoolean(
      kvSettings['login-ui.show_english_language_names'],
      defaults.showEnglishLanguageNames
    ),
    backgroundImageUrl: isValidLoginUIImageUrl(kvSettings['login-ui.background_image_url'])
      ? kvSettings['login-ui.background_image_url']!
      : defaults.backgroundImageUrl,
    backgroundImageOpacity: readBoundedNumber(
      kvSettings['login-ui.background_image_opacity'],
      defaults.backgroundImageOpacity,
      0,
      100
    ),
    backgroundImageDarkDim: readBoundedNumber(
      kvSettings['login-ui.background_image_dark_dim'],
      defaults.backgroundImageDarkDim,
      0,
      100
    ),
    loginPanelBackgroundDarkDim: readBoundedNumber(
      kvSettings['login-ui.login_panel_background_dark_dim'],
      defaults.loginPanelBackgroundDarkDim,
      0,
      100
    ),
    brandPanelImageDarkDim: readBoundedNumber(
      kvSettings['login-ui.brand_panel_image_dark_dim'],
      defaults.brandPanelImageDarkDim,
      0,
      100
    ),
    backgroundImageGrayscale: readBoolean(
      kvSettings['login-ui.background_image_grayscale'],
      defaults.backgroundImageGrayscale
    ),
    backgroundImageFilters:
      kvSettings['login-ui.background_image_filters'] === undefined
        ? defaults.backgroundImageFilters
        : parseLoginUIImageFilters(kvSettings['login-ui.background_image_filters']),
    loginPanelBackgroundFilters:
      kvSettings['login-ui.login_panel_background_filters'] === undefined
        ? defaults.loginPanelBackgroundFilters
        : parseLoginUIImageFilters(kvSettings['login-ui.login_panel_background_filters']),
    brandPanelImageFilters:
      kvSettings['login-ui.brand_panel_image_filters'] === undefined
        ? defaults.brandPanelImageFilters
        : parseLoginUIImageFilters(kvSettings['login-ui.brand_panel_image_filters']),
    loginPanelBackgroundImageUrl: isValidLoginUIImageUrl(
      kvSettings['login-ui.login_panel_background_image_url']
    )
      ? kvSettings['login-ui.login_panel_background_image_url']!
      : defaults.loginPanelBackgroundImageUrl,
    brandPanelImageUrl: isValidLoginUIImageUrl(kvSettings['login-ui.brand_panel_image_url'])
      ? kvSettings['login-ui.brand_panel_image_url']!
      : defaults.brandPanelImageUrl,
    brandPanelImageOpacity: readBoundedNumber(
      kvSettings['login-ui.brand_panel_image_opacity'],
      defaults.brandPanelImageOpacity,
      0,
      100
    ),
    brandPanelImageGrayscale: readBoolean(
      kvSettings['login-ui.brand_panel_image_grayscale'],
      defaults.brandPanelImageGrayscale
    ),
    customCss: readCustomCss(kvSettings['login-ui.custom_css'], defaults.customCss),
    headerEnabled: readBoolean(kvSettings['login-ui.header_enabled'], defaults.headerEnabled),
    subtitleEnabled: readBoolean(kvSettings['login-ui.subtitle_enabled'], defaults.subtitleEnabled),
    footerEnabled: readBoolean(kvSettings['login-ui.footer_enabled'], defaults.footerEnabled),
    poweredByEnabled: readBoolean(
      kvSettings['login-ui.powered_by_enabled'],
      defaults.poweredByEnabled
    ),
    authSwitchLinkEnabled: readBoolean(
      kvSettings['login-ui.auth_switch_link_enabled'],
      defaults.authSwitchLinkEnabled
    ),
    topbarPosition: readEnum(
      kvSettings['login-ui.topbar_position'],
      LOGIN_UI_TOPBAR_POSITIONS,
      readEnum(
        kvSettings['login-ui.language_switcher_position'],
        ['below_card', 'top_right', 'hidden'],
        defaults.topbarPosition
      )
    ),
    themeToggleEnabled: readBoolean(
      kvSettings['login-ui.theme_toggle_enabled'],
      defaults.themeToggleEnabled
    ),
    languageSelectEnabled: readBoolean(
      kvSettings['login-ui.language_select_enabled'],
      defaults.languageSelectEnabled
    ),
    languageSwitcherPosition: readEnum(
      kvSettings['login-ui.language_switcher_position'],
      ['below_card', 'top_right', 'hidden'],
      defaults.languageSwitcherPosition
    ),
    headerStyle: readEnum(
      kvSettings['login-ui.header_style'],
      ['center', 'bar'],
      defaults.headerStyle
    ),
    footerStyle: readEnum(
      kvSettings['login-ui.footer_style'],
      ['simple', 'bar'],
      defaults.footerStyle
    ),
    headerAlign: readEnum(
      kvSettings['login-ui.header_align'],
      LOGIN_UI_BAR_ALIGNS,
      defaults.headerAlign
    ),
    footerAlign: readEnum(
      kvSettings['login-ui.footer_align'],
      LOGIN_UI_BAR_ALIGNS,
      defaults.footerAlign
    ),
    splitFrame: readEnum(kvSettings['login-ui.split_frame'], ['full', 'card'], defaults.splitFrame),
    formFrame: readEnum(kvSettings['login-ui.form_frame'], ['full', 'card'], defaults.formFrame),
    splitPanelSide: readEnum(
      kvSettings['login-ui.split_panel_side'],
      ['left', 'right'],
      defaults.splitPanelSide
    ),
    splitPanelWidth: readEnum(
      kvSettings['login-ui.split_panel_width'],
      ['narrow', 'wide'],
      defaults.splitPanelWidth
    ),
    splitBackgroundMode: readEnum(
      kvSettings['login-ui.split_background_mode'],
      ['shared', 'brand', 'panel'],
      defaults.splitBackgroundMode
    ),
    loginPanelBackgroundColor: readSafeColor(
      kvSettings['login-ui.login_panel_background_color'],
      defaults.loginPanelBackgroundColor
    ),
    loginPanelBackgroundGradientColor: readSafeColor(
      kvSettings['login-ui.login_panel_background_gradient_color'],
      defaults.loginPanelBackgroundGradientColor
    ),
    loginPanelBackgroundOpacity: readBoundedNumber(
      kvSettings['login-ui.login_panel_background_opacity'],
      defaults.loginPanelBackgroundOpacity,
      0,
      100
    ),
    loginPanelBackgroundGrayscale: readBoolean(
      kvSettings['login-ui.login_panel_background_grayscale'],
      defaults.loginPanelBackgroundGrayscale
    ),
    brandContentMode: readEnum(
      kvSettings['login-ui.brand_content_mode'],
      ['logo_copy', 'logo', 'none'],
      defaults.brandContentMode
    ),
    brandPosition: readEnum(
      kvSettings['login-ui.brand_position'],
      ['top', 'center', 'bottom'],
      defaults.brandPosition
    ),
    brandAlign: readEnum(
      kvSettings['login-ui.brand_align'],
      ['left', 'center', 'right'],
      defaults.brandAlign
    ),
    headerText: kvSettings['login-ui.header_text'] || defaults.headerText,
    textLocalizations:
      kvSettings['login-ui.text_localizations'] === undefined
        ? defaults.textLocalizations
        : safeParseTextLocalizations(
            kvSettings['login-ui.text_localizations'],
            defaults.textLocalizations
          ),
    footerText: kvSettings['login-ui.footer_text'] || defaults.footerText,
    footerLinks:
      kvSettings['login-ui.footer_links'] === undefined
        ? defaults.footerLinks
        : safeParseJsonArray<{ label: string; url: string }>(kvSettings['login-ui.footer_links']),
    customBlocks:
      kvSettings['login-ui.custom_blocks'] === undefined
        ? defaults.customBlocks
        : safeParseJsonArray<{
            position: string;
            type: string;
            content: string;
            url?: string;
            alt?: string;
          }>(kvSettings['login-ui.custom_blocks']),
  };
  return resolved;
}

async function applyClientLoginUIOverride(
  env: Env,
  tenantId: string,
  clientId: string | null | undefined,
  base: LoginUIResolved
): Promise<LoginUIResolved> {
  if (
    !clientId ||
    clientId.length > VALIDATION_LIMITS.CLIENT_ID_MAX_LENGTH ||
    !/^[A-Za-z0-9._:-]+$/u.test(clientId)
  ) {
    return base;
  }
  try {
    const kvJson = await env.SETTINGS?.get(`settings:client:${tenantId}:${clientId}:login-ui`);
    if (!kvJson) return base;
    return resolveLoginUIFromKVSettings(JSON.parse(kvJson) as LoginUIKVSettings, base);
  } catch {
    return base;
  }
}

/**
 * Login UI settings: the client's, else the tenant's, else the platform's, else the defaults.
 */
async function getLoginUISettings(
  env: Env,
  tenantId: string,
  clientId?: string | null
): Promise<LoginUIResolved> {
  const defaults: LoginUIResolved = {
    liteLogo: null,
    theme: DEFAULT_UI_CONFIG.theme,
    themeFixed: DEFAULT_UI_CONFIG.themeFixed,
    template: DEFAULT_UI_CONFIG.pageTemplate.template,
    palette: DEFAULT_UI_CONFIG.pageTemplate.palette,
    fontFamily: DEFAULT_UI_CONFIG.pageTemplate.fontFamily,
    fontScale: DEFAULT_UI_CONFIG.pageTemplate.fontScale,
    backgroundColor: DEFAULT_UI_CONFIG.pageTemplate.backgroundColor,
    accentColor: DEFAULT_UI_CONFIG.pageTemplate.accentColor,
    titleColor: DEFAULT_UI_CONFIG.pageTemplate.titleColor,
    textColor: DEFAULT_UI_CONFIG.pageTemplate.textColor,
    copyColor: DEFAULT_UI_CONFIG.pageTemplate.copyColor,
    formAreaColor: DEFAULT_UI_CONFIG.pageTemplate.formAreaColor,
    brandPanelBackgroundColor: DEFAULT_UI_CONFIG.pageTemplate.brandPanelBackgroundColor,
    fieldColor: DEFAULT_UI_CONFIG.pageTemplate.fieldColor,
    secondaryButtonColor: DEFAULT_UI_CONFIG.pageTemplate.secondaryButtonColor,
    themeToggleBackgroundColor: DEFAULT_UI_CONFIG.pageTemplate.themeToggleBackgroundColor,
    languageSelectBackgroundColor: DEFAULT_UI_CONFIG.pageTemplate.languageSelectBackgroundColor,
    linkColor: DEFAULT_UI_CONFIG.pageTemplate.linkColor,
    headerBackgroundColor: DEFAULT_UI_CONFIG.pageTemplate.headerBackgroundColor,
    headerTextColor: DEFAULT_UI_CONFIG.pageTemplate.headerTextColor,
    footerBackgroundColor: DEFAULT_UI_CONFIG.pageTemplate.footerBackgroundColor,
    footerTextColor: DEFAULT_UI_CONFIG.pageTemplate.footerTextColor,
    darkColors: { ...DEFAULT_UI_CONFIG.pageTemplate.darkColors },
    darkColorsSet: false,
    darkImages: null,
    darkImagesSet: false,
    brandName: DEFAULT_UI_CONFIG.branding.brandName,
    headerName: DEFAULT_UI_CONFIG.branding.headerName,
    logoUrl: DEFAULT_UI_CONFIG.branding.logoUrl,
    faviconUrl: DEFAULT_UI_CONFIG.branding.faviconUrl,
    thumbnailUrl: DEFAULT_UI_CONFIG.appearance.thumbnailUrl,
    logoDisplay: DEFAULT_UI_CONFIG.pageTemplate.logoDisplay,
    brandPanelLogoDisplay: DEFAULT_UI_CONFIG.pageTemplate.brandPanelLogoDisplay,
    logoLayout: DEFAULT_UI_CONFIG.pageTemplate.logoLayout,
    brandPanelTitle: DEFAULT_UI_CONFIG.pageTemplate.brandPanelTitle,
    brandPanelText: DEFAULT_UI_CONFIG.pageTemplate.brandPanelText,
    supportedLocales: [...DEFAULT_UI_CONFIG.supportedLocales],
    defaultLocale: DEFAULT_UI_CONFIG.defaultLocale,
    primaryLocales: null,
    showEnglishLanguageNames: DEFAULT_UI_CONFIG.showEnglishLanguageNames,
    backgroundImageUrl: DEFAULT_UI_CONFIG.appearance.backgroundImageUrl,
    backgroundImageOpacity: DEFAULT_UI_CONFIG.appearance.backgroundImageOpacity,
    backgroundImageDarkDim: DEFAULT_UI_CONFIG.appearance.backgroundImageDarkDim,
    loginPanelBackgroundDarkDim: DEFAULT_UI_CONFIG.appearance.loginPanelBackgroundDarkDim,
    brandPanelImageDarkDim: DEFAULT_UI_CONFIG.appearance.brandPanelImageDarkDim,
    backgroundImageGrayscale: DEFAULT_UI_CONFIG.appearance.backgroundImageGrayscale,
    backgroundImageFilters: [...DEFAULT_UI_CONFIG.appearance.backgroundImageFilters],
    loginPanelBackgroundFilters: [...DEFAULT_UI_CONFIG.appearance.loginPanelBackgroundImageFilters],
    brandPanelImageFilters: [...DEFAULT_UI_CONFIG.appearance.brandPanelImageFilters],
    loginPanelBackgroundImageUrl: DEFAULT_UI_CONFIG.appearance.loginPanelBackgroundImageUrl,
    brandPanelImageUrl: DEFAULT_UI_CONFIG.appearance.brandPanelImageUrl,
    brandPanelImageOpacity: DEFAULT_UI_CONFIG.appearance.brandPanelImageOpacity,
    brandPanelImageGrayscale: DEFAULT_UI_CONFIG.appearance.brandPanelImageGrayscale,
    customCss: DEFAULT_UI_CONFIG.appearance.customCss,
    headerEnabled: DEFAULT_UI_CONFIG.pageTemplate.headerEnabled,
    subtitleEnabled: DEFAULT_UI_CONFIG.pageTemplate.subtitleEnabled,
    footerEnabled: DEFAULT_UI_CONFIG.pageTemplate.footerEnabled,
    poweredByEnabled: DEFAULT_UI_CONFIG.pageTemplate.poweredByEnabled,
    authSwitchLinkEnabled: DEFAULT_UI_CONFIG.pageTemplate.authSwitchLinkEnabled,
    topbarPosition: DEFAULT_UI_CONFIG.pageTemplate.topbarPosition,
    themeToggleEnabled: DEFAULT_UI_CONFIG.pageTemplate.themeToggleEnabled,
    languageSelectEnabled: DEFAULT_UI_CONFIG.pageTemplate.languageSelectEnabled,
    languageSwitcherPosition: DEFAULT_UI_CONFIG.pageTemplate.languageSwitcherPosition,
    headerStyle: DEFAULT_UI_CONFIG.pageTemplate.headerStyle,
    footerStyle: DEFAULT_UI_CONFIG.pageTemplate.footerStyle,
    headerAlign: DEFAULT_UI_CONFIG.pageTemplate.headerAlign,
    footerAlign: DEFAULT_UI_CONFIG.pageTemplate.footerAlign,
    splitFrame: DEFAULT_UI_CONFIG.pageTemplate.splitFrame,
    formFrame: DEFAULT_UI_CONFIG.pageTemplate.formFrame,
    splitPanelSide: DEFAULT_UI_CONFIG.pageTemplate.splitPanelSide,
    splitPanelWidth: DEFAULT_UI_CONFIG.pageTemplate.splitPanelWidth,
    splitBackgroundMode: DEFAULT_UI_CONFIG.pageTemplate.splitBackgroundMode,
    loginPanelBackgroundColor: DEFAULT_UI_CONFIG.pageTemplate.loginPanelBackgroundColor,
    loginPanelBackgroundGradientColor:
      DEFAULT_UI_CONFIG.pageTemplate.loginPanelBackgroundGradientColor,
    loginPanelBackgroundOpacity: DEFAULT_UI_CONFIG.pageTemplate.loginPanelBackgroundOpacity,
    loginPanelBackgroundGrayscale: DEFAULT_UI_CONFIG.pageTemplate.loginPanelBackgroundGrayscale,
    brandContentMode: DEFAULT_UI_CONFIG.pageTemplate.brandContentMode,
    brandPosition: DEFAULT_UI_CONFIG.pageTemplate.brandPosition,
    brandAlign: DEFAULT_UI_CONFIG.pageTemplate.brandAlign,
    headerText: DEFAULT_UI_CONFIG.appearance.headerText,
    textLocalizations: DEFAULT_UI_CONFIG.appearance.textLocalizations,
    footerText: DEFAULT_UI_CONFIG.appearance.footerText,
    footerLinks: [...DEFAULT_UI_CONFIG.appearance.footerLinks],
    customBlocks: [...DEFAULT_UI_CONFIG.appearance.customBlocks],
  };

  // Resolve settings-v2 from platform to tenant to client so the Admin UI scope
  // hierarchy is reflected by the public Login UI configuration.
  let inheritedDefaults = defaults;
  try {
    const platformJson = await env.SETTINGS?.get('settings:platform:login-ui');
    if (platformJson) {
      inheritedDefaults = resolveLoginUIFromKVSettings(
        JSON.parse(platformJson) as LoginUIKVSettings,
        defaults
      );
    }
  } catch {
    // Invalid platform settings do not prevent the tenant's settings from loading.
  }

  try {
    const kvJson = await env.SETTINGS?.get(`settings:tenant:${tenantId}:login-ui`);
    if (kvJson) {
      const kvSettings = JSON.parse(kvJson) as LoginUIKVSettings;
      return applyClientLoginUIOverride(
        env,
        tenantId,
        clientId,
        resolveLoginUIFromKVSettings(kvSettings, inheritedDefaults)
      );
    }
  } catch {
    // Invalid JSON — the platform's settings, else the defaults
  }

  return applyClientLoginUIOverride(env, tenantId, clientId, inheritedDefaults);
}

/**
 * Validate a URL string: must be HTTPS and within length limit
 */
function isValidHttpsUrl(url: string | undefined): boolean {
  if (!url || typeof url !== 'string') return false;
  if (url.length > MAX_URL_LENGTH) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function isValidLoginUIImageUrl(url: string | undefined): boolean {
  if (!url || typeof url !== 'string') return false;
  if (url.length > MAX_URL_LENGTH) return false;
  if (isLoginUiPresetAssetPath(url)) return true;
  if (url.startsWith('/api/assets/')) {
    return /^\/api\/assets\/[A-Za-z0-9_-]{1,128}\/login-ui\/(?:logo|background|panel-background|favicon|thumbnail)\/[A-Za-z0-9._-]+\.(?:gif|ico|jpe?g|png|webp)$/u.test(
      url
    );
  }
  return isValidHttpsUrl(url);
}

/**
 * Truncate a string to the max allowed length
 */
function truncateString(value: string | undefined, maxLen: number = MAX_STRING_LENGTH): string {
  if (!value || typeof value !== 'string') return '';
  return value.slice(0, maxLen);
}

function normalizeLoginProviderIconName(value: string | undefined): string | undefined {
  const normalized = value?.trim().toLowerCase();
  return normalized && LOGIN_PROVIDER_ICON_NAMES.has(normalized) ? normalized : undefined;
}

/**
 * Normalize provider types for the Login UI. Unknown future protocols remain displayable.
 */
function normalizeExternalProviderType(value: string | undefined): ExternalLoginProviderType {
  const normalized = value?.trim().toLowerCase();
  if (normalized === 'saml' || normalized === 'saml_idp' || normalized === 'saml_sp') {
    return 'saml';
  }
  if (normalized === 'vc' || normalized === 'openid4vc' || normalized === 'openid4vp') {
    return 'vc';
  }
  if (normalized === 'oauth2' || normalized === 'oauth') {
    return 'oauth2';
  }
  if (normalized === 'oidc' || normalized === 'openid_connect') {
    return 'oidc';
  }
  return normalized ? 'custom' : 'oidc';
}

function normalizeExternalStartMode(
  value: string | undefined,
  type: ExternalLoginProviderType
): ExternalLoginStartMode {
  const normalized = value?.trim().toLowerCase();
  if (
    normalized === 'oauth_redirect' ||
    normalized === 'oauth' ||
    normalized === 'oidc' ||
    normalized === 'oauth2'
  ) {
    return 'oauth_redirect';
  }
  if (normalized === 'saml_sp' || normalized === 'saml') {
    return 'saml_sp';
  }
  if (type === 'saml') return 'saml_sp';
  return 'oauth_redirect';
}

function isValidStartUrl(value: string | undefined): value is string {
  if (!value || typeof value !== 'string') return false;
  if (value.startsWith('//')) return false;
  try {
    const parsed = new URL(value, 'https://authrim.local');
    if (parsed.origin === 'https://authrim.local') {
      return value.startsWith('/');
    }
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function buildSAMLSPLoginStartUrl(providerId: string): string {
  const params = new URLSearchParams({ idp: providerId });
  return `/saml/sp/login?${params.toString()}`;
}

function getForwardedProto(request: Request): string {
  const headerValue = request.headers.get('X-Forwarded-Proto')?.split(',')[0]?.trim();
  if (headerValue === 'http' || headerValue === 'https') {
    return headerValue;
  }

  try {
    const protocol = new URL(request.url).protocol.replace(':', '');
    return protocol === 'http' || protocol === 'https' ? protocol : 'https';
  } catch {
    return 'https';
  }
}

function buildExternalIdpProviderHeaders(
  tenantId: string,
  request: Request
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'X-Tenant-Id': tenantId,
  };
  const forwardedHost = getRequestHost(request);
  if (forwardedHost) {
    headers['X-Authrim-Forwarded-Host'] = forwardedHost;
    headers['X-Forwarded-Host'] = forwardedHost;
    headers['X-Forwarded-Proto'] = getForwardedProto(request);
  }
  return headers;
}

function shouldFetchExternalLoginProviders(
  settings: AuthenticationMethodKVSettings | null
): boolean {
  // The same rule the sign-up prediction for prompt=create applies (ar-lib-core), so a provider
  // this API does not list is not counted as a way to sign up.
  return bridgeExternalProvidersListed(settings as Record<string, unknown> | null);
}

/**
 * Fetch enabled external login providers from ar-bridge via service binding.
 */
async function fetchExternalLoginProviders(
  env: Env,
  tenantId: string,
  request: Request
): Promise<ExternalLoginProvider[]> {
  if (!env.EXTERNAL_IDP) {
    return [];
  }

  try {
    const response = await env.EXTERNAL_IDP.fetch('https://external-idp/api/external/providers', {
      method: 'GET',
      headers: buildExternalIdpProviderHeaders(tenantId, request),
    });

    if (!response.ok) {
      return [];
    }

    const data = (await response.json()) as {
      providers?: Array<{
        id: string;
        slug?: string;
        name: string;
        providerType?: string;
        iconUrl?: string;
        iconName?: string;
        buttonColor?: string;
        buttonText?: string;
        autoLinkEmail?: boolean;
        enabled?: boolean;
      }>;
    };

    if (!Array.isArray(data.providers)) {
      return [];
    }

    return data.providers
      .filter((p) => p.enabled !== false)
      .filter((p) => p.id && typeof p.id === 'string' && p.name && typeof p.name === 'string')
      .slice(0, MAX_EXTERNAL_LOGIN_PROVIDERS)
      .map((p) => {
        const type = normalizeExternalProviderType(p.providerType);
        const id = truncateString(p.slug || p.id);
        return {
          id,
          stableId: p.id,
          name: truncateString(p.name),
          type,
          startMode: 'oauth_redirect',
          enabled: true,
          loginEnabled: true,
          signupEnabled: true,
          reauthEnabled: true,
          accountLinkEnabled: p.autoLinkEmail !== false,
          autoLinkEmail: p.autoLinkEmail !== false,
          slug: p.slug ? truncateString(p.slug) : undefined,
          iconUrl: isValidHttpsUrl(p.iconUrl) ? p.iconUrl : undefined,
          iconName: normalizeLoginProviderIconName(p.iconName),
          buttonColor: p.buttonColor ? truncateString(p.buttonColor, 50) : undefined,
          buttonText: p.buttonText ? truncateString(p.buttonText, 100) : undefined,
          startUrl: `/api/external/${encodeURIComponent(id)}/start`,
        };
      });
  } catch {
    return [];
  }
}

/**
 * Whether the tenant answers SAML (`federation.saml_enabled`). While it does not, the SAML
 * endpoints refuse every request, so no SAML sign-in is offered. When the switch cannot be read
 * none is offered either (the endpoints refuse then too), and `unreadable` keeps the caller from
 * caching that answer.
 */
async function readSAMLLoginAvailability(
  env: Env,
  tenantId: string
): Promise<{ enabled: boolean; unreadable: boolean }> {
  try {
    // Read fresh: this answer is kept for a long time under the current revision, so it must not
    // come from the settings cache of this isolate, which can still hold the value from before a change.
    return { enabled: await resolveSamlEnabled(env, tenantId, { fresh: true }), unreadable: false };
  } catch {
    return { enabled: false, unreadable: true };
  }
}

/** Providers that start a SAML sign-in, however they were registered. */
function isSAMLLoginProvider(provider: ExternalLoginProvider): boolean {
  return (
    provider.type === 'saml' ||
    provider.startMode === 'saml_sp' ||
    (provider.startUrl ?? '').toLowerCase().startsWith('/saml/')
  );
}

async function fetchSAMLLoginProviders(
  env: Env,
  tenantId: string
): Promise<ExternalLoginProvider[]> {
  try {
    const adapter = await resolveAuthCorePersistenceAdapterFromEnv(
      env,
      'authentication-methods-saml',
      {
        tenantId,
      }
    );
    const rows = await adapter.query<{ id: string; name: string; config_json: string }>(
      `SELECT id, name, config_json
       FROM external_identity_providers
       WHERE tenant_id = ? AND provider_type = 'saml_idp' AND enabled = 1
       ORDER BY name ASC
       LIMIT ?`,
      [tenantId, MAX_EXTERNAL_LOGIN_PROVIDERS]
    );

    return rows
      .filter((row) => row.id && row.name)
      .map((row) => ({
        id: `saml:${truncateString(row.id)}`,
        stableId: row.id,
        name: truncateString(row.name),
        type: 'saml',
        startMode: 'saml_sp',
        enabled: true,
        loginEnabled: true,
        signupEnabled: true,
        reauthEnabled: true,
        accountLinkEnabled: true,
        autoLinkEmail: true,
        iconUrl: getSAMLProviderLogoUrl(row.config_json),
        iconName: getSAMLProviderIconName(row.config_json),
        startUrl: buildSAMLSPLoginStartUrl(row.id),
      }));
  } catch {
    return [];
  }
}

/**
 * "Sign in through this federation": one entry per source that can serve IdPs to this tenant's
 * users (active, verified, automatic for the IdP role, not expired). The entry starts the SAML
 * federation hop, which leads to the institution picker or the source's Discovery Service. The
 * sign-in and sign-up switches are filed under `saml-federation:<sourceId>`, on by default;
 * re-authentication is not offered (it asks one known IdP for a new login).
 */
async function fetchSAMLFederationLoginSources(
  env: Env,
  tenantId: string
): Promise<ExternalLoginProvider[]> {
  try {
    const admin = requireDedicatedAdminDatabaseAdapter(
      env,
      'authentication-methods-saml-federation'
    );
    const rows = await admin.query<{
      id: string;
      display_name: string;
      protocol_payload_json: string | null;
      active_metadata_document_id: string | null;
      metadata_documents_json: string | null;
    }>(
      `SELECT s.id, s.display_name, s.protocol_payload_json,
              s.active_metadata_document_id, s.metadata_documents_json
         FROM federation_trust_sources s
        WHERE s.tenant_id = ? AND s.lifecycle_state = 'active'
          AND s.active_metadata_document_id IS NOT NULL
        ORDER BY s.display_name ASC, s.id ASC`,
      [tenantId]
    );
    return rows
      .filter((row) => {
        if (
          !row.id ||
          !row.display_name ||
          !row.active_metadata_document_id ||
          !isFederationSourceServable(row.protocol_payload_json, 'saml_idp')
        ) {
          return false;
        }
        try {
          const docs: unknown = row.metadata_documents_json
            ? JSON.parse(row.metadata_documents_json)
            : [];
          if (!Array.isArray(docs)) return false;
          return docs.some(
            (doc) =>
              doc &&
              typeof doc === 'object' &&
              (doc as Record<string, unknown>).id === row.active_metadata_document_id &&
              (doc as Record<string, unknown>).document_type ===
                'saml_aggregate_runtime_snapshot' &&
              (doc as Record<string, unknown>).validation_state === 'valid'
          );
        } catch {
          return false;
        }
      })
      .slice(0, MAX_EXTERNAL_LOGIN_PROVIDERS)
      .map((row) => ({
        id: `saml-federation:${truncateString(row.id)}`,
        stableId: row.id,
        name: truncateString(row.display_name),
        type: 'saml',
        startMode: 'saml_sp',
        enabled: true,
        loginEnabled: true,
        signupEnabled: true,
        reauthEnabled: false,
        accountLinkEnabled: true,
        autoLinkEmail: true,
        startUrl: buildSAMLFederationStartUrl(row.id),
      }));
  } catch {
    return [];
  }
}

function buildSAMLFederationStartUrl(sourceId: string): string {
  const params = new URLSearchParams({ federation: sourceId });
  return `/saml/sp/login?${params.toString()}`;
}

function getSAMLProviderLogoUrl(configJson: string): string | undefined {
  try {
    const config = JSON.parse(configJson) as { logoUrl?: string };
    return isValidHttpsUrl(config.logoUrl) ? config.logoUrl : undefined;
  } catch {
    return undefined;
  }
}

function getSAMLProviderIconName(configJson: string): string | undefined {
  try {
    const config = JSON.parse(configJson) as { iconName?: string };
    return normalizeLoginProviderIconName(config.iconName);
  } catch {
    return undefined;
  }
}

async function fetchConfiguredExternalLoginProviders(
  env: Env,
  tenantId: string
): Promise<ExternalLoginProvider[]> {
  try {
    const kvJson = await env.SETTINGS?.get(`settings:tenant:${tenantId}:authentication-methods`);
    if (!kvJson) return [];

    const kvSettings = JSON.parse(kvJson) as AuthenticationMethodKVSettings;
    const rawProviders = kvSettings['authentication-methods.external_providers'];
    const providers =
      typeof rawProviders === 'string'
        ? safeParseJsonArray<ExternalLoginProviderConfig>(rawProviders)
        : rawProviders;

    if (!Array.isArray(providers)) return [];

    return providers
      .filter((provider) => provider.enabled !== false)
      .filter(
        (provider) =>
          typeof provider.id === 'string' &&
          typeof provider.name === 'string' &&
          isValidStartUrl(provider.startUrl)
      )
      .slice(0, MAX_EXTERNAL_LOGIN_PROVIDERS)
      .map((provider) => {
        const type = normalizeExternalProviderType(provider.type);
        const legacyEnabled = provider.enabled !== false;
        const loginEnabled = normalizeBoolean(provider.loginEnabled, legacyEnabled);
        const signupEnabled = normalizeBoolean(provider.signupEnabled, legacyEnabled);
        const reauthEnabled = normalizeBoolean(provider.reauthEnabled, loginEnabled);
        const accountLinkEnabled = normalizeBoolean(provider.accountLinkEnabled, legacyEnabled);
        return {
          id: truncateString(provider.id),
          // A configured provider's id is the one its usage entry names.
          stableId: provider.id,
          name: truncateString(provider.name),
          type,
          startMode: normalizeExternalStartMode(provider.startMode, type),
          enabled: legacyEnabled && (loginEnabled || signupEnabled || reauthEnabled),
          loginEnabled,
          signupEnabled,
          reauthEnabled,
          accountLinkEnabled,
          autoLinkEmail: accountLinkEnabled,
          slug: provider.slug ? truncateString(provider.slug) : undefined,
          iconUrl: isValidHttpsUrl(provider.iconUrl) ? provider.iconUrl : undefined,
          iconName: normalizeLoginProviderIconName(provider.iconName),
          buttonColor: provider.buttonColor ? truncateString(provider.buttonColor, 50) : undefined,
          buttonText: provider.buttonText ? truncateString(provider.buttonText, 100) : undefined,
          startUrl: provider.startUrl,
        };
      })
      .filter((provider) => provider.enabled);
  } catch {
    return [];
  }
}

interface DirectoryPasswordResolved {
  enabled: boolean;
  label: string;
}

interface HumanVerificationPluginConfig extends Record<string, unknown> {
  siteKey?: unknown;
  secretKey?: unknown;
  failurePolicy?: unknown;
  widgetMode?: unknown;
}

interface BuiltInMethodsResolved {
  /** The settings (the tenant's, or the platform's layer) could not be read: defaults stand in. */
  unreadable?: boolean;
  passkeyLoginEnabled: boolean;
  passkeySignupEnabled: boolean;
  passkeyReauthEnabled: boolean;
  passkeyAccountLinkEnabled: boolean;
  emailCodeLoginEnabled: boolean;
  emailCodeSignupEnabled: boolean;
  emailCodeReauthEnabled: boolean;
  emailCodeAccountLinkEnabled: boolean;
  totpLoginEnabled: boolean;
  totpSignupEnabled: boolean;
  totpReauthEnabled: boolean;
  totpAccountLinkEnabled: boolean;
  totpPreset: 'compatible' | 'strong';
  totpDefaultAcr: string;
  totpRequirementMode: 'optional' | 'required';
}

export async function resolveBuiltInAuthenticationMethods(
  env: Env,
  tenantId: string
): Promise<BuiltInMethodsResolved> {
  try {
    const kvJson = await env.SETTINGS?.get(`settings:tenant:${tenantId}:authentication-methods`);
    const stored: unknown = kvJson ? JSON.parse(kvJson) : {};
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
      return { ...builtInAuthenticationMethodsFromSettings(null), unreadable: true };
    }
    // The platform's Default methods under the tenant's (default-profile-layer.ts).
    // Read afresh: this answer is cached under the current revision (up to a day), so it must not
    // be made from a platform document an isolate read before the change that bumped it.
    const layered = await layerTenantSettingsDocument(
      env,
      'authentication-methods',
      stored as Record<string, unknown>,
      { fresh: true }
    );
    return builtInAuthenticationMethodsFromSettings(layered);
  } catch {
    // Read as the defaults, and marked: an answer made from them is not cached.
    return { ...builtInAuthenticationMethodsFromSettings(null), unreadable: true };
  }
}

/**
 * The built-in methods an authentication-methods document turns on, with the defaults and the
 * older single switches applied. Takes the document, so a change can be judged before it is
 * saved (the lite Login UI guard).
 */
export function builtInAuthenticationMethodsFromSettings(
  kvSettings: AuthenticationMethodKVSettings | null
): BuiltInMethodsResolved {
  // Where the tenant sets none: passkeys on, email codes off.
  const passkeyDefault = true;
  const emailCodeDefault = false;
  const defaults: BuiltInMethodsResolved = {
    passkeyLoginEnabled: passkeyDefault,
    passkeySignupEnabled: passkeyDefault,
    passkeyReauthEnabled: passkeyDefault,
    passkeyAccountLinkEnabled: passkeyDefault,
    emailCodeLoginEnabled: emailCodeDefault,
    emailCodeSignupEnabled: emailCodeDefault,
    emailCodeReauthEnabled: emailCodeDefault,
    emailCodeAccountLinkEnabled: emailCodeDefault,
    totpLoginEnabled: false,
    totpSignupEnabled: false,
    totpReauthEnabled: false,
    totpAccountLinkEnabled: false,
    totpPreset: 'compatible',
    totpDefaultAcr: 'urn:authrim:aal:2',
    totpRequirementMode: 'optional',
  };

  if (!kvSettings) return defaults;
  {
    const legacyPasskeyEnabled = kvSettings['authentication-methods.passkey.enabled'];
    const legacyEmailOtpEnabled = kvSettings['authentication-methods.email_otp.enabled'];
    const legacyTotpEnabled = kvSettings['authentication-methods.totp.enabled'];
    const totpRequirementPolicy = parseTotpRequirementPolicy(
      kvSettings['authentication-methods.totp.requirement_policy']
    );
    return {
      passkeyLoginEnabled: normalizeBoolean(
        kvSettings['authentication-methods.passkey.login_enabled'],
        normalizeBoolean(legacyPasskeyEnabled, defaults.passkeyLoginEnabled)
      ),
      passkeySignupEnabled: normalizeBoolean(
        kvSettings['authentication-methods.passkey.signup_enabled'],
        normalizeBoolean(legacyPasskeyEnabled, defaults.passkeySignupEnabled)
      ),
      passkeyReauthEnabled: normalizeBoolean(
        kvSettings['authentication-methods.passkey.reauth_enabled'],
        normalizeBoolean(legacyPasskeyEnabled, defaults.passkeyReauthEnabled)
      ),
      passkeyAccountLinkEnabled: normalizeBoolean(
        kvSettings['authentication-methods.passkey.account_link_enabled'],
        normalizeBoolean(legacyPasskeyEnabled, defaults.passkeyAccountLinkEnabled)
      ),
      emailCodeLoginEnabled: normalizeBoolean(
        kvSettings['authentication-methods.email_otp.login_enabled'],
        normalizeBoolean(legacyEmailOtpEnabled, defaults.emailCodeLoginEnabled)
      ),
      emailCodeSignupEnabled: normalizeBoolean(
        kvSettings['authentication-methods.email_otp.signup_enabled'],
        normalizeBoolean(legacyEmailOtpEnabled, defaults.emailCodeSignupEnabled)
      ),
      emailCodeReauthEnabled: normalizeBoolean(
        kvSettings['authentication-methods.email_otp.reauth_enabled'],
        normalizeBoolean(legacyEmailOtpEnabled, defaults.emailCodeReauthEnabled)
      ),
      emailCodeAccountLinkEnabled: normalizeBoolean(
        kvSettings['authentication-methods.email_otp.account_link_enabled'],
        normalizeBoolean(legacyEmailOtpEnabled, defaults.emailCodeAccountLinkEnabled)
      ),
      totpLoginEnabled: normalizeBoolean(
        kvSettings['authentication-methods.totp.login_enabled'],
        normalizeBoolean(legacyTotpEnabled, defaults.totpLoginEnabled)
      ),
      totpSignupEnabled: normalizeBoolean(
        kvSettings['authentication-methods.totp.signup_enabled'],
        normalizeBoolean(legacyTotpEnabled, defaults.totpSignupEnabled)
      ),
      totpReauthEnabled: normalizeBoolean(
        kvSettings['authentication-methods.totp.reauth_enabled'],
        normalizeBoolean(legacyTotpEnabled, defaults.totpReauthEnabled)
      ),
      totpAccountLinkEnabled: normalizeBoolean(
        kvSettings['authentication-methods.totp.account_link_enabled'],
        normalizeBoolean(legacyTotpEnabled, defaults.totpAccountLinkEnabled)
      ),
      totpPreset:
        kvSettings['authentication-methods.totp.preset'] === 'strong' ? 'strong' : 'compatible',
      totpDefaultAcr:
        typeof kvSettings['authentication-methods.totp.default_acr'] === 'string' &&
        kvSettings['authentication-methods.totp.default_acr'].trim().length > 0
          ? kvSettings['authentication-methods.totp.default_acr'].trim()
          : defaults.totpDefaultAcr,
      totpRequirementMode: totpRequirementPolicy.mode,
    };
  }
}

function parseTotpRequirementPolicy(value: unknown): { mode: 'optional' | 'required' } {
  try {
    const parsed =
      typeof value === 'string' ? (JSON.parse(value) as Record<string, unknown>) : value;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return {
        mode: (parsed as Record<string, unknown>).mode === 'required' ? 'required' : 'optional',
      };
    }
  } catch {
    // Invalid policy JSON is treated as optional.
  }
  return { mode: 'optional' };
}

export async function resolveDirectoryPasswordMethod(
  env: Env,
  tenantId: string
): Promise<DirectoryPasswordResolved> {
  const defaults: DirectoryPasswordResolved = {
    enabled: false,
    label: 'Organization ID',
  };

  try {
    const kvJson = await env.SETTINGS?.get(`settings:tenant:${tenantId}:directory-connectors`);
    if (!kvJson) return defaults;

    const kvSettings = JSON.parse(kvJson) as DirectoryConnectorDiscoverySettings;
    const defaultConnectorId =
      typeof kvSettings.default_connector_id === 'string' && kvSettings.default_connector_id.trim()
        ? kvSettings.default_connector_id.trim()
        : 'campus';
    const connectors = Array.isArray(kvSettings.connectors) ? kvSettings.connectors : [];
    const hasDefaultConnector = connectors.some((connector) => {
      if (!connector || typeof connector !== 'object' || Array.isArray(connector)) return false;
      const record = connector as Record<string, unknown>;
      const transport = record.transport === 'relay' ? 'relay' : 'direct';
      const endpointURL = typeof record.endpoint_url === 'string' ? record.endpoint_url.trim() : '';
      return (
        record.id === defaultConnectorId &&
        (transport === 'relay' || endpointURL.length > 0) &&
        record.auth_mode === 'hmac' &&
        typeof record.connector_id === 'string' &&
        record.connector_id.trim().length > 0 &&
        typeof record.key_id === 'string' &&
        record.key_id.trim().length > 0 &&
        typeof record.secret_ref === 'string' &&
        record.secret_ref.trim().length > 0
      );
    });

    return {
      enabled: normalizeBoolean(kvSettings.enabled, defaults.enabled) && hasDefaultConnector,
      label: defaults.label,
    };
  } catch {
    return defaults;
  }
}

async function decryptPluginConfigIfNeeded(
  config: Record<string, unknown>,
  env: Env
): Promise<Record<string, unknown>> {
  const encrypted = config as EncryptedConfig;
  if (!encrypted._encrypted || encrypted._encrypted.length === 0) {
    return config;
  }

  try {
    const key = await getPluginEncryptionKey(
      env as { PLUGIN_ENCRYPTION_KEY?: string; PLUGIN_ENCRYPTION_SALT?: string }
    );
    return await decryptSecretFields(encrypted, key);
  } catch {
    const encryptedFields = new Set(encrypted._encrypted);
    return Object.fromEntries(
      Object.entries(config).filter(
        ([field]) => field !== '_encrypted' && !encryptedFields.has(field)
      )
    );
  }
}

async function readHumanVerificationPluginConfig(
  env: Env,
  tenantId: string,
  pluginId: string
): Promise<HumanVerificationPluginConfig> {
  const settings = env.SETTINGS;
  if (!settings) return {};

  const readConfig = async (key: string): Promise<Record<string, unknown>> => {
    const raw = await settings.get(key);
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return {};
      return await decryptPluginConfigIfNeeded(parsed as Record<string, unknown>, env);
    } catch {
      return {};
    }
  };

  const [globalConfig, tenantConfig] = await Promise.all([
    readConfig(`plugins:config:${pluginId}`),
    readConfig(`plugins:config:${pluginId}:tenant:${tenantId}`),
  ]);

  return { ...globalConfig, ...tenantConfig };
}

function providerFromHumanVerificationPluginId(pluginId: string): HumanVerificationProvider {
  switch (pluginId) {
    case 'human-verification-cloudflare-turnstile':
      return 'turnstile';
    case 'human-verification-hcaptcha':
      return 'hcaptcha';
    case 'human-verification-google-recaptcha':
      return 'recaptcha';
    default:
      return 'custom';
  }
}

function widgetModeFromConfig(
  provider: HumanVerificationProvider,
  config: HumanVerificationPluginConfig
): HumanVerificationWidgetMode {
  if (provider === 'turnstile') return 'managed';
  if (config.widgetMode === 'invisible') return 'invisible';
  if (provider === 'recaptcha' && config.widgetMode === 'score') return 'score';
  return 'checkbox';
}

interface HumanVerificationProviderState {
  pluginEnabled: boolean;
  configured: boolean;
  siteKey: string;
  config: HumanVerificationPluginConfig;
}

async function readHumanVerificationProviderState(
  env: Env,
  tenantId: string,
  pluginId: string
): Promise<HumanVerificationProviderState> {
  try {
    const pluginEnabled = await isHumanVerificationPluginEnabled(env, tenantId, pluginId);
    const config = await readHumanVerificationPluginConfig(env, tenantId, pluginId);
    const siteKey = typeof config.siteKey === 'string' ? config.siteKey.trim() : '';
    return {
      pluginEnabled,
      // The same test the projection to the runner applies: both keys within their limits, a
      // well-formed hostname, a widget mode the provider supports.
      configured: humanVerificationConfigValid(pluginId, config),
      siteKey,
      config,
    };
  } catch {
    return { pluginEnabled: false, configured: false, siteKey: '', config: {} };
  }
}

/**
 * Whether the provider can verify a token for the tenant, and why not: the same answer
 * `/api/auth/authentication-methods` gives the login UI, for the admin guards to use.
 */
export async function resolveHumanVerificationProviderAvailability(
  env: Env,
  tenantId: string,
  pluginId: string
): Promise<{ available: boolean; reason: HumanVerificationUnavailableReason | null }> {
  const state = await readHumanVerificationProviderState(env, tenantId, pluginId);
  return humanVerificationProviderAvailability(state);
}

async function resolveHumanVerificationMethod(
  env: Env,
  tenantId: string
): Promise<HumanVerificationMethod> {
  // The selection and the availability come from the same functions the servers that check the
  // token use (ar-lib-core human-verification-policy.ts), so the widget and the check agree.
  let selection;
  try {
    selection = await readHumanVerificationSelection(env, tenantId);
  } catch {
    // The settings cannot be read, so the servers refuse every attempt (fail closed). Say so:
    // every flow counts as required and unavailable. Only this part of the response is affected.
    const fallback = humanVerificationSelectionFromSettings(null);
    return {
      enabled: false,
      provider: providerFromHumanVerificationPluginId(fallback.pluginId),
      siteKey: null,
      loginEnabled: false,
      signupEnabled: false,
      reauthEnabled: false,
      required: true,
      requiredFor: { login: true, signup: true, reauth: true },
      available: false,
      reason: 'settings_unreadable',
      failurePolicy: 'fail_closed',
      widget: { actionPrefix: 'authrim', theme: 'auto', size: 'flexible', mode: 'managed' },
    };
  }

  const state = await readHumanVerificationProviderState(env, tenantId, selection.pluginId);
  const availability = humanVerificationProviderAvailability(state);
  const provider = providerFromHumanVerificationPluginId(selection.pluginId);
  const failurePolicy = 'fail_closed' as const;
  const required = isHumanVerificationRequired(selection, HUMAN_VERIFICATION_FLOWS);

  return {
    enabled: state.pluginEnabled && required,
    provider,
    siteKey: state.pluginEnabled && state.configured ? state.siteKey : null,
    loginEnabled: state.pluginEnabled && selection.required.login,
    signupEnabled: state.pluginEnabled && selection.required.signup,
    reauthEnabled: state.pluginEnabled && selection.required.reauth,
    required,
    requiredFor: {
      login: selection.required.login,
      signup: selection.required.signup,
      reauth: selection.required.reauth,
    },
    available: availability.available,
    reason: availability.reason,
    failurePolicy,
    widget: {
      actionPrefix: 'authrim',
      theme: 'auto',
      size: 'flexible',
      mode: widgetModeFromConfig(provider, state.config),
    },
  };
}

function normalizeBoolean(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true') return true;
    if (normalized === 'false') return false;
  }
  return fallback;
}

function mergeExternalLoginProviders(
  providerGroups: ExternalLoginProvider[][]
): ExternalLoginProvider[] {
  const providers = new Map<string, ExternalLoginProvider>();
  for (const provider of providerGroups.flat()) {
    if (!providers.has(provider.id)) {
      providers.set(provider.id, provider);
    }
  }
  return Array.from(providers.values()).slice(0, MAX_EXTERNAL_LOGIN_PROVIDERS);
}

async function resolveExternalProviderUsage(
  env: Env,
  tenantId: string
): Promise<Record<string, ExternalLoginProviderUsageConfig>> {
  try {
    const kvJson = await env.SETTINGS?.get(`settings:tenant:${tenantId}:authentication-methods`);
    if (!kvJson) return {};

    const kvSettings = JSON.parse(kvJson) as AuthenticationMethodKVSettings;
    const rawUsage = kvSettings['authentication-methods.external_provider_usage'];
    const usageItems =
      typeof rawUsage === 'string'
        ? safeParseJsonArray<ExternalLoginProviderUsageConfig>(rawUsage)
        : rawUsage;

    if (!Array.isArray(usageItems)) return {};

    const entries = usageItems
      .filter((item) => typeof item.id === 'string' || typeof item.providerId === 'string')
      .flatMap((item) => {
        const values: Array<[string, ExternalLoginProviderUsageConfig]> = [];
        if (item.id) values.push([item.id, item]);
        if (item.providerId) values.push([item.providerId, item]);
        return values;
      });
    return Object.fromEntries(entries);
  } catch {
    return {};
  }
}

function applyExternalProviderUsage(
  providers: ExternalLoginProvider[],
  usageById: Record<string, ExternalLoginProviderUsageConfig>
): ExternalLoginProvider[] {
  const entries = [...new Set(Object.values(usageById))];
  return providers
    .map(({ stableId, ...provider }) => {
      // A pure OAuth 2.0 provider returns no ID token to date a new login, so it cannot answer a
      // re-authentication (the bridge refuses one), whatever the setting says.
      const canReauthenticate = provider.type !== 'oauth2';
      // The entry naming the provider's stable id, else an older entry without one matched by id:
      // a slug can be renamed or reused, so it never picks another provider's entry.
      const saved =
        (stableId ? entries.find((entry) => entry.providerId === stableId) : undefined) ??
        entries.find(
          (entry) =>
            !entry.providerId &&
            typeof entry.id === 'string' &&
            (entry.id === provider.id || entry.id === provider.slug)
        );
      if (!saved) {
        return canReauthenticate ? provider : { ...provider, reauthEnabled: false };
      }

      const providerEnabled = provider.enabled !== false;
      const autoLinkEmail = provider.autoLinkEmail !== false;
      const loginEnabled =
        providerEnabled && normalizeBoolean(saved.loginEnabled, provider.loginEnabled);
      const signupEnabled =
        providerEnabled && normalizeBoolean(saved.signupEnabled, provider.signupEnabled);
      const reauthEnabled =
        providerEnabled &&
        canReauthenticate &&
        normalizeBoolean(saved.reauthEnabled, provider.reauthEnabled);
      const accountLinkEnabled =
        providerEnabled &&
        autoLinkEmail &&
        normalizeBoolean(saved.accountLinkEnabled, provider.accountLinkEnabled);

      return {
        ...provider,
        loginEnabled,
        signupEnabled,
        reauthEnabled,
        accountLinkEnabled,
        enabled: loginEnabled || signupEnabled || reauthEnabled,
      };
    })
    .filter((provider) => provider.enabled);
}

/** The pre-palette `themeTemplate` value for a palette and template, kept for older Login UI builds. */
function deriveLegacyThemeTemplate(
  palette: LoginUIPaletteId,
  template: LoginUITemplateId
): UIConfig['themeTemplate'] {
  if (palette === 'classic') return 'classic';
  // The theme template accompanies the independent palette and layout settings.
  if (palette === 'swiss-grid') return 'fullbleed-glass';
  return template === 'split' ? 'split-brand-panel' : 'clean';
}

/**
 * Build UI config from resolved Login UI settings
 */
function buildUIConfig(loginUI: LoginUIResolved, liteMode: UIConfig['lite']['mode']): UIConfig {
  return {
    lite: { mode: liteMode, logo: liteMode === 'always' ? loginUI.liteLogo : null },
    theme: loginUI.theme,
    // A fixed mode needs a mode to fix: with `auto` the visitor's device decides (see the catalog).
    themeFixed: loginUI.themeFixed && loginUI.theme !== 'auto',
    themeTemplate: deriveLegacyThemeTemplate(loginUI.palette, loginUI.template),
    branding: {
      logoUrl: loginUI.logoUrl,
      faviconUrl: loginUI.faviconUrl,
      brandName: loginUI.brandName,
      headerName: loginUI.headerName,
    },
    pageTemplate: {
      template: loginUI.template,
      palette: loginUI.palette,
      layout: loginUI.template === 'split' ? 'split_panel' : 'centered_card',
      fontFamily: loginUI.fontFamily,
      fontScale: loginUI.fontScale,
      backgroundColor: loginUI.backgroundColor,
      accentColor: loginUI.accentColor,
      titleColor: loginUI.titleColor,
      textColor: loginUI.textColor,
      copyColor: loginUI.copyColor,
      formAreaColor: loginUI.formAreaColor,
      brandPanelBackgroundColor: loginUI.brandPanelBackgroundColor,
      fieldColor: loginUI.fieldColor,
      secondaryButtonColor: loginUI.secondaryButtonColor,
      themeToggleBackgroundColor: loginUI.themeToggleBackgroundColor,
      languageSelectBackgroundColor: loginUI.languageSelectBackgroundColor,
      linkColor: loginUI.linkColor,
      headerBackgroundColor: loginUI.headerBackgroundColor,
      headerTextColor: loginUI.headerTextColor,
      footerBackgroundColor: loginUI.footerBackgroundColor,
      footerTextColor: loginUI.footerTextColor,
      darkColors: servedDarkColors(loginUI),
      logoDisplay: loginUI.logoDisplay,
      brandPanelLogoDisplay: loginUI.brandPanelLogoDisplay,
      logoLayout: loginUI.logoLayout,
      headerEnabled: loginUI.headerEnabled,
      subtitleEnabled: loginUI.subtitleEnabled,
      footerEnabled: loginUI.footerEnabled,
      poweredByEnabled: loginUI.poweredByEnabled,
      authSwitchLinkEnabled: loginUI.authSwitchLinkEnabled,
      topbarPosition: loginUI.topbarPosition,
      themeToggleEnabled: loginUI.themeToggleEnabled,
      languageSelectEnabled: loginUI.languageSelectEnabled,
      languageSwitcherPosition: loginUI.languageSwitcherPosition,
      headerStyle: loginUI.headerStyle,
      footerStyle: loginUI.footerStyle,
      headerAlign: loginUI.headerAlign,
      footerAlign: loginUI.footerAlign,
      splitFrame: loginUI.splitFrame,
      formFrame: loginUI.formFrame,
      splitPanelSide: loginUI.splitPanelSide,
      splitPanelWidth: loginUI.splitPanelWidth,
      splitBackgroundMode: loginUI.splitBackgroundMode,
      loginPanelBackgroundColor: loginUI.loginPanelBackgroundColor,
      loginPanelBackgroundGradientColor: loginUI.loginPanelBackgroundGradientColor,
      loginPanelBackgroundOpacity: loginUI.loginPanelBackgroundOpacity,
      loginPanelBackgroundGrayscale: loginUI.loginPanelBackgroundGrayscale,
      brandContentMode: loginUI.brandContentMode,
      brandPosition: loginUI.brandPosition,
      brandAlign: loginUI.brandAlign,
      brandPanelTitle: loginUI.brandPanelTitle,
      brandPanelText: loginUI.brandPanelText,
    },
    appearance: {
      backgroundImageUrl: loginUI.backgroundImageUrl,
      darkImages: loginUI.darkImagesSet ? loginUI.darkImages : null,
      backgroundImageOpacity: loginUI.backgroundImageOpacity,
      backgroundImageDarkDim: loginUI.backgroundImageDarkDim,
      loginPanelBackgroundDarkDim: loginUI.loginPanelBackgroundDarkDim,
      brandPanelImageDarkDim: loginUI.brandPanelImageDarkDim,
      backgroundImageGrayscale: loginUI.backgroundImageGrayscale,
      backgroundImageFilters: loginUI.backgroundImageFilters,
      loginPanelBackgroundImageFilters: withLegacyGrayscale(
        loginUI.loginPanelBackgroundFilters,
        loginUI.loginPanelBackgroundGrayscale
      ),
      brandPanelImageFilters: withLegacyGrayscale(
        loginUI.brandPanelImageFilters,
        loginUI.brandPanelImageGrayscale
      ),
      loginPanelBackgroundImageUrl: loginUI.loginPanelBackgroundImageUrl,
      brandPanelImageUrl: loginUI.brandPanelImageUrl,
      brandPanelImageOpacity: loginUI.brandPanelImageOpacity,
      brandPanelImageGrayscale: loginUI.brandPanelImageGrayscale,
      thumbnailUrl: loginUI.thumbnailUrl,
      customCss: loginUI.customCss,
      headerText: loginUI.headerText,
      textLocalizations: loginUI.textLocalizations,
      footerText: loginUI.footerText,
      footerLinks: loginUI.footerLinks,
      customBlocks: loginUI.customBlocks,
    },
    supportedLocales: loginUI.supportedLocales,
    defaultLocale: loginUI.supportedLocales.includes(loginUI.defaultLocale)
      ? loginUI.defaultLocale
      : (loginUI.supportedLocales[0] ?? DEFAULT_UI_CONFIG.defaultLocale),
    primaryLocales: resolveEffectivePrimaryLoginUILocales(
      loginUI.supportedLocales.filter((locale): locale is LoginUILocale =>
        LOGIN_UI_LOCALES.includes(locale as LoginUILocale)
      ),
      loginUI.primaryLocales
    ),
    showEnglishLanguageNames: loginUI.showEnglishLanguageNames,
    selfService: {
      accountPageEnabled: SELF_SERVICE_DEFAULTS['self-service.account_page_enabled'],
      accountPagePath: SELF_SERVICE_DEFAULTS['self-service.account_page_path'],
    },
  };
}

async function resolveSelfServiceUIConfig(
  env: Env,
  tenantId: string
): Promise<UIConfig['selfService']> {
  try {
    const raw = await env.SETTINGS?.get(`settings:tenant:${tenantId}:self-service`);
    if (!raw) {
      return {
        accountPageEnabled: SELF_SERVICE_DEFAULTS['self-service.account_page_enabled'],
        accountPagePath: SELF_SERVICE_DEFAULTS['self-service.account_page_path'],
      };
    }
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const configuredPath = parsed['self-service.account_page_path'];
    return {
      accountPageEnabled:
        typeof parsed['self-service.account_page_enabled'] === 'boolean'
          ? parsed['self-service.account_page_enabled']
          : SELF_SERVICE_DEFAULTS['self-service.account_page_enabled'],
      accountPagePath: validateAccountPagePath(configuredPath)
        ? configuredPath
        : SELF_SERVICE_DEFAULTS['self-service.account_page_path'],
    };
  } catch {
    return {
      accountPageEnabled: SELF_SERVICE_DEFAULTS['self-service.account_page_enabled'],
      accountPagePath: SELF_SERVICE_DEFAULTS['self-service.account_page_path'],
    };
  }
}

/**
 * Resolve cache TTL from KV → env → default
 * Priority: KV (SETTINGS) → env (AUTHENTICATION_METHODS_CACHE_TTL) → DEFAULT_CACHE_TTL
 */
/**
 * The tenant's lite Login UI mode for the Login UI's routing. The answer is kept (edge cache, per
 * revision), so it is read from the store, not from a runtime cache that can be seconds behind a
 * switch. When the store cannot be read, the runtimes' answer is used (`authoritative: false`) and
 * the response is not kept: `unknown` when even that cannot tell (the Login UI must not guess
 * which UI to serve), `off` for a tenant that was never lite.
 */
async function readLiteModeForResponse(
  env: Env,
  tenantId: string
): Promise<{ mode: UIConfig['lite']['mode']; authoritative: boolean }> {
  try {
    return { mode: await readLiteModeAuthoritative(env, tenantId), authoritative: true };
  } catch (error) {
    createLogger()
      .module('LOGIN-METHODS')
      .warn('Lite policy unreadable for the authentication methods answer', {
        errorType: error instanceof Error ? error.name : 'Unknown',
      });
    return { mode: await readLiteModeState(env, tenantId), authoritative: false };
  }
}

async function resolveCacheTTL(env: Env, tenantId: string): Promise<number> {
  // 1. Try KV (settings-v2) — tenant-aware
  try {
    const kvJson = await env.SETTINGS?.get(`settings:tenant:${tenantId}:authentication-methods`);
    if (kvJson) {
      const kvSettings = JSON.parse(kvJson) as AuthenticationMethodKVSettings;
      const kvTTL = kvSettings['authentication-methods.cache_ttl'];
      if (typeof kvTTL === 'number' && kvTTL >= 0 && kvTTL <= 3600) {
        return kvTTL;
      }
    }
  } catch {
    // Invalid JSON — fall through
  }

  // 2. Try environment variable
  const envTTL = env.AUTHENTICATION_METHODS_CACHE_TTL;
  if (envTTL !== undefined && envTTL !== null && envTTL !== '') {
    const parsed = Number(envTTL);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 3600) {
      return Math.floor(parsed);
    }
  }

  // 3. Default
  return DEFAULT_CACHE_TTL;
}

// =============================================================================
// Handler
// =============================================================================

/**
 * GET /api/auth/authentication-methods
 *
 * Public endpoint — returns available authentication methods and UI configuration.
 */
export async function getAuthenticationMethodsHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('LOGIN-METHODS');
  const timing = createAuthenticationMethodsDiagnosticTiming(c.req.raw);

  try {
    const env = c.env;
    const tenantId = getTenantIdFromContext(c);
    const requestedClientId = c.req.query('client_id')?.trim() || null;
    const forwardedHost = getRequestHost(c.req.raw);
    const edgeCacheTTL = resolveAuthenticationMethodsEdgeCacheTTL(env);
    const edgeCache = edgeCacheTTL > 0 ? getDefaultEdgeCache() : null;
    let edgeCacheRequest: Request | null = null;

    if (edgeCache) {
      try {
        const revision = await measureAuthenticationMethodsTiming(timing, 'revision_read', () =>
          readAuthenticationMethodsCacheRevision(env, tenantId)
        );
        edgeCacheRequest = buildAuthenticationMethodsEdgeCacheRequest({
          tenantId,
          forwardedHost,
          clientId: requestedClientId,
          revision,
        });
        const cached = await measureAuthenticationMethodsTiming(timing, 'cache_match', () =>
          edgeCache.match(edgeCacheRequest as Request)
        );
        if (cached) {
          const response = cloneCachedAuthenticationMethodsResponse(tenantId, cached, edgeCacheTTL);
          const spans = finalizeAuthenticationMethodsTiming(timing);
          emitAuthenticationMethodsDiagnosticLog({
            log,
            timing,
            spans,
            tenantId,
            requestedClientId,
            cacheStatus: 'hit',
            edgeCacheEnabled: true,
            edgeCacheTTL,
          });
          return attachAuthenticationMethodsDiagnosticHeaders(response, timing, spans);
        }
      } catch (error) {
        log.warn('Authentication methods edge cache lookup failed', {}, error as Error);
        edgeCacheRequest = null;
      }
    }

    const authenticationMethodSettings = await measureAuthenticationMethodsTiming(
      timing,
      'settings_read',
      () => readAuthenticationMethodKVSettings(env, tenantId)
    );
    const samlAvailabilityPromise = readSAMLLoginAvailability(env, tenantId);
    const bridgeProvidersPromise = shouldFetchExternalLoginProviders(authenticationMethodSettings)
      ? fetchExternalLoginProviders(env, tenantId, c.req.raw)
      : Promise.resolve([]);

    // Fetch data in parallel
    const [
      samlAvailability,
      bridgeProviders,
      samlProviders,
      federationProviders,
      configuredProviders,
      directoryPassword,
      humanVerification,
      externalProviderUsage,
    ] = await measureAuthenticationMethodsTiming(timing, 'fanout', () =>
      samlDrAll([
        samlAvailabilityPromise,
        bridgeProvidersPromise,
        samlAvailabilityPromise.then(({ enabled }) =>
          enabled ? fetchSAMLLoginProviders(env, tenantId) : []
        ),
        samlAvailabilityPromise.then(({ enabled }) =>
          enabled ? fetchSAMLFederationLoginSources(env, tenantId) : []
        ),
        fetchConfiguredExternalLoginProviders(env, tenantId),
        resolveDirectoryPasswordMethod(env, tenantId),
        resolveHumanVerificationMethod(env, tenantId),
        resolveExternalProviderUsage(env, tenantId),
      ])
    );
    const mergedProviders = mergeExternalLoginProviders([
      bridgeProviders,
      samlProviders,
      federationProviders,
      configuredProviders,
    ]);
    const externalProviders = applyExternalProviderUsage(
      samlAvailability.enabled
        ? mergedProviders
        : mergedProviders.filter((provider) => !isSAMLLoginProvider(provider)),
      externalProviderUsage
    );

    const builtInMethods = await measureAuthenticationMethodsTiming(
      timing,
      'built_in_methods',
      () => resolveBuiltInAuthenticationMethods(env, tenantId)
    );
    const passkeyLoginEnabled = builtInMethods.passkeyLoginEnabled;
    const passkeySignupEnabled = builtInMethods.passkeySignupEnabled;
    const passkeyReauthEnabled = builtInMethods.passkeyReauthEnabled;
    const passkeyAccountLinkEnabled = builtInMethods.passkeyAccountLinkEnabled;
    const passkeyEnabled =
      passkeyLoginEnabled ||
      passkeySignupEnabled ||
      passkeyReauthEnabled ||
      passkeyAccountLinkEnabled;
    const emailCodeLoginEnabled = builtInMethods.emailCodeLoginEnabled;
    const emailCodeSignupEnabled = builtInMethods.emailCodeSignupEnabled;
    const emailCodeReauthEnabled = builtInMethods.emailCodeReauthEnabled;
    const emailCodeAccountLinkEnabled = builtInMethods.emailCodeAccountLinkEnabled;
    const emailCodeEnabled =
      emailCodeLoginEnabled ||
      emailCodeSignupEnabled ||
      emailCodeReauthEnabled ||
      emailCodeAccountLinkEnabled;
    const totpLoginEnabled = builtInMethods.totpLoginEnabled;
    const totpSignupEnabled = builtInMethods.totpSignupEnabled;
    const totpReauthEnabled = builtInMethods.totpReauthEnabled;
    const totpAccountLinkEnabled = builtInMethods.totpAccountLinkEnabled;
    const totpEnabled =
      totpLoginEnabled || totpSignupEnabled || totpReauthEnabled || totpAccountLinkEnabled;
    const totpProfile = profileForTotpPreset(builtInMethods.totpPreset);
    const directoryPasswordEnabled = directoryPassword.enabled;
    const externalEnabled = externalProviders.length > 0;

    const guestSettings = await resolveGuestSettings(env, tenantId).catch(() => ({
      loginEnabled: false,
      policy: { deletionAfterDays: null },
    }));
    const guestClient = requestedClientId
      ? await loadClientContractCached(c, env.AUTHRIM_CONFIG, env, tenantId, requestedClientId)
      : null;
    const guestEnabled = guestSettings.loginEnabled && guestClient?.guestAuth?.enabled === true;

    // Check if at least one method is available
    if (
      !guestEnabled &&
      !passkeyEnabled &&
      !emailCodeEnabled &&
      !totpEnabled &&
      !directoryPasswordEnabled &&
      !externalEnabled
    ) {
      log.warn('No authentication method available', {});
      const errorResponse: AuthenticationMethodsErrorResponse = {
        error: {
          code: 'NO_AUTHENTICATION_METHOD_AVAILABLE',
          message: 'No authentication method is enabled for this tenant',
        },
      };
      c.header('Cache-Control', 'no-store');
      return c.json(errorResponse, 503);
    }

    const methods: AuthenticationMethods = {
      guest: { enabled: guestEnabled, deletionAfterDays: guestSettings.policy.deletionAfterDays },
      passkey: {
        enabled: passkeyEnabled,
        loginEnabled: passkeyLoginEnabled,
        signupEnabled: passkeySignupEnabled,
        reauthEnabled: passkeyReauthEnabled,
        accountLinkEnabled: passkeyAccountLinkEnabled,
        capabilities: passkeyEnabled ? ['conditional', 'discoverable'] : [],
      },
      emailCode: {
        enabled: emailCodeEnabled,
        loginEnabled: emailCodeLoginEnabled,
        signupEnabled: emailCodeSignupEnabled,
        reauthEnabled: emailCodeReauthEnabled,
        accountLinkEnabled: emailCodeAccountLinkEnabled,
        steps: emailCodeEnabled ? ['email', 'code'] : [],
      },
      totp: {
        enabled: totpEnabled,
        loginEnabled: totpLoginEnabled,
        signupEnabled: totpSignupEnabled,
        reauthEnabled: totpReauthEnabled,
        accountLinkEnabled: totpAccountLinkEnabled,
        preset: builtInMethods.totpPreset,
        algorithm: totpProfile.algorithm,
        digits: totpProfile.digits,
        period: totpProfile.period,
        window: totpProfile.window,
        defaultAcr: builtInMethods.totpDefaultAcr,
        requirement: {
          mode: builtInMethods.totpRequirementMode,
        },
        steps: totpEnabled ? ['identifier', 'code'] : [],
      },
      directoryPassword: {
        enabled: directoryPasswordEnabled,
        label: directoryPassword.label,
        steps: directoryPasswordEnabled ? ['username', 'password'] : [],
      },
      humanVerification,
      external: {
        enabled: externalEnabled,
        providers: externalProviders,
      },
    };

    // Resolve Login UI settings and cache TTL in parallel (tenant-aware)
    const [loginUISettings, selfServiceUI, cacheTTL, liteRead, banner] =
      await measureAuthenticationMethodsTiming(timing, 'ui_config', () =>
        samlDrAll([
          getLoginUISettings(env, tenantId, requestedClientId),
          resolveSelfServiceUIConfig(env, tenantId),
          resolveCacheTTL(env, tenantId),
          readLiteModeForResponse(env, tenantId),
          // Unreadable settings read as off (a notice must never block sign-in). Read fresh: this
          // answer is stored under the revision a save just moved, so an isolate's older copy of
          // the setting must not end up there. Only a cache miss gets here.
          readEnvironmentBanner(env, { fresh: true }),
        ])
      );
    const bannerNotice = environmentBannerNotice(banner);
    const environmentBanner: EnvironmentBannerAnswer | undefined =
      bannerNotice || banner.noindex
        ? { ...(bannerNotice ?? {}), noindex: banner.noindex }
        : undefined;
    const liteMode = liteRead.mode;
    const ui = {
      ...buildUIConfig(loginUISettings, liteMode),
      selfService: selfServiceUI,
    };
    // An answer that could not read the lite policy is not kept: it would serve 503, or a mode the
    // store did not say, until it expires.
    // Nor is one made from method defaults that stood in for settings that could not be read.
    const uncacheable =
      samlAvailability.unreadable || !liteRead.authoritative || builtInMethods.unreadable === true;

    const response: AuthenticationMethodsResponse = {
      methods,
      ui,
      ...(environmentBanner ? { environmentBanner } : {}),
      meta: {
        cacheTTL: uncacheable ? 0 : cacheTTL,
        revision: new Date().toISOString(),
      },
    };

    const httpResponse = buildAuthenticationMethodsJsonResponse(
      tenantId,
      response,
      uncacheable ? 0 : cacheTTL,
      edgeCacheTTL,
      edgeCacheRequest ? 'miss' : 'bypass',
      uncacheable
    );
    // An answer made without the SAML switch is not kept: it would hide SAML until the cache expires.
    if (edgeCache && edgeCacheRequest && edgeCacheTTL > 0 && !uncacheable) {
      await measureAuthenticationMethodsTiming(timing, 'cache_put', () =>
        putAuthenticationMethodsEdgeCache(
          c,
          edgeCache,
          edgeCacheRequest,
          httpResponse.clone(),
          edgeCacheTTL
        )
      );
    }

    const spans = finalizeAuthenticationMethodsTiming(timing);
    const cacheStatus: AuthenticationMethodsCacheStatus = edgeCacheRequest ? 'miss' : 'bypass';
    emitAuthenticationMethodsDiagnosticLog({
      log,
      timing,
      spans,
      tenantId,
      requestedClientId,
      cacheStatus,
      edgeCacheEnabled: Boolean(edgeCache),
      edgeCacheTTL,
    });
    return attachAuthenticationMethodsDiagnosticHeaders(httpResponse, timing, spans);
  } catch (error) {
    log.error('Failed to get authentication methods', {}, error as Error);
    c.header('Cache-Control', 'no-store');
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to retrieve authentication methods',
      },
      500
    );
  }
}

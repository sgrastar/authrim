import { Context } from 'hono';
import { runLiteGuardedWrite } from './lite-mode-guard';
import {
  liteIssuesOfScreen,
  liteIssuesOfScreenRemoval,
  resolveLiteMethodState,
} from './lite-mode-readiness';
import {
  MAX_SCREEN_FIELD_OPTIONS,
  MAX_SCREEN_OPTION_LABEL_LENGTH,
  EDITABLE_DEFAULT_SCREEN_KEYS,
  OIDC_STANDARD_CLAIM_SCOPE,
  MAX_SCREEN_OPTION_VALUE_LENGTH,
  RESERVED_CLAIMS,
  SCREEN_CONSENT_DISPLAYS,
  SCREEN_ANSWER_TARGETS,
  SCREEN_CHOICE_BLOCK_TYPES,
  SCREEN_INPUT_BLOCK_TYPES,
  SCREEN_LINK_ACTIONS,
  SCREEN_LINK_EXIT_PATTERN,
  SCREEN_LINK_STYLES,
  SCREEN_RESERVED_EXITS,
} from '@authrim/ar-lib-core';
import type {
  AdminSignInRowChange,
  Env,
  ScreenAnswerTarget,
  ScreenConsentDisplay,
  ScreenDisplayCondition,
  ScreenField,
  ScreenFieldOption,
  ScreenKind,
  ScreenLinkAction,
  ScreenLinkStyle,
  ScreenLocalization,
  ScreenResponse,
  ScreenSettings,
} from '@authrim/ar-lib-core';
import {
  AR_ERROR_CODES,
  createAuthContextFromHono,
  createErrorResponse,
  getLogger,
  getTenantIdFromContext,
  screenChangeSelfWritablePolicyField,
} from '@authrim/ar-lib-core';
import { collectScreenUsages, usageCounts } from './admin-screen-usage';
import { runAuditedCoreBatch } from './admin-audited-core-batch';
import { changeWouldStopSignInBody, judgeSignInChange } from './aws-admin-settings-save-guard';

type AdminContext = Context<{ Bindings: Env }>;
type Row = Record<string, unknown>;

const SCREEN_KINDS = new Set<ScreenKind>([
  'registration',
  'profile_completion',
  'login',
  'consent',
  'code_input',
  'account',
  'custom',
]);
const SCREEN_BLOCK_TYPES = new Set([
  'identity_field',
  'select',
  'radio',
  'checkbox',
  'auth_widget',
  'guest_login_widget',
  'auth_switch_link',
  'code_input_widget',
  'consent_widget',
  'heading',
  'text',
  'security_verification',
  'divider',
  'layout_row',
  'link',
  'account_upgrade_widget',
  'account_profile_widget',
  'account_device_list_widget',
  'account_session_widget',
  'account_passkey_widget',
  'account_totp_widget',
  'account_consent_widget',
  'account_activity_widget',
  'account_social_account_widget',
  'account_launcher_widget',
]);
const ACCOUNT_WIDGET_BLOCK_TYPES = new Set([
  'account_upgrade_widget',
  'account_profile_widget',
  'account_device_list_widget',
  'account_session_widget',
  'account_passkey_widget',
  'account_totp_widget',
  'account_consent_widget',
  'account_activity_widget',
  'account_social_account_widget',
  'account_launcher_widget',
]);
const ACCOUNT_SCREEN_BLOCK_TYPES = new Set([
  'layout_row',
  'heading',
  'text',
  'link',
  'divider',
  ...ACCOUNT_WIDGET_BLOCK_TYPES,
]);
const SCREEN_VALUE_TYPES = new Set(['text', 'boolean']);
const SCREEN_HUMAN_VERIFICATION_TIMINGS = new Set(['initial', 'submit']);
const SCREEN_CODE_INPUT_MODES = new Set(['auto', 'mail_otp', 'totp']);
const SCREEN_DISPLAY_CONDITION_MODES = new Set(['always', 'feature_enabled', 'hidden']);
const SCREEN_DISPLAY_CONDITION_FEATURES = new Set([
  'passkey',
  'mail_otp',
  'mail_otp_totp',
  'totp',
  'external_idp',
  'directory_password',
]);

type ScreenLocalizationLanguage =
  | 'en'
  | 'ja'
  | 'zh-CN'
  | 'zh-TW'
  | 'es'
  | 'pt'
  | 'fr'
  | 'de'
  | 'ko'
  | 'ru'
  | 'id'
  | 'ar'
  | 'it'
  | 'th'
  | 'vi'
  | 'hi'
  | 'bn'
  | 'tr'
  | 'sw'
  | 'am'
  | 'pl';

type LocalizedText = Record<ScreenLocalizationLanguage, string>;

const SCREEN_LOCALIZATION_LANGUAGES: ScreenLocalizationLanguage[] = [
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
];

const SCREEN_TEXT_LOCALIZATIONS: Record<string, LocalizedText> = {
  Registration: {
    en: 'Registration',
    ja: '新規登録',
    'zh-CN': '注册',
    'zh-TW': '註冊',
    es: 'Registro',
    pt: 'Registro',
    fr: 'Inscription',
    de: 'Registrierung',
    ko: '등록',
    ru: 'Регистрация',
    id: 'Pendaftaran',
    ar: 'التسجيل',
    it: 'Registrazione',
    th: 'การลงทะเบียน',
    vi: 'Đăng ký',
    hi: 'पंजीकरण',
    bn: 'নিবন্ধন',
    tr: 'Kayıt',
    sw: 'Usajili',
    am: 'ምዝገባ',
    pl: 'Rejestracja',
  },
  'Create your account': {
    en: 'Create your account',
    ja: 'アカウントを作成',
    'zh-CN': '创建你的账户',
    'zh-TW': '建立你的帳戶',
    es: 'Crea tu cuenta',
    pt: 'Crie sua conta',
    fr: 'Créez votre compte',
    de: 'Konto erstellen',
    ko: '계정 만들기',
    ru: 'Создайте учетную запись',
    id: 'Buat akun Anda',
    ar: 'إنشاء حسابك',
    it: 'Crea il tuo account',
    th: 'สร้างบัญชีของคุณ',
    vi: 'Tạo tài khoản',
    hi: 'अपना खाता बनाएं',
    bn: 'আপনার অ্যাকাউন্ট তৈরি করুন',
    tr: 'Hesabınızı oluşturun',
    sw: 'Unda akaunti yako',
    am: 'መለያዎን ይፍጠሩ',
    pl: 'Utwórz konto',
  },
  'Profile completion': {
    en: 'Profile completion',
    ja: 'プロフィール追加入力',
    'zh-CN': '完善个人资料',
    'zh-TW': '完善個人資料',
    es: 'Completar perfil',
    pt: 'Conclusão do perfil',
    fr: 'Compléter le profil',
    de: 'Profil vervollständigen',
    ko: '프로필 추가 입력',
    ru: 'Заполнение профиля',
    id: 'Pelengkapan profil',
    ar: 'إكمال الملف الشخصي',
    it: 'Completamento del profilo',
    th: 'กรอกโปรไฟล์ให้สมบูรณ์',
    vi: 'Hoàn thiện hồ sơ',
    hi: 'प्रोफ़ाइल पूरा करना',
    bn: 'প্রোফাইল পূরণ',
    tr: 'Profil tamamlanması',
    sw: 'Utimizaji wa wasifu',
    am: 'መገለጫ ማጠናቀቅ',
    pl: 'Wypełnienie profilu',
  },
  Login: {
    en: 'Login',
    ja: 'ログイン',
    'zh-CN': '登录',
    'zh-TW': '登入',
    es: 'Inicio de sesión',
    pt: 'Login',
    fr: 'Connexion',
    de: 'Anmeldung',
    ko: '로그인',
    ru: 'Вход',
    id: 'Masuk',
    ar: 'تسجيل الدخول',
    it: 'Accesso',
    th: 'เข้าสู่ระบบ',
    vi: 'Đăng nhập',
    hi: 'लॉगिन',
    bn: 'লগইন',
    tr: 'Giriş',
    sw: 'Kuingia',
    am: 'መግቢያ',
    pl: 'Logowanie',
  },
  Consent: {
    en: 'Consent',
    ja: '同意',
    'zh-CN': '同意',
    'zh-TW': '同意',
    es: 'Consentimiento',
    pt: 'Consentimento',
    fr: 'Consentement',
    de: 'Einwilligung',
    ko: '동의',
    ru: 'Согласие',
    id: 'Persetujuan',
    ar: 'الموافقة',
    it: 'Consenso',
    th: 'ความยินยอม',
    vi: 'Sự đồng ý',
    hi: 'सहमति',
    bn: 'সম্মতি',
    tr: 'İzin',
    sw: 'Makubaliano',
    am: 'ስምምነት',
    pl: 'Zgoda',
  },
  'Default registration screen.': {
    en: 'Default registration screen.',
    ja: '標準の新規登録スクリーンです。',
    'zh-CN': '默认注册表单。',
    'zh-TW': '預設註冊表單。',
    es: 'Formulario de registro predeterminado.',
    pt: 'Formulário de registro padrão.',
    fr: "Formulaire d'inscription par défaut.",
    de: 'Standardformular für die Registrierung.',
    ko: '기본 등록 양식입니다.',
    ru: 'Форма регистрации по умолчанию.',
    id: 'Formulir pendaftaran default.',
    ar: 'شاشة التسجيل الافتراضية.',
    it: 'Schermata di registrazione predefinita.',
    th: 'หน้าลงทะเบียนเริ่มต้น',
    vi: 'Màn hình đăng ký mặc định.',
    hi: 'डिफ़ॉल्ट पंजीकरण स्क्रीन।',
    bn: 'ডিফল্ট রেজিস্ট্রেশন স্ক্রিন।',
    tr: 'Öntanımlı kayıt ekranı.',
    sw: 'Screen ya usajili wa default.',
    am: 'ነባሪ የምዝገባ ማያ ገጽ.',
    pl: 'Wypłaty ekranu rejestracji.',
  },
  'Default profile completion screen.': {
    en: 'Default profile completion screen.',
    ja: '標準のプロフィール追加入力スクリーンです。',
    'zh-CN': '默认的个人资料补充表单。',
    'zh-TW': '預設的個人資料補充表單。',
    es: 'Formulario predeterminado para completar el perfil.',
    pt: 'Formulário padrão de conclusão do perfil.',
    fr: 'Formulaire par défaut pour compléter le profil.',
    de: 'Standardformular zum Vervollständigen des Profils.',
    ko: '기본 프로필 추가 입력 양식입니다.',
    ru: 'Форма заполнения профиля по умолчанию.',
    id: 'Formulir pelengkapan profil default.',
    ar: 'شاشة إكمال الملف الشخصي الافتراضية.',
    it: 'Schermata predefinita per il completamento del profilo.',
    th: 'หน้ากรอกโปรไฟล์เริ่มต้น',
    vi: 'Màn hình hoàn thiện hồ sơ mặc định.',
    hi: 'डिफ़ॉल्ट प्रोफ़ाइल समापन स्क्रीन।',
    bn: 'ডিফল্ট প্রোফাইল সমাপ্তি স্ক্রিন।',
    tr: 'Öntanımlı profil tamamlama ekranı.',
    sw: 'Screen default profile kukamilisha.',
    am: 'ነባሪ መገለጫ ማጠናቀቂያ ማያ ገጽ.',
    pl: 'Przedstawiony ekran wypełniania profilu.',
  },
  'Default login screen.': {
    en: 'Default login screen.',
    ja: '標準のログインスクリーンです。',
    'zh-CN': '默认登录表单。',
    'zh-TW': '預設登入表單。',
    es: 'Formulario de inicio de sesión predeterminado.',
    pt: 'Formulário de login padrão.',
    fr: 'Formulaire de connexion par défaut.',
    de: 'Standardformular für die Anmeldung.',
    ko: '기본 로그인 양식입니다.',
    ru: 'Форма входа по умолчанию.',
    id: 'Formulir masuk default.',
    ar: 'شاشة تسجيل الدخول الافتراضية.',
    it: 'Schermata di accesso predefinita.',
    th: 'หน้าเข้าสู่ระบบเริ่มต้น',
    vi: 'Màn hình đăng nhập mặc định.',
    hi: 'डिफ़ॉल्ट लॉगिन स्क्रीन।',
    bn: 'ডিফল্ট লগইন স্ক্রিন।',
    tr: 'Öntanımlı giriş ekranı.',
    sw: 'default kuingia screen.',
    am: 'ነባሪ የመግቢያ ማያ ገጽ.',
    pl: 'Przystępny ekran logowania.',
  },
  'Code input': {
    en: 'Code input',
    ja: 'コード入力',
    'zh-CN': '代码输入',
    'zh-TW': '代碼輸入',
    es: 'Entrada de código',
    pt: 'Entrada de código',
    fr: 'Saisie du code',
    de: 'Codeeingabe',
    ko: '코드 입력',
    ru: 'Ввод кода',
    id: 'Input kode',
    ar: 'إدخال الرمز',
    it: 'Inserimento del codice',
    th: 'การกรอกรหัส',
    vi: 'Nhập mã',
    hi: 'कोड इनपुट',
    bn: 'কোড ইনপুট',
    tr: 'Kod girişleri',
    sw: 'Uingizaji wa nambari',
    am: 'የኮድ ማስገቢያ',
    pl: 'Wprowadzenie kodu',
  },
  'Default code input screen.': {
    en: 'Default code input screen.',
    ja: '標準のコード入力スクリーンです。',
    'zh-CN': '默认代码输入表单。',
    'zh-TW': '預設代碼輸入表單。',
    es: 'Formulario predeterminado de entrada de código.',
    pt: 'Formulário padrão de entrada de código.',
    fr: 'Formulaire de saisie du code par défaut.',
    de: 'Standardformular für die Codeeingabe.',
    ko: '기본 코드 입력 양식입니다.',
    ru: 'Форма ввода кода по умолчанию.',
    id: 'Formulir input kode default.',
    ar: 'شاشة إدخال الرمز الافتراضية.',
    it: 'Schermata predefinita per l’inserimento del codice.',
    th: 'หน้ากรอกรหัสเริ่มต้น',
    vi: 'Màn hình nhập mã mặc định.',
    hi: 'डिफ़ॉल्ट कोड इनपुट स्क्रीन।',
    bn: 'ডিফল্ট কোড ইনপুট স্ক্রিন।',
    tr: 'Öntanımlı kod giriş ekranı.',
    sw: 'default code input screen.',
    am: 'ነባሪ ኮድ ማስገቢያ ማያ ገጽ.',
    pl: 'Przedstawiony ekran wejściowy.',
  },
  'Default login helper screen.': {
    en: 'Default login helper screen.',
    ja: '標準のログイン補助スクリーンです。',
    'zh-CN': '默认登录辅助表单。',
    'zh-TW': '預設登入輔助表單。',
    es: 'Formulario auxiliar de inicio de sesión predeterminado.',
    pt: 'Formulário auxiliar de login padrão.',
    fr: 'Formulaire d’aide à la connexion par défaut.',
    de: 'Standardformular für die Anmeldehilfe.',
    ko: '기본 로그인 보조 양식입니다.',
    ru: 'Вспомогательная форма входа по умолчанию.',
    id: 'Formulir bantuan masuk default.',
    ar: 'شاشة المساعدة الافتراضية لتسجيل الدخول.',
    it: 'Schermata predefinita di assistenza all’accesso.',
    th: 'หน้าช่วยเหลือการเข้าสู่ระบบเริ่มต้น',
    vi: 'Màn hình hỗ trợ đăng nhập mặc định.',
    hi: 'डिफ़ॉल्ट लॉगिन सहायक स्क्रीन।',
    bn: 'ডিফল্ট লগইন সাহায্যকারী স্ক্রিন।',
    tr: 'Öntanımlı giriş yardımcısı ekranı.',
    sw: 'default kuingia msaidizi screen.',
    am: 'ነባሪ የመግቢያ ረዳት ማያ ገጽ.',
    pl: 'Przystosowany ekran pomocnika logowania.',
  },
  'Default consent confirmation screen.': {
    en: 'Default consent confirmation screen.',
    ja: '標準の同意確認スクリーンです。',
    'zh-CN': '默认同意确认表单。',
    'zh-TW': '預設同意確認表單。',
    es: 'Formulario de confirmación de consentimiento predeterminado.',
    pt: 'Formulário padrão de confirmação de consentimento.',
    fr: 'Formulaire de confirmation du consentement par défaut.',
    de: 'Standardformular zur Einwilligungsbestätigung.',
    ko: '기본 동의 확인 양식입니다.',
    ru: 'Форма подтверждения согласия по умолчанию.',
    id: 'Formulir konfirmasi persetujuan default.',
    ar: 'شاشة تأكيد الموافقة الافتراضية.',
    it: 'Schermata predefinita di conferma del consenso.',
    th: 'หน้ายืนยันความยินยอมเริ่มต้น',
    vi: 'Màn hình xác nhận đồng ý mặc định.',
    hi: 'डिफ़ॉल्ट सहमति पुष्टि स्क्रीन।',
    bn: 'ডিফল্ট সম্মতি নিশ্চিতকরণ স্ক্রিন।',
    tr: 'Öntanımlı onay ekranı.',
    sw: 'Screen ya uthibitisho wa idhini ya default.',
    am: 'ነባሪ ስምምነት ማረጋገጫ ማያ ገጽ.',
    pl: 'Ekran potwierdzający domyślną zgodę.',
  },
  'Create Account with Passkey': {
    en: 'Create Account with Passkey',
    ja: 'Passkeyでアカウント作成',
    'zh-CN': '使用 Passkey 创建账户',
    'zh-TW': '使用 Passkey 建立帳戶',
    es: 'Crear cuenta con Passkey',
    pt: 'Criar conta com Passkey',
    fr: 'Créer un compte avec Passkey',
    de: 'Konto mit Passkey erstellen',
    ko: 'Passkey로 계정 만들기',
    ru: 'Создать аккаунт с Passkey',
    id: 'Buat akun dengan Passkey',
    ar: 'إنشاء حساب باستخدام مفتاح المرور',
    it: 'Crea un account con una passkey',
    th: 'สร้างบัญชีด้วย Passkey',
    vi: 'Tạo tài khoản bằng Passkey',
    hi: 'Passkey के साथ खाता बनाएं',
    bn: 'Passkey দিয়ে অ্যাকাউন্ট তৈরি করুন',
    tr: 'Passkey ile Hesap Oluştur',
    sw: 'Unda Akaunti na Passkey',
    am: 'Passkey ን በመጠቀም መለያ ይፍጠሩ',
    pl: 'Tworzenie konta przy użyciu Passkey',
  },
  'Sign in with Passkey': {
    en: 'Sign in with Passkey',
    ja: 'Passkeyでサインイン',
    'zh-CN': '使用 Passkey 登录',
    'zh-TW': '使用 Passkey 登入',
    es: 'Iniciar sesión con Passkey',
    pt: 'Entrar com Passkey',
    fr: 'Se connecter avec Passkey',
    de: 'Mit Passkey anmelden',
    ko: 'Passkey로 로그인',
    ru: 'Войти с Passkey',
    id: 'Masuk dengan Passkey',
    ar: 'تسجيل الدخول باستخدام مفتاح المرور',
    it: 'Accedi con una passkey',
    th: 'เข้าสู่ระบบด้วย Passkey',
    vi: 'Đăng nhập bằng Passkey',
    hi: 'Passkey से साइन इन करें',
    bn: 'Passkey দিয়ে সাইন ইন করুন',
    tr: 'Passkey ile giriş yap',
    sw: 'Ingia na Passkey',
    am: 'በPasskey ይግቡ',
    pl: 'Zaloguj się za pomocą Passkey',
  },
  Email: {
    en: 'Email',
    ja: 'メールアドレス',
    'zh-CN': '电子邮件',
    'zh-TW': '電子郵件',
    es: 'Correo electrónico',
    pt: 'E-mail',
    fr: 'Adresse e-mail',
    de: 'E-Mail-Adresse',
    ko: '이메일',
    ru: 'Электронная почта',
    id: 'Email',
    ar: 'البريد الإلكتروني',
    it: 'Email',
    th: 'อีเมล',
    vi: 'Email',
    hi: 'ईमेल',
    bn: 'ইমেইল',
    tr: 'E-posta',
    sw: 'Barua pepe',
    am: 'ኢሜይል',
    pl: 'Wysyłanie poczty elektronicznej',
  },
  Name: {
    en: 'Name',
    ja: '名前',
    'zh-CN': '姓名',
    'zh-TW': '姓名',
    es: 'Nombre',
    pt: 'Nome',
    fr: 'Nom',
    de: 'Name',
    ko: '이름',
    ru: 'Имя',
    id: 'Nama',
    ar: 'الاسم',
    it: 'Nome',
    th: 'ชื่อ',
    vi: 'Tên',
    hi: 'नाम',
    bn: 'নাম',
    tr: 'Adı',
    sw: 'Jina',
    am: 'ስም',
    pl: 'Nazwa',
  },
  'First Name': {
    en: 'First Name',
    ja: '名',
    'zh-CN': '名',
    'zh-TW': '名字',
    es: 'Nombre',
    pt: 'Nome',
    fr: 'Prénom',
    de: 'Vorname',
    ko: '이름',
    ru: 'Имя',
    id: 'Nama depan',
    ar: 'الاسم الأول',
    it: 'Nome',
    th: 'ชื่อ',
    vi: 'Tên',
    hi: 'प्रथम नाम',
    bn: 'প্রথম নাম',
    tr: 'İlk Adı',
    sw: 'Jina la Kwanza',
    am: 'የመጀመሪያ ስም',
    pl: 'Nazwa pierwsza',
  },
  'Last Name': {
    en: 'Last Name',
    ja: '姓',
    'zh-CN': '姓',
    'zh-TW': '姓氏',
    es: 'Apellido',
    pt: 'Sobrenome',
    fr: 'Nom de famille',
    de: 'Nachname',
    ko: '성',
    ru: 'Фамилия',
    id: 'Nama belakang',
    ar: 'اسم العائلة',
    it: 'Cognome',
    th: 'นามสกุล',
    vi: 'Họ',
    hi: 'उपनाम',
    bn: 'উপনাম',
    tr: 'Soyadı',
    sw: 'Jina la mwisho',
    am: 'የአያት ስም',
    pl: 'Nazwa i nazwisko',
  },
  'Preferred username': {
    en: 'Preferred username',
    ja: '希望ユーザー名',
    'zh-CN': '首选用户名',
    'zh-TW': '偏好的使用者名稱',
    es: 'Nombre de usuario preferido',
    pt: 'Nome de usuário preferido',
    fr: "Nom d'utilisateur préféré",
    de: 'Bevorzugter Benutzername',
    ko: '선호 사용자 이름',
    ru: 'Предпочитаемое имя пользователя',
    id: 'Nama pengguna pilihan',
    ar: 'اسم المستخدم المفضّل',
    it: 'Nome utente preferito',
    th: 'ชื่อผู้ใช้ที่ต้องการ',
    vi: 'Tên người dùng mong muốn',
    hi: 'पसंदीदा उपयोगकर्ता नाम',
    bn: 'পছন্দসই ব্যবহারকারীর নাম',
    tr: 'Tercih edilen kullanıcı adı',
    sw: 'Jina la mtumiaji lililochaguliwa',
    am: 'ተመራጭ የተጠቃሚ ስም',
    pl: 'Preferowane nazwisko użytkownika',
  },
  'Send verification code': {
    en: 'Send verification code',
    ja: '認証コードを送信',
    'zh-CN': '发送验证码',
    'zh-TW': '傳送驗證碼',
    es: 'Enviar código de verificación',
    pt: 'Enviar código de verificação',
    fr: 'Envoyer le code de vérification',
    de: 'Bestätigungscode senden',
    ko: '인증 코드 보내기',
    ru: 'Отправить код подтверждения',
    id: 'Kirim kode verifikasi',
    ar: 'إرسال رمز التحقق',
    it: 'Invia il codice di verifica',
    th: 'ส่งรหัสยืนยัน',
    vi: 'Gửi mã xác minh',
    hi: 'सत्यापन कोड भेजें',
    bn: 'যাচাইকরণ কোড পাঠান',
    tr: 'Verifikasyon kodu gönder',
    sw: 'Tuma nambari ya uthibitisho',
    am: 'የማረጋገጫ ኮድ ይላኩ',
    pl: 'Wysyłać kod weryfikacyjny',
  },
  'Send code by email': {
    en: 'Send code by email',
    ja: '認証コードをメール送信',
    'zh-CN': '通过电子邮件发送验证码',
    'zh-TW': '透過電子郵件傳送驗證碼',
    es: 'Enviar código por correo electrónico',
    pt: 'Enviar código por e-mail',
    fr: 'Envoyer le code par e-mail',
    de: 'Code per E-Mail senden',
    ko: '이메일로 인증 코드 보내기',
    ru: 'Отправить код по электронной почте',
    id: 'Kirim kode melalui email',
    ar: 'إرسال رمز عبر البريد الإلكتروني',
    it: 'Invia codice via email',
    th: 'ส่งรหัสทางอีเมล',
    vi: 'Gửi mã qua email',
    hi: 'ईमेल द्वारा कोड भेजें',
    bn: 'ইমেইলের মাধ্যমে কোড পাঠান',
    tr: 'E-posta ile kod gönder',
    sw: 'Kutuma nambari kwa barua pepe',
    am: 'ኮዱን በኢሜይል ይላኩ',
    pl: 'Wysyłanie kodu pocztą elektroniczną',
  },
  'Mail OTP + authenticator app': {
    en: 'Mail OTP + authenticator app',
    ja: 'Mail OTP＋認証アプリ',
    'zh-CN': '邮件 OTP + 身份验证器应用',
    'zh-TW': '郵件 OTP + 驗證器應用程式',
    es: 'OTP por correo + aplicación de autenticación',
    pt: 'OTP por e-mail + app autenticador',
    fr: 'OTP par e-mail + application d’authentification',
    de: 'E-Mail-OTP + Authenticator-App',
    ko: '메일 OTP + 인증 앱',
    ru: 'OTP по email + приложение-аутентификатор',
    id: 'OTP email + aplikasi autentikator',
    ar: 'رمز بريد إلكتروني + تطبيق مصادقة',
    it: 'OTP via email + app di autenticazione',
    th: 'OTP ทางอีเมล + แอปยืนยันตัวตน',
    vi: 'OTP qua email + ứng dụng xác thực',
    hi: 'मेल ओटीपी + प्रमाणीकरण ऐप',
    bn: 'মেইল ওটিপি + প্রমাণীকরণ অ্যাপ',
    tr: 'E-posta OTP + doğrulama uygulaması',
    sw: 'Barua OTP + authenticator programu',
    am: 'የመልእክት OTP + የማረጋገጫ መተግበሪያ',
    pl: 'Aplikacja e-mail OTP + uwierzytelniacz',
  },
  'Sign in with authenticator app': {
    en: 'Sign in with authenticator app',
    ja: '認証アプリでログイン',
    'zh-CN': '使用身份验证器应用登录',
    'zh-TW': '使用驗證器應用程式登入',
    es: 'Iniciar sesión con la aplicación de autenticación',
    pt: 'Entrar com app autenticador',
    fr: 'Se connecter avec l’application d’authentification',
    de: 'Mit Authenticator-App anmelden',
    ko: '인증 앱으로 로그인',
    ru: 'Войти с помощью приложения-аутентификатора',
    id: 'Masuk dengan aplikasi autentikator',
    ar: 'تسجيل الدخول باستخدام تطبيق المصادقة',
    it: 'Accedi con l’app di autenticazione',
    th: 'เข้าสู่ระบบด้วยแอปยืนยันตัวตน',
    vi: 'Đăng nhập bằng ứng dụng xác thực',
    hi: 'प्रमाणीकरण ऐप के साथ साइन इन करें',
    bn: 'প্রমাণীকরণ অ্যাপ্লিকেশন দিয়ে লগইন করুন',
    tr: 'Kimlik doğrulama uygulaması ile giriş yap',
    sw: 'Ingia kwa kutumia programu ya uthibitishaji',
    am: 'በማረጋገጫ አፕሊኬሽኑ መግባት',
    pl: 'Zaloguj się za pomocą aplikacji uwierzytelniającej',
  },
  'Create account with authenticator app': {
    en: 'Create account with authenticator app',
    ja: '認証アプリで新規登録',
    'zh-CN': '使用身份验证器应用创建账户',
    'zh-TW': '使用驗證器應用程式建立帳戶',
    es: 'Crear cuenta con la aplicación de autenticación',
    pt: 'Criar conta com app autenticador',
    fr: 'Créer un compte avec l’application d’authentification',
    de: 'Konto mit Authenticator-App erstellen',
    ko: '인증 앱으로 계정 만들기',
    ru: 'Создать учетную запись с помощью приложения-аутентификатора',
    id: 'Buat akun dengan aplikasi autentikator',
    ar: 'إنشاء حساب باستخدام تطبيق المصادقة',
    it: 'Crea un account con l’app di autenticazione',
    th: 'สร้างบัญชีด้วยแอปยืนยันตัวตน',
    vi: 'Tạo tài khoản bằng ứng dụng xác thực',
    hi: 'प्रमाणीकरण ऐप के साथ खाता बनाएं',
    bn: 'প্রমাণীকরণ অ্যাপ্লিকেশন দিয়ে অ্যাকাউন্ট তৈরি করুন',
    tr: 'Kimlik doğrulama uygulaması ile hesap oluştur',
    sw: 'Unda akaunti na programu ya uthibitishaji',
    am: 'በማረጋገጫ መተግበሪያ አማካኝነት መለያ ይፍጠሩ',
    pl: 'Tworzenie konta za pomocą aplikacji uwierzytelniacza',
  },
  'Authentication code': {
    en: 'Authentication code',
    ja: '認証コード',
    'zh-CN': '验证码',
    'zh-TW': '驗證碼',
    es: 'Código de autenticación',
    pt: 'Código de autenticação',
    fr: 'Code d’authentification',
    de: 'Authentifizierungscode',
    ko: '인증 코드',
    ru: 'Код аутентификации',
    id: 'Kode autentikasi',
    ar: 'رمز المصادقة',
    it: 'Codice di autenticazione',
    th: 'รหัสยืนยันตัวตน',
    vi: 'Mã xác thực',
    hi: 'प्रमाणीकरण कोड',
    bn: 'প্রমাণীকরণ কোড',
    tr: 'Doğrulama kodu',
    sw: 'Nambari ya uthibitisho',
    am: 'የማረጋገጫ ኮድ',
    pl: 'Kod uwierzytelniania',
  },
  'Enter verification code': {
    en: 'Enter verification code',
    ja: '認証コードを入力',
    'zh-CN': '输入验证码',
    'zh-TW': '輸入驗證碼',
    es: 'Introduce el código de verificación',
    pt: 'Insira o código de verificação',
    fr: 'Saisissez le code de vérification',
    de: 'Bestätigungscode eingeben',
    ko: '인증 코드를 입력하세요',
    ru: 'Введите код подтверждения',
    id: 'Masukkan kode verifikasi',
    ar: 'أدخل رمز التحقق',
    it: 'Inserisci il codice di verifica',
    th: 'กรอกรหัสยืนยัน',
    vi: 'Nhập mã xác minh',
    hi: 'सत्यापन कोड दर्ज करें',
    bn: 'যাচাইকরণ কোড লিখুন',
    tr: 'Verifikasyon kodunu girin',
    sw: 'Ingiza nambari ya uthibitisho',
    am: 'የማረጋገጫ ኮድ ያስገቡ',
    pl: 'Wprowadzenie kodu weryfikacyjnego',
  },
  'Email verification code': {
    en: 'Email verification code',
    ja: 'メール認証コード',
    'zh-CN': '电子邮件验证码',
    'zh-TW': '電子郵件驗證碼',
    es: 'Código de verificación por correo',
    pt: 'Código de verificação por e-mail',
    fr: 'Code de vérification par e-mail',
    de: 'E-Mail-Bestätigungscode',
    ko: '이메일 인증 코드',
    ru: 'Код подтверждения из письма',
    id: 'Kode verifikasi email',
    ar: 'رمز التحقق عبر البريد الإلكتروني',
    it: 'Codice di verifica ricevuto via email',
    th: 'รหัสยืนยันทางอีเมล',
    vi: 'Mã xác minh qua email',
    hi: 'ईमेल सत्यापन कोड',
    bn: 'ইমেইল যাচাইকরণ কোড',
    tr: 'E-posta doğrulama kodu',
    sw: 'Nambari ya uthibitisho wa barua pepe',
    am: 'የኢሜይል ማረጋገጫ ኮድ',
    pl: 'Kod weryfikacji poczty elektronicznej',
  },
  'Authenticator app code': {
    en: 'Authenticator app code',
    ja: '認証アプリのコード',
    'zh-CN': '身份验证器应用代码',
    'zh-TW': '驗證器應用程式代碼',
    es: 'Código de la aplicación de autenticación',
    pt: 'Código do app autenticador',
    fr: 'Code de l’application d’authentification',
    de: 'Code aus der Authenticator-App',
    ko: '인증 앱 코드',
    ru: 'Код из приложения-аутентификатора',
    id: 'Kode aplikasi autentikator',
    ar: 'رمز تطبيق المصادقة',
    it: 'Codice dell’app di autenticazione',
    th: 'รหัสจากแอปยืนยันตัวตน',
    vi: 'Mã ứng dụng xác thực',
    hi: 'प्रमाणीकरण ऐप कोड',
    bn: 'প্রমাণীকরণ অ্যাপ্লিকেশন কোড',
    tr: 'Kimlik doğrulama uygulaması kodu',
    sw: 'Nambari ya programu ya uthibitishaji',
    am: 'የማረጋገጫ መተግበሪያ ኮድ',
    pl: 'Kod aplikacji uwierzytelniającej',
  },
  'Enter the code from your email or authenticator app.': {
    en: 'Enter the code from your email or authenticator app.',
    ja: 'メールまたは認証アプリのコードを入力してください。',
    'zh-CN': '请输入电子邮件或身份验证器应用中的验证码。',
    'zh-TW': '請輸入電子郵件或驗證器應用程式中的驗證碼。',
    es: 'Introduce el código de tu correo electrónico o de la aplicación de autenticación.',
    pt: 'Insira o código do seu e-mail ou app autenticador.',
    fr: 'Saisissez le code reçu par e-mail ou généré par l’application d’authentification.',
    de: 'Gib den Code aus deiner E-Mail oder Authenticator-App ein.',
    ko: '이메일 또는 인증 앱의 코드를 입력하세요.',
    ru: 'Введите код из письма или приложения-аутентификатора.',
    id: 'Masukkan kode dari email atau aplikasi autentikator.',
    ar: 'أدخل الرمز الوارد في بريدك الإلكتروني أو الظاهر في تطبيق المصادقة.',
    it: 'Inserisci il codice ricevuto via email o generato dall’app di autenticazione.',
    th: 'กรอกรหัสจากอีเมลหรือแอปยืนยันตัวตนของคุณ',
    vi: 'Nhập mã trong email hoặc ứng dụng xác thực của bạn.',
    hi: 'अपने ईमेल या प्रमाणीकरण ऐप से कोड दर्ज करें।',
    bn: 'আপনার ইমেইল বা প্রমাণীকরণ অ্যাপ থেকে কোড লিখুন।',
    tr: 'E-posta veya kimlik doğrulama uygulamanızdan kod girin.',
    sw: 'Ingiza msimbo kutoka barua pepe yako au programu ya uthibitishaji.',
    am: 'ከኢሜይል ወይም ከማረጋገጫ መተግበሪያዎ ኮዱን ያስገቡ።',
    pl: 'Wprowadź kod z e-maila lub aplikacji uwierzytelniającej.',
  },
  or: {
    en: 'or',
    ja: 'または',
    'zh-CN': '或',
    'zh-TW': '或',
    es: 'o',
    pt: 'ou',
    fr: 'ou',
    de: 'oder',
    ko: '또는',
    ru: 'или',
    id: 'atau',
    ar: 'أو',
    it: 'oppure',
    th: 'หรือ',
    vi: 'hoặc',
    hi: 'या',
    bn: 'অথবা',
    tr: 'veya',
    sw: 'au',
    am: 'ወይም',
    pl: 'lub',
  },
  'Continue with another account': {
    en: 'Continue with another account',
    ja: '他のアカウントで続行',
    'zh-CN': '使用其他账户继续',
    'zh-TW': '使用其他帳戶繼續',
    es: 'Continuar con otra cuenta',
    pt: 'Continuar com outra conta',
    fr: 'Continuer avec un autre compte',
    de: 'Mit einem anderen Konto fortfahren',
    ko: '다른 계정으로 계속',
    ru: 'Продолжить с другой учетной записью',
    id: 'Lanjutkan dengan akun lain',
    ar: 'المتابعة باستخدام حساب آخر',
    it: 'Continua con un altro account',
    th: 'ดำเนินการต่อด้วยบัญชีอื่น',
    vi: 'Tiếp tục bằng tài khoản khác',
    hi: 'एक और खाते के साथ जारी रखें',
    bn: 'অন্য অ্যাকাউন্ট দিয়ে চালিয়ে যান',
    tr: 'Başka bir hesapla devam edin .',
    sw: 'Endelea na akaunti nyingine',
    am: 'በሌላ መለያ ይቀጥሉ',
    pl: 'Kontynuuj z innym kontem',
  },
  'Continue with external IdP': {
    en: 'Continue with external IdP',
    ja: '外部IdPで続行',
    'zh-CN': '使用外部 IdP 继续',
    'zh-TW': '使用外部 IdP 繼續',
    es: 'Continuar con IdP externo',
    pt: 'Continuar com IdP externo',
    fr: 'Continuer avec un IdP externe',
    de: 'Mit externem IdP fortfahren',
    ko: '외부 IdP로 계속',
    ru: 'Продолжить через внешний IdP',
    id: 'Lanjutkan dengan IdP eksternal',
    ar: 'المتابعة باستخدام موفّر هوية خارجي',
    it: 'Continua con un provider di identità esterno',
    th: 'ดำเนินการต่อด้วยผู้ให้บริการข้อมูลประจำตัวภายนอก',
    vi: 'Tiếp tục với nhà cung cấp danh tính bên ngoài',
    hi: 'बाहरी आईडीपी के साथ जारी रखें',
    bn: 'বাহ্যিক আইডিপি দিয়ে চালিয়ে যান',
    tr: 'Dış IdP ile devam edin',
    sw: 'Endelea na IdP nje',
    am: 'የውጭ IdP ጋር መቀጠል',
    pl: 'Kontynuuj z zewnętrznym IdP',
  },
  'Ext. IdP': {
    en: 'Ext. IdP',
    ja: 'Ext. IdP',
    'zh-CN': 'Ext. IdP',
    'zh-TW': 'Ext. IdP',
    es: 'Ext. IdP',
    pt: 'Ext. IdP',
    fr: 'Ext. IdP',
    de: 'Ext. IdP',
    ko: 'Ext. IdP',
    ru: 'Ext. IdP',
    id: 'Ext. IdP',
    ar: 'موفّر هوية خارجي',
    it: 'IdP esterno',
    th: 'IdP ภายนอก',
    vi: 'IdP bên ngoài',
    hi: 'एक्स. आईडीपी',
    bn: 'এক্সট্রা আইডিপি',
    tr: 'Ekstr. IdP',
    sw: 'Ex. IdP',
    am: 'ኤክስ. አይዲፒ',
    pl: 'Eks. IdP',
  },
  'Sign in': {
    en: 'Sign in',
    ja: 'ログイン',
    'zh-CN': '登录',
    'zh-TW': '登入',
    es: 'Iniciar sesión',
    pt: 'Entrar',
    fr: 'Se connecter',
    de: 'Anmelden',
    ko: '로그인',
    ru: 'Войти',
    id: 'Masuk',
    ar: 'تسجيل الدخول',
    it: 'Accedi',
    th: 'เข้าสู่ระบบ',
    vi: 'Đăng nhập',
    hi: 'साइन इन करें',
    bn: 'সাইন ইন করুন',
    tr: 'Giriş yap .',
    sw: 'Saini katika',
    am: 'ይመዝገቡ',
    pl: 'Zaloguj się',
  },
  'Sign in with directory password': {
    en: 'Sign in with directory password',
    ja: 'ディレクトリパスワードでサインイン',
    'zh-CN': '使用目录密码登录',
    'zh-TW': '使用目錄密碼登入',
    es: 'Iniciar sesión con contraseña de directorio',
    pt: 'Entrar com senha do diretório',
    fr: 'Se connecter avec le mot de passe du répertoire',
    de: 'Mit Verzeichnispasswort anmelden',
    ko: '디렉터리 비밀번호로 로그인',
    ru: 'Войти с паролем каталога',
    id: 'Masuk dengan kata sandi direktori',
    ar: 'تسجيل الدخول باستخدام كلمة مرور الدليل',
    it: 'Accedi con la password della directory',
    th: 'เข้าสู่ระบบด้วยรหัสผ่านไดเรกทอรี',
    vi: 'Đăng nhập bằng mật khẩu thư mục',
    hi: 'निर्देशिका पासवर्ड के साथ साइन इन करें',
    bn: 'ডিরেক্টরি পাসওয়ার্ড দিয়ে লগইন করুন',
    tr: 'Dizin şifresini kullanarak giriş yap',
    sw: 'Ingia na nenosiri la saraka',
    am: 'የመረጃ ቋት የይለፍ ቃል በመጠቀም ይግቡ',
    pl: 'Zaloguj się za pomocą hasła katalogowego',
  },
  'Consent confirmation': {
    en: 'Consent confirmation',
    ja: '同意確認',
    'zh-CN': '同意确认',
    'zh-TW': '同意確認',
    es: 'Confirmación de consentimiento',
    pt: 'Confirmação de consentimento',
    fr: 'Confirmation du consentement',
    de: 'Einwilligungsbestätigung',
    ko: '동의 확인',
    ru: 'Подтверждение согласия',
    id: 'Konfirmasi persetujuan',
    ar: 'تأكيد الموافقة',
    it: 'Conferma del consenso',
    th: 'ยืนยันความยินยอม',
    vi: 'Xác nhận sự đồng ý',
    hi: 'सहमति की पुष्टि',
    bn: 'সম্মতি নিশ্চিতকরণ',
    tr: 'İznin onaylanması',
    sw: 'Uthibitisho wa idhini',
    am: 'የስምምነት ማረጋገጫ',
    pl: 'Potwierdzenie zgody',
  },
  'Review the consent items required for this step.': {
    en: 'Review the consent items required for this step.',
    ja: 'このステップで必要な同意項目を確認してください。',
    'zh-CN': '请确认此步骤所需的同意项目。',
    'zh-TW': '請確認此步驟所需的同意項目。',
    es: 'Revisa los elementos de consentimiento requeridos para este paso.',
    pt: 'Revise os itens de consentimento necessários para esta etapa.',
    fr: 'Vérifiez les éléments de consentement requis pour cette étape.',
    de: 'Prüfen Sie die für diesen Schritt erforderlichen Einwilligungen.',
    ko: '이 단계에 필요한 동의 항목을 확인하세요.',
    ru: 'Проверьте пункты согласия, необходимые для этого шага.',
    id: 'Tinjau item persetujuan yang diperlukan untuk langkah ini.',
    ar: 'راجع بنود الموافقة المطلوبة لهذه الخطوة.',
    it: 'Controlla i consensi richiesti per questo passaggio.',
    th: 'ตรวจสอบรายการความยินยอมที่จำเป็นสำหรับขั้นตอนนี้',
    vi: 'Xem lại các mục đồng ý bắt buộc cho bước này.',
    hi: 'इस कदम के लिए आवश्यक सहमति के बिंदुओं की समीक्षा करें।',
    bn: 'এই পদক্ষেপের জন্য প্রয়োজনীয় সম্মতি পয়েন্টগুলি পর্যালোচনা করুন।',
    tr: 'Bu adım için gerekli onay noktalarını gözden geçirin.',
    sw: 'Angalia mambo yanayohitajika kwa ajili ya hatua hii.',
    am: 'ለዚህ እርምጃ የሚያስፈልጉትን ስምምነት ነጥቦች ተመልከት።',
    pl: 'Przejrzyj pozycje zgody wymagane dla tego kroku.',
  },
  'Security verification': {
    en: 'Security verification',
    ja: 'セキュリティ確認',
    'zh-CN': '安全验证',
    'zh-TW': '安全驗證',
    es: 'Verificación de seguridad',
    pt: 'Verificação de segurança',
    fr: 'Vérification de sécurité',
    de: 'Sicherheitsprüfung',
    ko: '보안 확인',
    ru: 'Проверка безопасности',
    id: 'Verifikasi keamanan',
    ar: 'التحقق الأمني',
    it: 'Verifica di sicurezza',
    th: 'การยืนยันความปลอดภัย',
    vi: 'Xác minh bảo mật',
    hi: 'सुरक्षा सत्यापन',
    bn: 'নিরাপত্তা যাচাইকরণ',
    tr: 'Güvenlik kontrolü',
    sw: 'Ukaguzi wa usalama',
    am: 'የደህንነት ማረጋገጫ',
    pl: 'Weryfikacja bezpieczeństwa',
  },
  Divider: {
    en: 'Divider',
    ja: '区切り線',
    'zh-CN': '分隔线',
    'zh-TW': '分隔線',
    es: 'Separador',
    pt: 'Divisor',
    fr: 'Séparateur',
    de: 'Trennlinie',
    ko: '구분선',
    ru: 'Разделитель',
    id: 'Pemisah',
    ar: 'فاصل',
    it: 'Separatore',
    th: 'เส้นคั่น',
    vi: 'Dòng phân cách',
    hi: 'विभाजक',
    bn: 'বিভাজক',
    tr: 'Bölücü',
    sw: 'Kigawanyiko',
    am: 'አከፋፋይ',
    pl: 'Podział',
  },
  'Account overview': {
    en: 'Account overview',
    ja: 'アカウント概要',
    'zh-CN': '账户概览',
    'zh-TW': '帳戶概覽',
    es: 'Resumen de la cuenta',
    pt: 'Visão geral da conta',
    fr: 'Aperçu du compte',
    de: 'Kontoübersicht',
    ko: '계정 개요',
    ru: 'Обзор учетной записи',
    id: 'Ikhtisar akun',
    ar: 'نظرة عامة على الحساب',
    it: 'Panoramica dell’account',
    th: 'ภาพรวมบัญชี',
    vi: 'Tổng quan tài khoản',
    hi: 'खाता अवलोकन',
    bn: 'অ্যাকাউন্টের সারসংক্ষেপ',
    tr: 'Hesap genel bakış',
    sw: 'Maoni ya jumla ya akaunti',
    am: 'የሂሳብ አጠቃላይ እይታ',
    pl: 'Ogólny przegląd rachunku',
  },
  'Manage your account': {
    en: 'Manage your account',
    ja: 'アカウントを管理',
    'zh-CN': '管理你的账户',
    'zh-TW': '管理你的帳戶',
    es: 'Gestiona tu cuenta',
    pt: 'Gerencie sua conta',
    fr: 'Gérez votre compte',
    de: 'Konto verwalten',
    ko: '계정 관리',
    ru: 'Управление учетной записью',
    id: 'Kelola akun Anda',
    ar: 'إدارة حسابك',
    it: 'Gestisci il tuo account',
    th: 'จัดการบัญชีของคุณ',
    vi: 'Quản lý tài khoản',
    hi: 'अपना खाता प्रबंधित करें',
    bn: 'আপনার অ্যাকাউন্ট পরিচালনা করুন',
    tr: 'Hesabınızı yönetin',
    sw: 'Kusimamia akaunti yako',
    am: 'መለያዎን ያስተዳድሩ',
    pl: 'Zarządzaj swoim kontem',
  },
  'User profile': {
    en: 'User profile',
    ja: 'ユーザー情報',
    'zh-CN': '用户资料',
    'zh-TW': '使用者資料',
    es: 'Perfil de usuario',
    pt: 'Perfil do usuário',
    fr: 'Profil utilisateur',
    de: 'Benutzerprofil',
    ko: '사용자 프로필',
    ru: 'Профиль пользователя',
    id: 'Profil pengguna',
    ar: 'الملف الشخصي للمستخدم',
    it: 'Profilo utente',
    th: 'โปรไฟล์ผู้ใช้',
    vi: 'Hồ sơ người dùng',
    hi: 'उपयोगकर्ता प्रोफ़ाइल',
    bn: 'ব্যবহারকারীর প্রোফাইল',
    tr: 'Kullanıcı Profili',
    sw: 'Profaili ya mtumiaji',
    am: 'የተጠቃሚ መገለጫ',
    pl: 'Profil użytkownika',
  },
  Devices: {
    en: 'Devices',
    ja: 'デバイス',
    'zh-CN': '设备',
    'zh-TW': '裝置',
    es: 'Dispositivos',
    pt: 'Dispositivos',
    fr: 'Appareils',
    de: 'Geräte',
    ko: '기기',
    ru: 'Устройства',
    id: 'Perangkat',
    ar: 'الأجهزة',
    it: 'Dispositivi',
    th: 'อุปกรณ์',
    vi: 'Thiết bị',
    hi: 'उपकरण',
    bn: 'ডিভাইস',
    tr: 'Aygıtlar',
    sw: 'Vifaa',
    am: 'መሳሪያዎች',
    pl: 'Urządzenia',
  },
  Sessions: {
    en: 'Sessions',
    ja: 'セッション',
    'zh-CN': '会话',
    'zh-TW': '工作階段',
    es: 'Sesiones',
    pt: 'Sessões',
    fr: 'Sessions',
    de: 'Sitzungen',
    ko: '세션',
    ru: 'Сеансы',
    id: 'Sesi',
    ar: 'الجلسات',
    it: 'Sessioni',
    th: 'เซสชัน',
    vi: 'Phiên đăng nhập',
    hi: 'सत्र',
    bn: 'অধিবেশন',
    tr: 'Sessiyonlar',
    sw: 'Mikutano',
    am: 'ስብሰባዎች',
    pl: 'Sesje',
  },
  Passkeys: {
    en: 'Passkeys',
    ja: 'Passkey',
    'zh-CN': '通行密钥',
    'zh-TW': '通行密鑰',
    es: 'Passkeys',
    pt: 'Passkeys',
    fr: 'Clés d’accès',
    de: 'Passkeys',
    ko: '패스키',
    ru: 'Ключи доступа',
    id: 'Passkey',
    ar: 'مفاتيح المرور',
    it: 'Passkey',
    th: 'Passkey',
    vi: 'Passkey',
    hi: 'पास कुंजी',
    bn: 'পাস কী',
    tr: 'Geçit anahtarları',
    sw: 'Vifunguo vya Kupitisha',
    am: 'የማለፍ ቁልፎች',
    pl: 'Kluczyki przejściowe',
  },
  'Authenticator app': {
    en: 'Authenticator app',
    ja: '認証アプリ',
    'zh-CN': '身份验证器应用',
    'zh-TW': '驗證器應用程式',
    es: 'Aplicación de autenticación',
    pt: 'Aplicativo autenticador',
    fr: 'Application d’authentification',
    de: 'Authentifizierungs-App',
    ko: '인증 앱',
    ru: 'Приложение-аутентификатор',
    id: 'Aplikasi autentikator',
    ar: 'تطبيق المصادقة',
    it: 'App di autenticazione',
    th: 'แอปยืนยันตัวตน',
    vi: 'Ứng dụng xác thực',
    hi: 'प्रमाणीकरण ऐप',
    bn: 'প্রমাণীকরণ অ্যাপ্লিকেশন',
    tr: 'Doğrulama uygulaması',
    sw: 'Programu ya uthibitishaji',
    am: 'የማረጋገጫ መተግበሪያ',
    pl: 'Aplikacja uwierzytelniająca',
  },
  'Consent information': {
    en: 'Consent information',
    ja: '同意情報',
    'zh-CN': '同意信息',
    'zh-TW': '同意資訊',
    es: 'Información de consentimiento',
    pt: 'Informações de consentimento',
    fr: 'Informations de consentement',
    de: 'Einwilligungsinformationen',
    ko: '동의 정보',
    ru: 'Информация о согласиях',
    id: 'Informasi persetujuan',
    ar: 'معلومات الموافقات',
    it: 'Informazioni sui consensi',
    th: 'ข้อมูลความยินยอม',
    vi: 'Thông tin đồng ý',
    hi: 'सहमति की जानकारी',
    bn: 'সম্মতি সংক্রান্ত তথ্য',
    tr: 'İzin verilmesiyle ilgili bilgiler',
    sw: 'Maelezo ya idhini',
    am: 'የስምምነት መረጃ',
    pl: 'Informacje dotyczące zgody',
  },
  'Account activity': {
    en: 'Account activity',
    ja: '操作履歴',
    'zh-CN': '账户活动',
    'zh-TW': '帳戶活動',
    es: 'Actividad de la cuenta',
    pt: 'Atividade da conta',
    fr: 'Activité du compte',
    de: 'Kontoaktivität',
    ko: '계정 활동',
    ru: 'Активность учетной записи',
    id: 'Aktivitas akun',
    ar: 'نشاط الحساب',
    it: 'Attività dell’account',
    th: 'กิจกรรมในบัญชี',
    vi: 'Hoạt động tài khoản',
    hi: 'खाता गतिविधि',
    bn: 'অ্যাকাউন্টের ক্রিয়াকলাপ',
    tr: 'Hesap faaliyetleri',
    sw: 'Shughuli za akaunti',
    am: 'የሂሳብ እንቅስቃሴ',
    pl: 'Działalność rachunku',
  },
  'Connected accounts': {
    en: 'Connected accounts',
    ja: '外部アカウント',
    'zh-CN': '已连接的账户',
    'zh-TW': '已連結的帳戶',
    es: 'Cuentas conectadas',
    pt: 'Contas conectadas',
    fr: 'Comptes connectés',
    de: 'Verknüpfte Konten',
    ko: '연결된 계정',
    ru: 'Связанные учетные записи',
    id: 'Akun terhubung',
    ar: 'الحسابات المرتبطة',
    it: 'Account collegati',
    th: 'บัญชีที่เชื่อมต่อ',
    vi: 'Tài khoản đã liên kết',
    hi: 'जुड़ा हुआ खाता',
    bn: 'সংযুক্ত অ্যাকাউন্ট',
    tr: 'Bağlı hesaplar',
    sw: 'Akaunti zilizounganishwa',
    am: 'የተገናኙ መለያዎች',
    pl: 'Konta połączone',
  },
  'Custom guidance': {
    en: 'Custom guidance',
    ja: 'カスタム案内',
    'zh-CN': '自定义指南',
    'zh-TW': '自訂指南',
    es: 'Orientación personalizada',
    pt: 'Orientação personalizada',
    fr: 'Guide personnalisé',
    de: 'Benutzerdefinierte Hinweise',
    ko: '사용자 지정 안내',
    ru: 'Пользовательские указания',
    id: 'Panduan khusus',
    ar: 'إرشادات مخصصة',
    it: 'Indicazioni personalizzate',
    th: 'คำแนะนำที่กำหนดเอง',
    vi: 'Hướng dẫn tùy chỉnh',
    hi: 'कस्टम मार्गदर्शन',
    bn: 'কাস্টম গাইড',
    tr: 'Özel rehberlik',
    sw: 'Mwongozo wa desturi',
    am: 'ብጁ መመሪያ',
    pl: 'Przewodnictwo na zamówienie',
  },
};

const SCREEN_TEXT_LOCALIZATION_ALIASES: Partial<
  Record<keyof typeof SCREEN_TEXT_LOCALIZATIONS, string[]>
> = {
  'Send code by email': ['Send verification code', '認証コードを送信'],
  'Sign in with authenticator app': ['Continue with authenticator app', '認証アプリで続行'],
  'Create account with authenticator app': ['認証アプリでアカウント作成'],
  'Authentication code': ['Code input', 'コード入力'],
  'Ext. IdP': ['Continue with external IdP', 'Sign in with Ext. IdP', 'Ext. IdPでログイン'],
  'Security verification': ['Security check'],
};

function defaultAuthenticationFields(screenKind: 'registration' | 'login'): ScreenField[] {
  const isRegistration = screenKind === 'registration';
  return [
    {
      field: 'auth.passkey',
      label: isRegistration ? 'Create Account with Passkey' : 'Sign in with Passkey',
      required: false,
      block_type: 'auth_widget',
      auth_method: 'passkey',
      order: 10,
    },
    {
      field: 'divider.or',
      label: 'or',
      required: false,
      block_type: 'divider',
      text: 'or',
      display_condition: { mode: 'feature_enabled', feature: 'mail_otp' },
      order: 20,
    },
    {
      field: 'auth.mail_otp',
      label: 'Send code by email',
      required: false,
      block_type: 'auth_widget',
      auth_method: 'mail_otp',
      order: 30,
    },
    {
      field: 'auth.totp',
      label: isRegistration
        ? 'Create account with authenticator app'
        : 'Sign in with authenticator app',
      required: false,
      block_type: 'auth_widget',
      auth_method: 'totp',
      order: 35,
    },
    {
      field: 'divider.other_accounts',
      label: 'Continue with another account',
      required: false,
      block_type: 'divider',
      text: 'Continue with another account',
      display_condition: { mode: 'feature_enabled', feature: 'external_idp' },
      order: 40,
    },
    {
      field: 'auth.external_idp',
      label: 'Ext. IdP',
      required: false,
      block_type: 'auth_widget',
      auth_method: 'external_idp',
      external_idp_show_action_text: false,
      order: 50,
    },
    {
      field: 'divider.directory_password',
      label: 'or',
      required: false,
      block_type: 'divider',
      text: 'or',
      display_condition: { mode: 'feature_enabled', feature: 'directory_password' },
      order: 55,
    },
    {
      field: 'auth.directory_password',
      label: 'Sign in with directory password',
      required: false,
      block_type: 'auth_widget',
      auth_method: 'directory_password',
      order: 60,
    },
  ];
}

export const DEFAULT_SCREENS: Array<{
  screen_key: string;
  display_name: string;
  description: string;
  screen_kind: ScreenKind;
  fields: ScreenField[];
  settings: ScreenSettings;
}> = [
  {
    screen_key: 'registration',
    display_name: 'Registration',
    description: 'Default registration screen.',
    screen_kind: 'registration',
    settings: { canvas_layout: 'narrow' },
    fields: [
      {
        field: 'heading.registration',
        label: 'Create your account',
        required: false,
        block_type: 'heading',
        order: 0,
      },
      ...defaultAuthenticationFields('registration'),
      {
        field: 'auth.switch_link',
        label: 'Already have an account? Sign in',
        required: false,
        block_type: 'auth_switch_link',
        order: 110,
      },
    ],
  },
  {
    screen_key: 'profile_completion',
    display_name: 'Profile completion',
    description: 'Default profile completion screen.',
    screen_kind: 'profile_completion',
    settings: { canvas_layout: 'narrow' },
    fields: [
      { field: 'name', label: 'Name', required: true, order: 10 },
      {
        field: 'preferred_username',
        label: 'Preferred username',
        required: false,
        order: 20,
      },
    ],
  },
  {
    screen_key: 'login',
    display_name: 'Login',
    description: 'Default login screen.',
    screen_kind: 'login',
    settings: { canvas_layout: 'narrow' },
    fields: [
      {
        field: 'heading.login',
        label: 'Sign in',
        required: false,
        block_type: 'heading',
        order: 0,
      },
      ...defaultAuthenticationFields('login'),
      {
        field: 'auth.guest',
        label: 'Continue as a guest',
        required: false,
        block_type: 'guest_login_widget',
        order: 100,
      },
      {
        field: 'auth.switch_link',
        label: "Don't have an account? Create one",
        required: false,
        block_type: 'auth_switch_link',
        order: 110,
      },
    ],
  },
  {
    screen_key: 'code_input',
    display_name: 'Code input',
    description: 'Default code input screen.',
    screen_kind: 'code_input',
    settings: { canvas_layout: 'narrow' },
    fields: [
      {
        field: 'heading.code_input',
        label: 'Enter verification code',
        required: false,
        block_type: 'heading',
        order: 0,
      },
      {
        field: 'auth.code_input',
        label: 'Authentication code',
        required: true,
        block_type: 'code_input_widget',
        auth_method: 'mail_otp',
        code_input_mode: 'auto',
        text: 'Enter the code from your email or authenticator app.',
        order: 10,
      },
    ],
  },
  {
    screen_key: 'consent',
    display_name: 'Consent',
    description: 'Default consent confirmation screen.',
    screen_kind: 'consent',
    settings: { canvas_layout: 'narrow' },
    fields: [
      {
        field: 'consent.policy',
        label: 'Consent confirmation',
        required: true,
        block_type: 'consent_widget',
        text: 'Review the consent items required for this step.',
        order: 10,
      },
    ],
  },
  {
    screen_key: 'account_overview',
    display_name: 'Account overview',
    description: 'Account page introduction and safe navigation guidance.',
    screen_kind: 'account',
    settings: { canvas_layout: 'wide' },
    fields: [
      {
        field: 'account.upgrade',
        label: 'Register your account',
        required: false,
        block_type: 'account_upgrade_widget',
        order: 5,
      },
      {
        field: 'heading.account_overview',
        label: 'Manage your account',
        required: false,
        block_type: 'heading',
        order: 10,
      },
    ],
  },
  {
    screen_key: 'account_launchers',
    display_name: 'Application launchers',
    description: 'Search and open the applications available to the signed-in account.',
    screen_kind: 'account',
    settings: { canvas_layout: 'wide' },
    fields: [
      {
        field: 'account.launchers',
        label: 'My applications',
        required: false,
        block_type: 'account_launcher_widget',
        order: 10,
      },
    ],
  },
  {
    screen_key: 'account_profile',
    display_name: 'User profile',
    description: 'View and update account profile information.',
    screen_kind: 'account',
    settings: { canvas_layout: 'wide' },
    fields: [
      {
        field: 'account.profile',
        label: 'User profile',
        required: false,
        block_type: 'account_profile_widget',
        order: 10,
      },
    ],
  },
  {
    screen_key: 'account_devices',
    display_name: 'Connected apps and devices',
    description: 'Show native apps and devices linked to the account.',
    screen_kind: 'account',
    settings: { canvas_layout: 'wide' },
    fields: [
      {
        field: 'account.devices',
        label: 'Connected apps and devices',
        required: false,
        block_type: 'account_device_list_widget',
        order: 10,
      },
    ],
  },
  {
    screen_key: 'account_sessions',
    display_name: 'Signed-in devices',
    description: 'Review and revoke browsers and devices currently signed in to the account.',
    screen_kind: 'account',
    settings: { canvas_layout: 'wide' },
    fields: [
      {
        field: 'account.sessions',
        label: 'Signed-in devices',
        required: false,
        block_type: 'account_session_widget',
        order: 10,
      },
    ],
  },
  {
    screen_key: 'account_passkeys',
    display_name: 'Passkeys',
    description: 'Register and remove account passkeys.',
    screen_kind: 'account',
    settings: { canvas_layout: 'wide' },
    fields: [
      {
        field: 'account.passkeys',
        label: 'Passkeys',
        required: false,
        block_type: 'account_passkey_widget',
        order: 10,
      },
    ],
  },
  {
    screen_key: 'account_totp',
    display_name: 'Authenticator app',
    description: 'Manage authenticator apps and backup codes.',
    screen_kind: 'account',
    settings: { canvas_layout: 'wide' },
    fields: [
      {
        field: 'account.totp',
        label: 'Authenticator app',
        required: false,
        block_type: 'account_totp_widget',
        order: 10,
      },
    ],
  },
  {
    screen_key: 'account_consents',
    display_name: 'Consent information',
    description: 'Review and withdraw document acceptances and release grants.',
    screen_kind: 'account',
    settings: { canvas_layout: 'wide' },
    fields: [
      {
        field: 'account.consents',
        label: 'Consent information',
        required: false,
        block_type: 'account_consent_widget',
        order: 10,
      },
    ],
  },
  {
    screen_key: 'account_activity',
    display_name: 'Account activity',
    description: 'Show recent account-management operations.',
    screen_kind: 'account',
    settings: { canvas_layout: 'wide' },
    fields: [
      {
        field: 'account.activity',
        label: 'Account activity',
        required: false,
        block_type: 'account_activity_widget',
        order: 10,
      },
    ],
  },
  {
    screen_key: 'account_social_accounts',
    display_name: 'Connected accounts',
    description: 'Show connected external accounts when the feature is available.',
    screen_kind: 'account',
    settings: { canvas_layout: 'wide' },
    fields: [
      {
        field: 'account.social_accounts',
        label: 'Connected accounts',
        required: false,
        block_type: 'account_social_account_widget',
        order: 10,
      },
    ],
  },
  {
    screen_key: 'account_custom',
    display_name: 'Custom guidance',
    description: 'Tenant-specific account guidance without account mutations.',
    screen_kind: 'account',
    settings: { canvas_layout: 'wide' },
    fields: [
      {
        field: 'heading.account_custom',
        label: 'Account guidance',
        required: false,
        block_type: 'heading',
        order: 10,
      },
      {
        field: 'text.account_custom',
        label: 'Guidance text',
        required: false,
        block_type: 'text',
        text: 'Add tenant-specific account guidance here.',
        order: 20,
      },
    ],
  },
];

const EDITABLE_DEFAULT_KEYS = new Set<string>(EDITABLE_DEFAULT_SCREEN_KEYS);
/** Independent, immutable templates for editable default screens. */
const DEFAULT_EDITABLE_TEMPLATES = DEFAULT_SCREENS.filter((screen) =>
  EDITABLE_DEFAULT_KEYS.has(screen.screen_key)
).map((source) => ({ ...source, screen_key: `${source.screen_key}_template`, source }));
const DEFAULT_SCREEN_SEEDS = [
  ...DEFAULT_SCREENS.map((screen) => ({ screen, source: screen, template: false })),
  ...DEFAULT_EDITABLE_TEMPLATES.map((screen) => ({
    screen,
    source: screen.source,
    template: true,
  })),
];

/** The keys of default screens and templates: a newly created screen cannot take one. */
const RESERVED_SCREEN_KEYS = new Set(
  [...DEFAULT_SCREENS, ...DEFAULT_EDITABLE_TEMPLATES].map((screen) => screen.screen_key)
);
const EDITABLE_DEFAULT_KINDS = new Map(
  DEFAULT_SCREENS.filter((screen) => EDITABLE_DEFAULT_KEYS.has(screen.screen_key)).map((screen) => [
    screen.screen_key,
    screen.screen_kind,
  ])
);

function invalid(c: AdminContext, error_description: string): Response {
  return c.json({ error: 'invalid_request', error_description }, 400);
}

function notFound(c: AdminContext, error_description: string): Response {
  return c.json({ error: 'not_found', error_description }, 404);
}

function nowMs(): number {
  return Date.now();
}

/** A row's version: rows from before the column existed read as version 1. */
function readVersion(row: Row): number {
  const version = Number(row.version);
  return Number.isSafeInteger(version) && version > 0 ? version : 1;
}

const versionEtag = (version: number) => `"${version}"`;

/** The version in If-Match: "3", 3 or "v3"; null when absent, NaN when unreadable. */
function parseIfMatchVersion(c: AdminContext): number | null {
  const raw = typeof c.req.header === 'function' ? c.req.header('if-match') : undefined;
  if (!raw) return null;
  const normalized = raw.trim().replace(/^W\//, '').replace(/^"|"$/g, '').replace(/^v/, '');
  const version = /^\d+$/.test(normalized) ? Number.parseInt(normalized, 10) : Number.NaN;
  return Number.isSafeInteger(version) && version > 0 ? version : Number.NaN;
}

function setEtag(c: AdminContext, version: number): void {
  if (typeof c.header === 'function') c.header('ETag', versionEtag(version));
}

function screenKeyTaken(c: AdminContext): Response {
  return c.json(
    { error: 'screen_key_taken', error_description: 'A screen with this key already exists' },
    409
  );
}

/** A unique-index refusal, as D1 (SQLite) and PostgreSQL word it. */
function isUniqueViolation(error: unknown): boolean {
  const record = error && typeof error === 'object' ? (error as Record<string, unknown>) : {};
  const message = error instanceof Error ? error.message : String(error);
  return (
    record.code === '23505' ||
    /UNIQUE constraint failed|duplicate key value violates unique constraint/i.test(message)
  );
}

function conflict(c: AdminContext, currentVersion: number): Promise<Response> {
  return createErrorResponse(c, AR_ERROR_CODES.ADMIN_CONFLICT, {
    extensions: {
      details: {
        conflict: {
          reason: 'concurrent_modification',
          actual_version: currentVersion,
          current_etag: versionEtag(currentVersion),
        },
      },
      current_version: currentVersion,
    },
  });
}

function readTrimmed(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function normalizeScreenKey(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 96);
}

function readBoolean(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  return fallback;
}

/**
 * A part's type. No type is an attribute's input (`identity_field`, as screens always saved them);
 * a type that is not one of the parts is refused when saving (`strict`), and read as an input when
 * reading a stored screen (screens saved before the check).
 */
function readBlockType(value: unknown, strict: boolean): ScreenField['block_type'] | null {
  if (value === undefined || value === null || value === '') return 'identity_field';
  if (typeof value === 'string' && SCREEN_BLOCK_TYPES.has(value)) {
    return value as ScreenField['block_type'];
  }
  return strict ? null : 'identity_field';
}

function readValueType(value: unknown): ScreenField['value_type'] {
  return typeof value === 'string' && SCREEN_VALUE_TYPES.has(value)
    ? (value as ScreenField['value_type'])
    : undefined;
}

function readHumanVerificationTiming(value: unknown): ScreenField['human_verification_timing'] {
  return typeof value === 'string' && SCREEN_HUMAN_VERIFICATION_TIMINGS.has(value)
    ? (value as ScreenField['human_verification_timing'])
    : undefined;
}

/**
 * How a `consent_widget` shows the text of a statement unless the Flow step's entry for it says
 * otherwise (`display`: in place or in a dialog; `require_scroll`: the text has to be scrolled to
 * its end first). Which statements are asked, and in which order, is the Flow step's, not the
 * screen's. A string is why it cannot be saved; reading a stored screen (not strict) leaves out
 * what is unusable.
 */
function readConsentDefaults(
  record: Row,
  blockType: NonNullable<ScreenField['block_type']>,
  field: string,
  strict: boolean
): Pick<ScreenField, 'consent_display' | 'consent_require_scroll'> | string {
  if (blockType !== 'consent_widget') return {};
  const where = `Field "${field}"`;
  const result: Pick<ScreenField, 'consent_display' | 'consent_require_scroll'> = {};
  const display = record.consent_display;
  if (display !== undefined && display !== null) {
    if ((SCREEN_CONSENT_DISPLAYS as readonly unknown[]).includes(display)) {
      result.consent_display = display as ScreenConsentDisplay;
    } else if (strict) {
      return `${where}: consent_display must be inline or modal`;
    }
  }
  const scroll = record.consent_require_scroll;
  if (scroll !== undefined && scroll !== null) {
    if (typeof scroll === 'boolean') {
      if (scroll) result.consent_require_scroll = true;
    } else if (strict) {
      return `${where}: consent_require_scroll must be a boolean`;
    }
  }
  return result;
}

function readCodeInputMode(value: unknown): ScreenField['code_input_mode'] {
  return typeof value === 'string' && SCREEN_CODE_INPUT_MODES.has(value)
    ? (value as ScreenField['code_input_mode'])
    : undefined;
}

function readDisplayCondition(value: unknown): ScreenDisplayCondition | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Row;
  const mode =
    typeof record.mode === 'string' && SCREEN_DISPLAY_CONDITION_MODES.has(record.mode)
      ? record.mode
      : 'always';
  if (mode === 'hidden') return { mode: 'hidden' };
  if (mode === 'feature_enabled') {
    const feature = readTrimmed(record.feature);
    return {
      mode: 'feature_enabled',
      feature:
        feature && SCREEN_DISPLAY_CONDITION_FEATURES.has(feature)
          ? (feature as ScreenDisplayCondition['feature'])
          : 'passkey',
    };
  }
  return undefined;
}

function readPositiveInteger(value: unknown, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value)) return undefined;
  if (value < 1 || value > max) return undefined;
  return value;
}

function normalizeSettings(value: unknown): ScreenSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { canvas_layout: 'narrow' };
  }
  const record = value as Row;
  return {
    canvas_layout: record.canvas_layout === 'wide' ? 'wide' : 'narrow',
    base_preset_key:
      typeof record.base_preset_key === 'string' &&
      /^[a-z0-9_-]{1,96}$/u.test(record.base_preset_key)
        ? record.base_preset_key
        : undefined,
    base_preset_version:
      typeof record.base_preset_version === 'number' &&
      Number.isInteger(record.base_preset_version) &&
      record.base_preset_version > 0
        ? record.base_preset_version
        : undefined,
  };
}

function readSafeLinkHref(value: unknown): string | null | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  if (typeof value !== 'string') return null;
  const href = value.trim().slice(0, 2048);
  if (!href) return undefined;
  if (href.startsWith('#') && /^#[A-Za-z][A-Za-z0-9_-]{0,127}$/u.test(href)) return href;
  if (href.startsWith('/') && !href.startsWith('//')) return href;
  try {
    const parsed = new URL(href);
    return parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

/** What a `link` part does, and how it is drawn. A string is why it cannot be saved. */
function readLinkTarget(
  record: Row,
  blockType: NonNullable<ScreenField['block_type']>,
  field: string,
  strict: boolean
): Pick<ScreenField, 'href' | 'link_action' | 'link_exit' | 'link_style'> | string {
  const href = readSafeLinkHref(record.href);
  if (blockType !== 'link') return { href };
  const where = `Field "${field}"`;
  const rawAction = record.link_action;
  const action =
    rawAction === undefined || rawAction === null || rawAction === ''
      ? 'url'
      : (SCREEN_LINK_ACTIONS as readonly unknown[]).includes(rawAction)
        ? (rawAction as ScreenLinkAction)
        : undefined;
  if (!action) {
    if (strict) return `${where}: link_action must be one of ${SCREEN_LINK_ACTIONS.join(', ')}`;
    return { href };
  }
  const rawStyle = record.link_style;
  const style = (SCREEN_LINK_STYLES as readonly unknown[]).includes(rawStyle)
    ? (rawStyle as ScreenLinkStyle)
    : undefined;
  if (strict && rawStyle !== undefined && rawStyle !== null && !style) {
    return `${where}: link_style must be text or button`;
  }
  const drawn = style === 'button' ? { link_style: style } : {};
  if (action === 'url') {
    if (!href) return `${where}: a link needs an https URL or a path on this site`;
    return { href, ...drawn };
  }
  // An exit of the screen: where it leads is the Flow's, so it has no URL of its own.
  if (strict && record.href !== undefined && record.href !== null && record.href !== '') {
    return `${where}: a link that leaves the screen by an exit has no URL`;
  }
  if (action !== 'exit') return { link_action: action, ...drawn };
  const exit = typeof record.link_exit === 'string' ? record.link_exit.trim() : '';
  if (!SCREEN_LINK_EXIT_PATTERN.test(exit)) {
    return `${where}: link_exit must be a lower-case name (letters, digits, _), up to 40 characters`;
  }
  if (SCREEN_RESERVED_EXITS.includes(exit)) {
    return `${where}: the exit "${exit}" is the screen's own; give another name`;
  }
  return { link_action: action, link_exit: exit, ...drawn };
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value === 'object') return value as T;
  if (typeof value !== 'string') return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

/** The key of an answer not stored to the profile: a plain identifier, never an attribute path. */
const ANSWER_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/u;

/**
 * Names an answer of its own may not take: the standard claims, the claims a token reserves, and
 * Authrim's own. An answer so named could later be read as that claim.
 */
function isReservedAnswerKey(key: string): boolean {
  const lower = key.toLowerCase();
  return (
    lower in OIDC_STANDARD_CLAIM_SCOPE ||
    (RESERVED_CLAIMS as readonly string[]).includes(lower) ||
    lower.startsWith('authrim_')
  );
}

type FieldsResult = { ok: true; fields: ScreenField[] } | { ok: false; error: string };

function readAnswerTargets(value: unknown): ScreenAnswerTarget[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const targets: ScreenAnswerTarget[] = [];
  for (const target of value) {
    if (!SCREEN_ANSWER_TARGETS.includes(target as ScreenAnswerTarget)) return null;
    if (!targets.includes(target as ScreenAnswerTarget)) targets.push(target as ScreenAnswerTarget);
  }
  // In a fixed order, so the same choice is saved the same way.
  return SCREEN_ANSWER_TARGETS.filter((target) => targets.includes(target));
}

function readFieldOptions(value: unknown, where: string): ScreenFieldOption[] | string {
  if (!Array.isArray(value) || value.length === 0)
    return `${where}: options must list at least one choice`;
  if (value.length > MAX_SCREEN_FIELD_OPTIONS) {
    return `${where}: at most ${MAX_SCREEN_FIELD_OPTIONS} options`;
  }
  const options: ScreenFieldOption[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return `${where}: each option must be an object`;
    }
    const option = raw as Row;
    const optionValue = readTrimmed(option.value);
    const label = readTrimmed(option.label) ?? optionValue;
    if (!optionValue) return `${where}: an option value must not be empty`;
    if (optionValue.length > MAX_SCREEN_OPTION_VALUE_LENGTH) {
      return `${where}: option values must be at most ${MAX_SCREEN_OPTION_VALUE_LENGTH} characters`;
    }
    if (label && label.length > MAX_SCREEN_OPTION_LABEL_LENGTH) {
      return `${where}: option labels must be at most ${MAX_SCREEN_OPTION_LABEL_LENGTH} characters`;
    }
    if (options.some((existing) => existing.value === optionValue)) {
      return `${where}: option "${optionValue}" is listed twice`;
    }
    options.push({ value: optionValue, label: label ?? optionValue });
  }
  return options;
}

/**
 * What an input part answers: an attribute of the profile (the default), or an answer of its own
 * with where it goes. Null for a part that is not an input. A string is why it cannot be saved.
 */
function readInputAnswer(
  record: Row,
  blockType: NonNullable<ScreenField['block_type']>,
  field: string,
  strict: boolean
):
  | Pick<ScreenField, 'show_label' | 'store_to_profile' | 'answer_targets' | 'options'>
  | string
  | null {
  if (!(SCREEN_INPUT_BLOCK_TYPES as readonly string[]).includes(blockType)) return null;
  const where = `Field "${field}"`;
  const showLabel =
    record.show_label === undefined ? undefined : readBoolean(record.show_label, true);
  const storeToProfile =
    record.store_to_profile === undefined ? true : readBoolean(record.store_to_profile, true);
  const isChoice = (SCREEN_CHOICE_BLOCK_TYPES as readonly string[]).includes(blockType);
  if (storeToProfile) {
    if (strict && record.answer_targets !== undefined && record.answer_targets !== null) {
      return `${where}: answer_targets is only for a part not stored to the profile`;
    }
    if (strict && record.options !== undefined && record.options !== null) {
      return `${where}: a part stored to the profile takes its options from the Identity Schema`;
    }
    return { ...(showLabel === false ? { show_label: false } : {}) };
  }
  if (strict && !ANSWER_KEY_PATTERN.test(field)) {
    return `${where}: the key of an answer not stored to the profile must be a letter followed by letters, digits or _ (at most 64)`;
  }
  if (strict && isReservedAnswerKey(field)) {
    return `${where}: an answer not stored to the profile must not use a standard claim's name`;
  }
  const targets = readAnswerTargets(record.answer_targets);
  if (!targets) {
    if (strict) return `${where}: answer_targets must list flow_event, record or both`;
  }
  let options: ScreenFieldOption[] | undefined;
  if (isChoice) {
    const read = readFieldOptions(record.options, where);
    if (typeof read === 'string') {
      if (strict) return read;
    } else {
      options = read;
    }
  } else if (strict && record.options !== undefined && record.options !== null) {
    return `${where}: only a select or radio part has options`;
  }
  return {
    ...(showLabel === false ? { show_label: false } : {}),
    store_to_profile: false,
    answer_targets: targets ?? [...SCREEN_ANSWER_TARGETS],
    ...(options ? { options } : {}),
  };
}

/**
 * The parts of a screen as they are saved: each one checked and with only the properties it has.
 * `strict` (a save) refuses what cannot be saved, with the reason; reading a stored screen is not
 * strict, so a screen saved before a check still opens.
 */
function normalizeFieldsDetailed(value: unknown, strict = true): FieldsResult {
  if (!Array.isArray(value)) return { ok: false, error: 'fields must be an array' };
  const fields: ScreenField[] = [];
  const answerKeys = new Set<string>();
  const profileKeys = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== 'object')
      return { ok: false, error: 'Each field must be an object' };
    const record = item as Row;
    const field = readTrimmed(record.field);
    const label = readTrimmed(record.label);
    if (!field || !label) return { ok: false, error: 'Each field needs a field and a label' };
    const blockType = readBlockType(record.block_type, strict);
    if (!blockType) return { ok: false, error: `Field "${field}": unknown block_type` };
    const link = readLinkTarget(record, blockType, field, strict);
    if (typeof link === 'string') return { ok: false, error: link };
    const consent = readConsentDefaults(record, blockType, field, strict);
    if (typeof consent === 'string') return { ok: false, error: consent };
    const answer = readInputAnswer(record, blockType, field, strict);
    if (typeof answer === 'string') return { ok: false, error: answer };
    // An answer of its own must not share a key with another answer, nor with an attribute the
    // screen asks (the two could not be told apart), in any spelling of the key.
    if (answer) {
      const key = attributeKeyOf(field);
      if (answer.store_to_profile === false) {
        if (answerKeys.has(key)) {
          return {
            ok: false,
            error: `Field "${field}": two parts of the screen use the same answer key`,
          };
        }
        if (profileKeys.has(key)) {
          return {
            ok: false,
            error: `Field "${field}": an answer not stored to the profile shares its key with an attribute the screen asks`,
          };
        }
        answerKeys.add(key);
      } else {
        if (answerKeys.has(key)) {
          return {
            ok: false,
            error: `Field "${field}": an answer not stored to the profile shares its key with an attribute the screen asks`,
          };
        }
        profileKeys.add(key);
      }
    }
    fields.push({
      field,
      label: label.slice(0, 200),
      required: readBoolean(record.required, false),
      block_type: blockType,
      block_id: readTrimmed(record.block_id) ?? undefined,
      // The legacy yes/no input: only on a text input stored to the profile (a checkbox needs
      // none, and an answer of its own is asked with a checkbox).
      value_type:
        blockType === 'identity_field' && answer?.store_to_profile !== false
          ? readValueType(record.value_type)
          : undefined,
      auth_method: readTrimmed(record.auth_method),
      code_input_mode: readCodeInputMode(record.code_input_mode),
      external_idp_show_action_text:
        record.external_idp_show_action_text === undefined
          ? undefined
          : readBoolean(record.external_idp_show_action_text, false),
      text: readTrimmed(record.text)?.slice(0, 4000),
      help_text: readTrimmed(record.help_text)?.slice(0, 1000),
      placeholder: readTrimmed(record.placeholder)?.slice(0, 500),
      ...link,
      ...consent,
      human_verification_timing: readHumanVerificationTiming(record.human_verification_timing),
      display_condition: readDisplayCondition(record.display_condition),
      layout_columns: readPositiveInteger(record.layout_columns, 4),
      layout_column: readPositiveInteger(record.layout_column, 4),
      order:
        typeof record.order === 'number' && Number.isInteger(record.order)
          ? record.order
          : undefined,
      ...(answer ?? {}),
    });
  }
  return { ok: true, fields };
}

/** An attribute key as the run time reads it from a part (`field.canonical.` names the same one). */
function attributeKeyOf(field: string): string {
  const normalized = field.trim().toLowerCase();
  return normalized.startsWith('field.canonical.')
    ? normalized.slice('field.canonical.'.length)
    : normalized;
}

/**
 * The checks a save makes against the tenant's Identity Schema: a choice part stored to the
 * profile names a single-valued enum attribute, a checkbox a single-valued boolean one; and an
 * answer not stored to the profile does not take an attribute's key (it would then be read as
 * that attribute). A text input stays as lenient as before (screens name attributes that are not
 * custom ones, such as the standard claims). Null when the parts pass.
 */
async function schemaProblemOf(
  db: { query<T>(sql: string, params: unknown[]): Promise<T[]> },
  tenantId: string,
  fields: ScreenField[]
): Promise<string | null> {
  const needsSchema = fields.some(
    (field) =>
      field.store_to_profile === false ||
      field.block_type === 'select' ||
      field.block_type === 'radio' ||
      field.block_type === 'checkbox'
  );
  if (!needsSchema) return null;
  const rows = await db.query<{
    field_key: string;
    field_type: string;
    cardinality: string | null;
    is_active: number | boolean;
  }>(
    `SELECT field_key, field_type, cardinality, is_active
       FROM custom_claim_schemas WHERE tenant_id = ?`,
    [tenantId]
  );
  // Every key, active or not, for the answers of their own; the active attribute of a key for
  // the parts that answer one (a key may have an inactive row beside its active one).
  const allKeys = new Set(rows.map((row) => attributeKeyOf(row.field_key)));
  const schemas = new Map(
    rows
      .filter((row) => readBoolean(row.is_active, false))
      .map((row) => [attributeKeyOf(row.field_key), row])
  );
  for (const field of fields) {
    const where = `Field "${field.field}"`;
    if (field.store_to_profile === false) {
      if (allKeys.has(attributeKeyOf(field.field))) {
        return `${where}: an answer not stored to the profile must not use an attribute's key`;
      }
      continue;
    }
    const wanted =
      field.block_type === 'select' || field.block_type === 'radio'
        ? 'enum'
        : field.block_type === 'checkbox'
          ? 'boolean'
          : null;
    if (!wanted) continue;
    const schema = schemas.get(attributeKeyOf(field.field));
    if (!schema) {
      return `${where}: names no active attribute of the Identity Schema`;
    }
    if (schema.field_type !== wanted) {
      return `${where}: a ${field.block_type} part needs an attribute of type ${wanted}`;
    }
    if (schema.cardinality === 'multi') {
      return `${where}: a ${field.block_type} part cannot answer a multi-valued attribute`;
    }
  }
  return null;
}

/** The parts of a screen as a save would keep them, or null when they cannot be saved. */
function normalizeFields(value: unknown): ScreenField[] | null {
  const result = normalizeFieldsDetailed(value, true);
  return result.ok ? result.fields : null;
}

function validateAccountScreenFields(fields: ScreenField[]): string | null {
  if (fields.some((field) => !ACCOUNT_SCREEN_BLOCK_TYPES.has(field.block_type ?? ''))) {
    return 'Account screens may only contain Account Widgets and supported content blocks';
  }
  // The account page is not a flow: a link there opens a URL, it leaves by no exit.
  if (fields.some((field) => field.block_type === 'link' && field.link_action)) {
    return 'A link on an account screen can only open a URL';
  }
  const primaryWidgets = fields.filter((field) =>
    ACCOUNT_WIDGET_BLOCK_TYPES.has(field.block_type ?? '')
  );
  if (primaryWidgets.length > 1) {
    return 'Account screens may contain at most one primary Account Widget';
  }
  return null;
}

/** The translated labels of a part's own options: by option value, the labels kept short. */
function localizedOptionsOf(value: unknown): { options?: Record<string, string> } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const options: Record<string, string> = {};
  for (const [optionValue, label] of Object.entries(value as Row).slice(
    0,
    MAX_SCREEN_FIELD_OPTIONS
  )) {
    if (!optionValue || optionValue.length > MAX_SCREEN_OPTION_VALUE_LENGTH) continue;
    if (
      optionValue === '__proto__' ||
      optionValue === 'constructor' ||
      optionValue === 'prototype'
    ) {
      continue;
    }
    if (typeof label !== 'string' || !label.trim()) continue;
    options[optionValue] = label.trim().slice(0, MAX_SCREEN_OPTION_LABEL_LENGTH);
  }
  return Object.keys(options).length > 0 ? { options } : {};
}

function normalizeLocalizations(value: unknown): Record<string, ScreenLocalization> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const result: Record<string, ScreenLocalization> = {};
  for (const [locale, rawLocalization] of Object.entries(value as Row)) {
    if (!SCREEN_LOCALIZATION_LANGUAGES.includes(locale as ScreenLocalizationLanguage)) continue;
    if (!rawLocalization || typeof rawLocalization !== 'object' || Array.isArray(rawLocalization)) {
      continue;
    }
    const localization = rawLocalization as Row;
    const fields: NonNullable<ScreenLocalization['fields']> = {};
    if (
      localization.fields &&
      typeof localization.fields === 'object' &&
      !Array.isArray(localization.fields)
    ) {
      for (const [key, rawField] of Object.entries(localization.fields as Row).slice(0, 256)) {
        if (!/^[A-Za-z0-9._-]{1,160}$/u.test(key)) continue;
        if (!rawField || typeof rawField !== 'object' || Array.isArray(rawField)) continue;
        const field = rawField as Row;
        fields[key] = {
          ...(typeof field.label === 'string' ? { label: field.label.trim().slice(0, 200) } : {}),
          ...(typeof field.text === 'string' ? { text: field.text.trim().slice(0, 4000) } : {}),
          ...(typeof field.help_text === 'string'
            ? { help_text: field.help_text.trim().slice(0, 1000) }
            : {}),
          ...(typeof field.placeholder === 'string'
            ? { placeholder: field.placeholder.trim().slice(0, 500) }
            : {}),
          ...localizedOptionsOf(field.options),
        };
      }
    }
    result[locale] = {
      ...(typeof localization.display_name === 'string'
        ? { display_name: localization.display_name.trim().slice(0, 200) }
        : {}),
      ...(typeof localization.description === 'string'
        ? { description: localization.description.trim().slice(0, 1000) }
        : {}),
      ...(Object.keys(fields).length > 0 ? { fields } : {}),
    };
  }
  return result;
}

function serializeJson(value: unknown): string {
  return JSON.stringify(value);
}

function localizedText(
  value: string | null | undefined,
  language: ScreenLocalizationLanguage
): string {
  if (!value) return '';
  return SCREEN_TEXT_LOCALIZATIONS[value]?.[language] ?? value;
}

function defaultTextValuesForSource(source: string): Set<string> {
  const localizations = SCREEN_TEXT_LOCALIZATIONS[source];
  if (!localizations) return new Set([source]);
  return new Set([
    source,
    ...Object.values(localizations),
    ...(SCREEN_TEXT_LOCALIZATION_ALIASES[source] ?? []),
  ]);
}

function mergeLocalizedDefaultValue(
  current: string | null | undefined,
  source: string | null | undefined,
  language: ScreenLocalizationLanguage
): string | undefined {
  if (!source) return current ?? undefined;
  const localized = localizedText(source, language);
  const defaultEnglish = localizedText(source, 'en');
  if (
    !current ||
    current === source ||
    current === defaultEnglish ||
    defaultTextValuesForSource(source).has(current)
  ) {
    return localized;
  }
  return current;
}

function defaultLocalizationKey(field: ScreenField, index: number): string {
  return field.block_id ?? `${field.field}-${index}`;
}

function sameScreenField(left: ScreenField, right: ScreenField): boolean {
  return (
    left.field === right.field &&
    (left.block_type ?? 'identity_field') === (right.block_type ?? 'identity_field')
  );
}

function hasScreenField(fields: ScreenField[], candidate: ScreenField): boolean {
  return fields.some((field) => sameScreenField(field, candidate));
}

function orderedScreenFields(fields: ScreenField[]): ScreenField[] {
  return [...fields].sort(
    (left, right) =>
      (left.order ?? Number.MAX_SAFE_INTEGER) - (right.order ?? Number.MAX_SAFE_INTEGER)
  );
}

function defaultScreenField(
  screen: (typeof DEFAULT_SCREENS)[number],
  fieldName: string
): ScreenField | undefined {
  return screen.fields.find((field) => field.field === fieldName);
}

function isLegacyRegistrationDefaultScreen(fields: ScreenField[]): boolean {
  if (fields.length !== 4 || fields.some((field) => field.block_id)) return false;
  const expectedFields = new Map<string, { blockType: string; order: number }>([
    ['auth.passkey', { blockType: 'auth_widget', order: 10 }],
    ['auth.totp', { blockType: 'auth_widget', order: 15 }],
    ['email', { blockType: 'identity_field', order: 20 }],
    ['name', { blockType: 'identity_field', order: 30 }],
  ]);

  return fields.every((field) => {
    const expected = expectedFields.get(field.field);
    return (
      expected !== undefined &&
      (field.block_type ?? 'identity_field') === expected.blockType &&
      field.order === expected.order
    );
  });
}

function isPreviousRegistrationDefaultScreen(fields: ScreenField[]): boolean {
  if (fields.length !== 11 || fields.some((field) => field.block_id)) return false;
  const expectedFields = new Map<string, { blockType: string; order: number }>([
    ['heading.registration', { blockType: 'heading', order: 0 }],
    ['auth.passkey', { blockType: 'auth_widget', order: 10 }],
    ['email', { blockType: 'identity_field', order: 15 }],
    ['name', { blockType: 'identity_field', order: 17 }],
    ['divider.or', { blockType: 'divider', order: 20 }],
    ['auth.mail_otp', { blockType: 'auth_widget', order: 30 }],
    ['auth.totp', { blockType: 'auth_widget', order: 35 }],
    ['divider.other_accounts', { blockType: 'divider', order: 40 }],
    ['auth.external_idp', { blockType: 'auth_widget', order: 50 }],
    ['divider.directory_password', { blockType: 'divider', order: 55 }],
    ['auth.directory_password', { blockType: 'auth_widget', order: 60 }],
  ]);

  return fields.every((field) => {
    const expected = expectedFields.get(field.field);
    return (
      expected !== undefined &&
      (field.block_type ?? 'identity_field') === expected.blockType &&
      field.order === expected.order
    );
  });
}

function isEmailRegistrationDefaultScreen(fields: ScreenField[]): boolean {
  if (fields.length !== 10 || fields.some((field) => field.block_id)) return false;
  const expectedFields = new Map<string, ScreenField>([
    [
      'heading.registration',
      {
        field: 'heading.registration',
        label: 'Create your account',
        required: false,
        block_type: 'heading',
        order: 0,
      },
    ],
    [
      'auth.passkey',
      {
        field: 'auth.passkey',
        label: 'Create Account with Passkey',
        required: false,
        block_type: 'auth_widget',
        auth_method: 'passkey',
        order: 10,
      },
    ],
    [
      'email',
      {
        field: 'email',
        label: 'Email',
        required: false,
        block_type: 'identity_field',
        order: 15,
      },
    ],
    [
      'divider.or',
      {
        field: 'divider.or',
        label: 'or',
        required: false,
        block_type: 'divider',
        text: 'or',
        display_condition: { mode: 'feature_enabled', feature: 'mail_otp' },
        order: 20,
      },
    ],
    [
      'auth.mail_otp',
      {
        field: 'auth.mail_otp',
        label: 'Send code by email',
        required: false,
        block_type: 'auth_widget',
        auth_method: 'mail_otp',
        order: 30,
      },
    ],
    [
      'auth.totp',
      {
        field: 'auth.totp',
        label: 'Create account with authenticator app',
        required: false,
        block_type: 'auth_widget',
        auth_method: 'totp',
        order: 35,
      },
    ],
    [
      'divider.other_accounts',
      {
        field: 'divider.other_accounts',
        label: 'Continue with another account',
        required: false,
        block_type: 'divider',
        text: 'Continue with another account',
        display_condition: { mode: 'feature_enabled', feature: 'external_idp' },
        order: 40,
      },
    ],
    [
      'auth.external_idp',
      {
        field: 'auth.external_idp',
        label: 'Ext. IdP',
        required: false,
        block_type: 'auth_widget',
        auth_method: 'external_idp',
        external_idp_show_action_text: false,
        order: 50,
      },
    ],
    [
      'divider.directory_password',
      {
        field: 'divider.directory_password',
        label: 'or',
        required: false,
        block_type: 'divider',
        text: 'or',
        display_condition: { mode: 'feature_enabled', feature: 'directory_password' },
        order: 55,
      },
    ],
    [
      'auth.directory_password',
      {
        field: 'auth.directory_password',
        label: 'Sign in with directory password',
        required: false,
        block_type: 'auth_widget',
        auth_method: 'directory_password',
        order: 60,
      },
    ],
  ]);

  return fields.every((field) => {
    const expected = expectedFields.get(field.field);
    return expected !== undefined && serializeJson(field) === serializeJson(expected);
  });
}

function isPreferredUsernameRegistrationDefaultScreen(fields: ScreenField[]): boolean {
  if (fields.length !== 11 || fields.some((field) => field.block_id)) return false;
  const expectedFields = new Map<string, { blockType: string; order: number }>([
    ['heading.registration', { blockType: 'heading', order: 0 }],
    ['auth.passkey', { blockType: 'auth_widget', order: 10 }],
    ['email', { blockType: 'identity_field', order: 15 }],
    ['preferred_username', { blockType: 'identity_field', order: 17 }],
    ['divider.or', { blockType: 'divider', order: 20 }],
    ['auth.mail_otp', { blockType: 'auth_widget', order: 30 }],
    ['auth.totp', { blockType: 'auth_widget', order: 35 }],
    ['divider.other_accounts', { blockType: 'divider', order: 40 }],
    ['auth.external_idp', { blockType: 'auth_widget', order: 50 }],
    ['divider.directory_password', { blockType: 'divider', order: 55 }],
    ['auth.directory_password', { blockType: 'auth_widget', order: 60 }],
  ]);

  return fields.every((field) => {
    const expected = expectedFields.get(field.field);
    return (
      expected !== undefined &&
      (field.block_type ?? 'identity_field') === expected.blockType &&
      field.order === expected.order
    );
  });
}

function isLegacyLoginHelperScreen(fields: ScreenField[]): boolean {
  return (
    fields.length === 1 &&
    fields[0]?.field === 'email' &&
    (fields[0]?.block_type ?? 'identity_field') === 'identity_field'
  );
}

function mergeDefaultScreenLocalizations(
  screen: (typeof DEFAULT_SCREENS)[number],
  fields: ScreenField[],
  current: Record<string, ScreenLocalization>
): Record<string, ScreenLocalization> {
  const next: Record<string, ScreenLocalization> = { ...current };
  for (const language of SCREEN_LOCALIZATION_LANGUAGES) {
    const existing = next[language] ?? {};
    const existingFields = existing.fields ?? {};
    const mergedFields: NonNullable<ScreenLocalization['fields']> = { ...existingFields };

    if (screen.screen_key === 'account_overview') {
      for (const key of Object.keys(mergedFields)) {
        if (key.startsWith('link.account_security-')) {
          delete mergedFields[key];
        }
      }
      const headingIndex = fields.findIndex((field) => field.field === 'heading.account_overview');
      if (headingIndex >= 0) {
        const heading = fields[headingIndex];
        if (heading) {
          const key = defaultLocalizationKey(heading, headingIndex);
          const localization = mergedFields[key];
          if (localization?.text !== undefined) {
            const { text: _removedText, ...remaining } = localization;
            mergedFields[key] = remaining;
          }
        }
      }
    }

    for (const [index, field] of fields.entries()) {
      const defaultField =
        screen.fields.find((candidate) => sameScreenField(candidate, field)) ??
        screen.fields[index];
      const key = defaultLocalizationKey(field, index);
      const fieldLocalization = { ...(mergedFields[key] ?? {}) };
      const label = mergeLocalizedDefaultValue(
        fieldLocalization.label,
        defaultField?.label ?? field.label,
        language
      );
      const text = mergeLocalizedDefaultValue(
        fieldLocalization.text,
        defaultField?.text ?? field.text,
        language
      );
      const helpText = mergeLocalizedDefaultValue(
        fieldLocalization.help_text,
        defaultField?.help_text ?? field.help_text,
        language
      );
      const placeholder = mergeLocalizedDefaultValue(
        fieldLocalization.placeholder,
        defaultField?.placeholder ?? field.placeholder,
        language
      );
      if (label) {
        fieldLocalization.label = label;
      }
      if (text) {
        fieldLocalization.text = text;
      }
      if (helpText) {
        fieldLocalization.help_text = helpText;
      }
      if (placeholder) {
        fieldLocalization.placeholder = placeholder;
      }
      if (Object.keys(fieldLocalization).length > 0) {
        mergedFields[key] = fieldLocalization;
      }
    }

    next[language] = {
      ...existing,
      display_name: mergeLocalizedDefaultValue(
        existing.display_name,
        screen.display_name,
        language
      ),
      description: mergeLocalizedDefaultValue(existing.description, screen.description, language),
      fields: mergedFields,
    };
  }
  return next;
}

function mergeDefaultScreenFieldMetadata(
  screen: (typeof DEFAULT_SCREENS)[number],
  fields: ScreenField[]
): ScreenField[] {
  let changed = false;
  let working = fields;

  if (screen.screen_key === 'registration') {
    if (
      isLegacyRegistrationDefaultScreen(fields) ||
      isPreviousRegistrationDefaultScreen(fields) ||
      isEmailRegistrationDefaultScreen(fields) ||
      isPreferredUsernameRegistrationDefaultScreen(fields)
    ) {
      working = screen.fields;
      changed = true;
    }
    for (const fieldName of [
      'heading.registration',
      'auth.passkey',
      'divider.or',
      'auth.mail_otp',
      'auth.totp',
      'divider.other_accounts',
      'auth.external_idp',
      'divider.directory_password',
      'auth.directory_password',
    ]) {
      const defaultField = defaultScreenField(screen, fieldName);
      if (defaultField && !hasScreenField(working, defaultField)) {
        working = [...working, defaultField];
        changed = true;
      }
    }
  } else if (screen.screen_key === 'login' && isLegacyLoginHelperScreen(fields)) {
    working = screen.fields;
    changed = true;
  } else if (screen.screen_key === 'login') {
    const headingField = defaultScreenField(screen, 'heading.login');
    if (headingField && !hasScreenField(working, headingField)) {
      working = [...working, headingField];
      changed = true;
    }
    const directoryField = defaultScreenField(screen, 'auth.directory_password');
    const directoryDividerField = defaultScreenField(screen, 'divider.directory_password');
    if (
      directoryField &&
      directoryDividerField &&
      hasScreenField(working, directoryField) &&
      !hasScreenField(working, directoryDividerField)
    ) {
      working = [...working, directoryDividerField];
      changed = true;
    }
  } else if (screen.screen_key === 'code_input') {
    for (const fieldName of ['heading.code_input', 'auth.code_input']) {
      const defaultField = defaultScreenField(screen, fieldName);
      if (defaultField && !hasScreenField(working, defaultField)) {
        working = [...working, defaultField];
        changed = true;
      }
    }
  } else if (screen.screen_key === 'account_overview') {
    working = fields
      .filter((field) => field.field !== 'link.account_security')
      .map((field) =>
        field.field === 'heading.account_overview' && field.text !== undefined
          ? { ...field, text: undefined }
          : field
      );
    changed = serializeJson(working) !== serializeJson(fields);
  }

  const next = orderedScreenFields(working).map((field) => {
    const defaultField = screen.fields.find((candidate) => sameScreenField(candidate, field));
    if (!defaultField?.display_condition || field.display_condition) return field;
    changed = true;
    return {
      ...field,
      display_condition: defaultField.display_condition,
    };
  });
  return changed ? next : fields;
}

function toResponse(row: Row): ScreenResponse {
  const parsedFields = parseJson<ScreenField[]>(row.fields_json, []);
  return {
    id: String(row.id),
    tenant_id: String(row.tenant_id),
    screen_key: String(row.screen_key),
    display_name: String(row.display_name),
    description: typeof row.description === 'string' ? row.description : null,
    screen_kind: String(row.screen_kind) as ScreenKind,
    fields: (() => {
      const read = normalizeFieldsDetailed(parsedFields, false);
      return read.ok ? read.fields : [];
    })(),
    localizations: normalizeLocalizations(
      parseJson<Record<string, ScreenLocalization>>(row.localizations_json, {})
    ),
    settings: normalizeSettings(parseJson<ScreenSettings | null>(row.settings_json, null)),
    is_active: row.is_active as number | boolean,
    is_system: row.is_system as number | boolean,
    version: readVersion(row),
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
  };
}

export async function ensureDefaultScreens(c: AdminContext, tenantId: string): Promise<void> {
  const { coreAdapter } = createAuthContextFromHono(c, tenantId);
  if (c.env.ADMIN_SIGN_IN_CHANGE_GUARD === undefined)
    return ensureDefaultScreensIn(coreAdapter, tenantId);
  // Where a sign-in is judged by these rows, what there is to write is one recorded write like any
  // other of a screen. While another one stands in its way it is left to the next request.
  const statements: Array<{ sql: string; params: unknown[] }> = [];
  await ensureDefaultScreensIn(
    {
      queryOne: (sql: string, params?: unknown[]) => coreAdapter.queryOne(sql, params),
      execute: async (sql: string, params: unknown[] = []) => {
        statements.push({ sql, params });
        return { rowsAffected: 1 };
      },
    } as unknown as typeof coreAdapter,
    tenantId
  );
  if (statements.length === 0) return;
  const judged = await judgeSignInChange(c.env, tenantId, () =>
    statements.map((statement) => defaultScreenChange(tenantId, statement))
  );
  if (judged.refusal || judged.conflict) return;
  await runAuditedCoreBatch(c, {
    fence: judged.fence,
    action: 'screen.defaults_updated',
    resourceId: tenantId,
    core: coreAdapter,
    statements,
    metadata: { statements: statements.length },
  });
}

/** What a statement of `ensureDefaultScreensIn` changes, read off its own text. */
function defaultScreenChange(
  tenantId: string,
  { sql, params }: { sql: string; params: unknown[] }
): AdminSignInRowChange {
  const columns = /^\s*INSERT INTO screens\s*\(([^)]+)\)/u.exec(sql)?.[1];
  if (columns) {
    const row = columns.split(',').map((column, index) => [column.trim(), params[index] ?? null]);
    return { table: 'screens', insert: Object.fromEntries(row) as Record<string, string> };
  }
  const set = /^\s*UPDATE screens\s+SET (\w+) = (\?|0),/u.exec(sql);
  if (!set?.[1]) throw new Error('default_screen_statement_unknown');
  const value = set[2] === '0' ? 0 : (params[0] as string);
  const where = { tenant_id: tenantId, id: params.at(-1) as string };
  return { table: 'screens', where, set: { [set[1]]: value } };
}

/** The tenant's built-in screens, in its core store (`ensureDefaultScreens`, or a new tenant's). */
export async function ensureDefaultScreensIn(
  coreAdapter: ReturnType<typeof createAuthContextFromHono>['coreAdapter'],
  tenantId: string
): Promise<void> {
  const authCtx = { coreAdapter };
  for (const { screen, source, template } of DEFAULT_SCREEN_SEEDS) {
    const existing = await authCtx.coreAdapter.queryOne<Row>(
      `SELECT id, screen_kind, fields_json, localizations_json, is_system
         FROM screens
        WHERE tenant_id = ? AND screen_key = ?`,
      [tenantId, screen.screen_key]
    );
    if (existing) {
      if (readBoolean(existing.is_system, false)) {
        const fields = parseJson<ScreenField[]>(existing.fields_json, screen.fields);
        const mergedFields = mergeDefaultScreenFieldMetadata(source, fields);
        const currentLocalizations = normalizeLocalizations(
          parseJson<Record<string, ScreenLocalization>>(existing.localizations_json, {})
        );
        const mergedLocalizations = mergeDefaultScreenLocalizations(
          source,
          mergedFields.length > 0 ? mergedFields : screen.fields,
          currentLocalizations
        );
        if (serializeJson(mergedFields) !== serializeJson(fields)) {
          await authCtx.coreAdapter.execute(
            `UPDATE screens
                SET fields_json = ?, updated_at = ?, version = version + 1
              WHERE tenant_id = ? AND id = ?`,
            [serializeJson(mergedFields), nowMs(), tenantId, existing.id]
          );
        }
        if (serializeJson(mergedLocalizations) !== serializeJson(currentLocalizations)) {
          await authCtx.coreAdapter.execute(
            `UPDATE screens
                SET localizations_json = ?, updated_at = ?, version = version + 1
              WHERE tenant_id = ? AND id = ?`,
            [serializeJson(mergedLocalizations), nowMs(), tenantId, existing.id]
          );
        }
        if (existing.screen_kind !== screen.screen_kind) {
          await authCtx.coreAdapter.execute(
            `UPDATE screens
                SET screen_kind = ?, updated_at = ?, version = version + 1
              WHERE tenant_id = ? AND id = ?`,
            [screen.screen_kind, nowMs(), tenantId, existing.id]
          );
        }
        // Convert the former system preset in place. Its ID, content, and localizations remain.
        if (EDITABLE_DEFAULT_KEYS.has(screen.screen_key) && !template) {
          await authCtx.coreAdapter.execute(
            `UPDATE screens
                SET is_system = 0, updated_at = ?, version = version + 1
              WHERE tenant_id = ? AND id = ? AND is_system = 1`,
            [nowMs(), tenantId, existing.id]
          );
        }
      }
      continue;
    }
    await authCtx.coreAdapter.execute(
      `INSERT INTO screens
       (id, tenant_id, screen_key, display_name, description, screen_kind, fields_json,
        localizations_json, settings_json, is_active, is_system, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        crypto.randomUUID(),
        tenantId,
        screen.screen_key,
        screen.display_name,
        screen.description,
        screen.screen_kind,
        serializeJson(screen.fields),
        serializeJson(mergeDefaultScreenLocalizations(source, screen.fields, {})),
        serializeJson(screen.settings),
        1,
        EDITABLE_DEFAULT_KEYS.has(screen.screen_key) && !template ? 0 : 1,
        nowMs(),
        nowMs(),
      ]
    );
  }
}

export async function getActiveAccountScreens(
  c: AdminContext,
  tenantId: string
): Promise<ScreenResponse[]> {
  await ensureDefaultScreens(c, tenantId);
  const authCtx = createAuthContextFromHono(c, tenantId);
  const rows = await authCtx.coreAdapter.query(
    `SELECT * FROM screens
     WHERE tenant_id = ? AND screen_kind = 'account' AND is_active = 1 AND is_system = 0
     ORDER BY display_name ASC`,
    [tenantId]
  );
  return (rows as Row[]).map(toResponse);
}

export async function adminScreensListHandler(c: AdminContext) {
  const log = getLogger(c).module('ADMIN_SCREENS');
  try {
    const tenantId = getTenantIdFromContext(c);
    await ensureDefaultScreens(c, tenantId);
    const authCtx = createAuthContextFromHono(c, tenantId);
    const rows = await authCtx.coreAdapter.query<Row>(
      `SELECT * FROM screens
       WHERE tenant_id = ?
       ORDER BY is_system DESC, screen_kind ASC, display_name ASC`,
      [tenantId]
    );
    const screens = rows.map(toResponse);
    const { usages, complete } = await collectScreenUsages(
      c.env,
      authCtx.coreAdapter,
      tenantId,
      screens
    );
    return c.json({
      screens: screens.map((screen) => ({
        ...screen,
        usage: usageCounts(usages.get(screen.id) ?? []),
      })),
      // False when a stored document could not be read: the counts are then at least these.
      usages_complete: complete,
    });
  } catch (error) {
    log.error('Failed to list screens', { action: 'list' }, error as Error);
    return c.json({ error: 'server_error', error_description: 'Failed to list screens' }, 500);
  }
}

export async function adminScreenGetHandler(c: AdminContext) {
  const log = getLogger(c).module('ADMIN_SCREENS');
  try {
    const tenantId = getTenantIdFromContext(c);
    const authCtx = createAuthContextFromHono(c, tenantId);
    let row = await authCtx.coreAdapter.queryOne<Row>(
      'SELECT * FROM screens WHERE tenant_id = ? AND id = ?',
      [tenantId, c.req.param('id')]
    );
    if (!row) return notFound(c, 'Screen not found');
    if (EDITABLE_DEFAULT_KEYS.has(String(row.screen_key)) && readBoolean(row.is_system, false)) {
      await ensureDefaultScreens(c, tenantId);
      row = await authCtx.coreAdapter.queryOne<Row>(
        'SELECT * FROM screens WHERE tenant_id = ? AND id = ?',
        [tenantId, c.req.param('id')]
      );
      if (!row) return notFound(c, 'Screen not found');
    }
    const screen = toResponse(row);
    const { usages, complete } = await collectScreenUsages(c.env, authCtx.coreAdapter, tenantId, [
      screen,
    ]);
    setEtag(c, screen.version);
    return c.json({ screen, usages: usages.get(screen.id) ?? [], usages_complete: complete });
  } catch (error) {
    log.error('Failed to get screen', { action: 'get' }, error as Error);
    return c.json({ error: 'server_error', error_description: 'Failed to get screen' }, 500);
  }
}

/**
 * A screen change that would let people write an attribute themselves (a part saving to the
 * profile) while the attribute decides, through a service group, a group a policy rule names:
 * refused (409), as making the attribute a registration field is.
 */
function attributeDecidesPolicyRuleGroup(c: AdminContext, field: string) {
  return c.json(
    {
      error: 'attribute_decides_policy_rule_group',
      error_description: `The screen would let people write ${field} themselves, which decides a service group that carries authorization (a role, a resource permission or a policy rule)`,
    },
    409
  );
}

async function adminScreenCreateUnguarded(c: AdminContext) {
  const log = getLogger(c).module('ADMIN_SCREENS');
  try {
    const tenantId = getTenantIdFromContext(c);
    const authCtx = createAuthContextFromHono(c, tenantId);
    const body = await c.req.json<Row>();
    const displayName = readTrimmed(body.display_name);
    const rawKey = readTrimmed(body.screen_key) ?? displayName;
    const screenKey = rawKey ? normalizeScreenKey(rawKey) : '';
    const screenKind = body.screen_kind;
    const read = normalizeFieldsDetailed(body.fields);
    if (!displayName) return invalid(c, 'display_name is required');
    if (!screenKey) return invalid(c, 'screen_key is required');
    if (!SCREEN_KINDS.has(screenKind as ScreenKind)) return invalid(c, 'Invalid screen_kind');
    if (!read.ok) return invalid(c, read.error);
    const fields = read.fields;
    if (fields.length === 0) return invalid(c, 'fields must contain at least one field');
    if (screenKind === 'account') {
      const accountValidationError = validateAccountScreenFields(fields);
      if (accountValidationError) return invalid(c, accountValidationError);
    }
    const schemaProblem = await schemaProblemOf(authCtx.coreAdapter, tenantId, fields);
    if (schemaProblem) return invalid(c, schemaProblem);
    const selfWritable = await screenChangeSelfWritablePolicyField(
      authCtx.coreAdapter,
      tenantId,
      null,
      readBoolean(body.is_active, true) ? fields : null
    );
    if (selfWritable) return attributeDecidesPolicyRuleGroup(c, selfWritable);
    // Default keys are reserved even before tenant initialization: runtime pages refer to them.
    const taken =
      RESERVED_SCREEN_KEYS.has(screenKey) ||
      (await authCtx.coreAdapter.queryOne<Row>(
        'SELECT id FROM screens WHERE tenant_id = ? AND screen_key = ?',
        [tenantId, screenKey]
      ));
    if (taken) return screenKeyTaken(c);

    const now = nowMs();
    const id = crypto.randomUUID();
    const inserted = await runAuditedCoreBatch(c, {
      action: 'screen.created',
      resourceId: id,
      core: authCtx.coreAdapter,
      statements: [
        {
          sql: `INSERT INTO screens
       (id, tenant_id, screen_key, display_name, description, screen_kind, fields_json,
        localizations_json, settings_json, is_active, is_system, created_at, updated_at, version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
          params: [
            id,
            tenantId,
            screenKey,
            displayName,
            readTrimmed(body.description),
            screenKind,
            serializeJson(fields),
            serializeJson(normalizeLocalizations(body.localizations)),
            serializeJson(normalizeSettings(body.settings)),
            readBoolean(body.is_active, true) ? 1 : 0,
            0,
            now,
            now,
          ],
        },
      ],
      metadata: {
        screen_key: screenKey,
        screen_kind: screenKind,
        base_preset_key: normalizeSettings(body.settings).base_preset_key ?? null,
      },
    }).then(
      () => true,
      async (error: unknown) => {
        // Another request took the key in between: the unique index refuses the second. The key
        // is read again, since the batch may hold other unique rows than the screen's (its audit
        // marker): a violation without a screen under this key is not "key taken".
        if (
          isUniqueViolation(error) &&
          (await authCtx.coreAdapter.queryOne<Row>(
            'SELECT id FROM screens WHERE tenant_id = ? AND screen_key = ?',
            [tenantId, screenKey]
          ))
        )
          return false;
        throw error;
      }
    );
    if (!inserted) return screenKeyTaken(c);
    const row = await authCtx.coreAdapter.queryOne<Row>(
      'SELECT * FROM screens WHERE tenant_id = ? AND id = ?',
      [tenantId, id]
    );
    setEtag(c, 1);
    return c.json({ screen: row ? toResponse(row) : null }, 201);
  } catch (error) {
    log.error('Failed to create screen', { action: 'create' }, error as Error);
    return c.json({ error: 'server_error', error_description: 'Failed to create screen' }, 500);
  }
}

async function adminScreenUpdateUnguarded(c: AdminContext) {
  const log = getLogger(c).module('ADMIN_SCREENS');
  try {
    const tenantId = getTenantIdFromContext(c);
    const id = c.req.param('id');
    if (!id) return invalid(c, 'Screen id is required');
    const authCtx = createAuthContextFromHono(c, tenantId);
    const existing = await authCtx.coreAdapter.queryOne<Row>(
      `SELECT id, screen_key, is_system, screen_kind, fields_json, is_active, version
         FROM screens WHERE tenant_id = ? AND id = ?`,
      [tenantId, id]
    );
    if (!existing) return notFound(c, 'Screen not found');
    if (readBoolean(existing.is_system, false)) {
      return invalid(c, 'System screens are immutable; create a custom copy before editing');
    }
    const expected = parseIfMatchVersion(c);
    if (expected === null) {
      return c.json(
        {
          error: 'precondition_required',
          error_description: 'If-Match with the screen version is required',
        },
        428
      );
    }
    if (Number.isNaN(expected)) return invalid(c, 'If-Match must be a screen version');
    if (readVersion(existing) !== expected) return conflict(c, readVersion(existing));
    const body = await c.req.json<Row>();
    const sets: string[] = [];
    const params: unknown[] = [];

    if (body.display_name !== undefined) {
      const displayName = readTrimmed(body.display_name);
      if (!displayName) return invalid(c, 'display_name is required');
      sets.push('display_name = ?');
      params.push(displayName);
    }
    if (body.description !== undefined) {
      sets.push('description = ?');
      params.push(readTrimmed(body.description));
    }
    if (body.screen_kind !== undefined) {
      if (!SCREEN_KINDS.has(body.screen_kind as ScreenKind))
        return invalid(c, 'Invalid screen_kind');
      const defaultKind = EDITABLE_DEFAULT_KINDS.get(String(existing.screen_key));
      if (defaultKind && body.screen_kind !== defaultKind) {
        return invalid(c, 'A default screen must keep its original kind');
      }
      sets.push('screen_kind = ?');
      params.push(body.screen_kind);
    }
    if (body.fields !== undefined) {
      const read = normalizeFieldsDetailed(body.fields);
      if (!read.ok) return invalid(c, read.error);
      const fields = read.fields;
      if (fields.length === 0) {
        return invalid(c, 'fields must contain at least one field');
      }
      const effectiveKind = (body.screen_kind ?? existing.screen_kind) as ScreenKind;
      if (effectiveKind === 'account') {
        const accountValidationError = validateAccountScreenFields(fields);
        if (accountValidationError) return invalid(c, accountValidationError);
      }
      const schemaProblem = await schemaProblemOf(authCtx.coreAdapter, tenantId, fields);
      if (schemaProblem) return invalid(c, schemaProblem);
      sets.push('fields_json = ?');
      params.push(serializeJson(fields));
    } else if (body.screen_kind === 'account') {
      const existingFields = parseJson<ScreenField[]>(existing.fields_json, []);
      const accountValidationError = validateAccountScreenFields(existingFields);
      if (accountValidationError) return invalid(c, accountValidationError);
    }
    if (body.localizations !== undefined) {
      sets.push('localizations_json = ?');
      params.push(serializeJson(normalizeLocalizations(body.localizations)));
    }
    if (body.settings !== undefined) {
      sets.push('settings_json = ?');
      params.push(serializeJson(normalizeSettings(body.settings)));
    }
    if (body.is_active !== undefined) {
      sets.push('is_active = ?');
      params.push(readBoolean(body.is_active, true) ? 1 : 0);
    }
    if (sets.length === 0) return invalid(c, 'No fields to update');
    // The screen's parts as saved and as they will be (none while inactive): an attribute newly
    // written by people themselves must not decide a group a policy rule names.
    {
      const savedFields = parseJson<ScreenField[]>(existing.fields_json, []);
      const wasActive = readBoolean(existing.is_active, false);
      const willBeActive =
        body.is_active !== undefined ? readBoolean(body.is_active, true) : wasActive;
      const nextFields =
        body.fields !== undefined
          ? (() => {
              const read = normalizeFieldsDetailed(body.fields);
              return read.ok ? read.fields : savedFields;
            })()
          : savedFields;
      const selfWritable = await screenChangeSelfWritablePolicyField(
        authCtx.coreAdapter,
        tenantId,
        wasActive ? savedFields : null,
        willBeActive ? nextFields : null
      );
      if (selfWritable) return attributeDecidesPolicyRuleGroup(c, selfWritable);
    }
    // Every column written, each `sets` entry being `<column> = ?` with its own parameter.
    const judged = await judgeSignInChange(c.env, tenantId, () => [
      {
        table: 'screens',
        where: { tenant_id: tenantId, id, screen_key: String(existing.screen_key) },
        set: Object.fromEntries(
          sets.map((text, index) => [text.split(' ')[0], params[index]])
        ) as Record<string, string | number | null>,
      },
    ]);
    if (judged.refusal) return c.json(changeWouldStopSignInBody(judged.refusal), 400);
    if (judged.conflict) return conflict(c, expected);
    sets.push('updated_at = ?', 'version = version + 1');
    params.push(nowMs(), tenantId, id, expected);
    // The version named in If-Match must still be the row's: a change saved in between wins.
    const { applied } = await runAuditedCoreBatch(c, {
      fence: judged.fence,
      action: 'screen.updated',
      resourceId: id,
      core: authCtx.coreAdapter,
      statements: [
        {
          sql: `UPDATE screens SET ${sets.join(', ')}
        WHERE tenant_id = ? AND id = ? AND version = ?`,
          params,
          expectedRowsAffected: 1,
        },
      ],
      metadata: {
        changed_fields: Object.keys(body).sort(),
        base_preset_key: normalizeSettings(body.settings).base_preset_key ?? null,
        version: expected + 1,
      },
    });
    const row = await authCtx.coreAdapter.queryOne<Row>(
      'SELECT * FROM screens WHERE tenant_id = ? AND id = ?',
      [tenantId, id]
    );
    if (!applied) {
      if (!row) return notFound(c, 'Screen not found');
      return conflict(c, readVersion(row));
    }
    // The row as read after the change: its content and its version belong together (another
    // change may already have followed, and then both are that change's).
    const screen = row ? toResponse(row) : null;
    if (screen) setEtag(c, screen.version);
    return c.json({ screen });
  } catch (error) {
    log.error('Failed to update screen', { action: 'update' }, error as Error);
    return c.json({ error: 'server_error', error_description: 'Failed to update screen' }, 500);
  }
}

async function adminScreenDeleteUnguarded(c: AdminContext) {
  const log = getLogger(c).module('ADMIN_SCREENS');
  try {
    const tenantId = getTenantIdFromContext(c);
    const id = c.req.param('id');
    if (!id) return invalid(c, 'Screen id is required');
    const authCtx = createAuthContextFromHono(c, tenantId);
    const existing = await authCtx.coreAdapter.queryOne<Row>(
      'SELECT id, screen_key, is_system, version FROM screens WHERE tenant_id = ? AND id = ?',
      [tenantId, id]
    );
    if (!existing) return notFound(c, 'Screen not found');
    if (readBoolean(existing.is_system, false))
      return invalid(c, 'System screens cannot be deleted');
    if (EDITABLE_DEFAULT_KEYS.has(String(existing.screen_key)))
      return invalid(c, 'Default screens cannot be deleted; disable them instead');
    // If-Match is optional here (a delete names no content), but honoured when sent.
    const expected = parseIfMatchVersion(c);
    if (Number.isNaN(expected)) return invalid(c, 'If-Match must be a screen version');
    if (expected !== null && readVersion(existing) !== expected) {
      return conflict(c, readVersion(existing));
    }
    const screen = { id: String(existing.id), screen_key: String(existing.screen_key) };
    const found = await collectScreenUsages(c.env, authCtx.coreAdapter, tenantId, [screen]);
    if (!found.complete) {
      return c.json(
        {
          error: 'screen_usage_unknown',
          error_description:
            'Where the screen is used could not be read in full, so it is not deleted',
        },
        409
      );
    }
    const usages = found.usages.get(screen.id) ?? [];
    if (usages.length > 0) {
      return c.json(
        {
          error: 'screen_in_use',
          error_description: 'The screen is used by flows or account pages',
          usages,
        },
        409
      );
    }
    const judged = await judgeSignInChange(c.env, tenantId, () => [
      {
        table: 'screens',
        where: { tenant_id: tenantId, id, screen_key: screen.screen_key },
        delete: true,
      },
    ]);
    if (judged.refusal) return c.json(changeWouldStopSignInBody(judged.refusal), 400);
    if (judged.conflict) return conflict(c, readVersion(existing));
    const { applied } = await runAuditedCoreBatch(c, {
      fence: judged.fence,
      action: 'screen.deleted',
      resourceId: id,
      core: authCtx.coreAdapter,
      statements: [
        {
          sql: `DELETE FROM screens
        WHERE tenant_id = ? AND id = ?${expected === null ? '' : ' AND version = ?'}`,
          params: expected === null ? [tenantId, id] : [tenantId, id, expected],
          expectedRowsAffected: 1,
        },
      ],
      metadata: { screen_key: screen.screen_key },
    });
    if (!applied) {
      const current = await authCtx.coreAdapter.queryOne<Row>(
        'SELECT version FROM screens WHERE tenant_id = ? AND id = ?',
        [tenantId, id]
      );
      if (!current) return notFound(c, 'Screen not found');
      return conflict(c, readVersion(current));
    }
    return c.json({ success: true });
  } catch (error) {
    log.error('Failed to delete screen', { action: 'delete' }, error as Error);
    return c.json({ error: 'server_error', error_description: 'Failed to delete screen' }, 500);
  }
}

/**
 * Screens of a tenant in lite mode: a screen that would be active with a block the lite Login UI
 * cannot render is refused (lite-mode-guard.ts). Every active screen is judged, used or not, the
 * same as the switch to lite mode judges them.
 */
async function liteScreenCandidateIssues(
  c: AdminContext,
  tenantId: string,
  candidate: {
    screen_key: string;
    screen_kind: string;
    fields: ScreenField[] | null;
    active: boolean;
  }
) {
  if (!candidate.active || !candidate.fields) return [];
  const methods = await resolveLiteMethodState(c.env, tenantId);
  return liteIssuesOfScreen({ ...candidate, fields: candidate.fields }, methods.enabled);
}

export async function adminScreenCreateHandler(c: AdminContext) {
  const tenantId = getTenantIdFromContext(c);
  return runLiteGuardedWrite(c, tenantId, {
    check: async () => {
      const body = await c.req.json<Row>().catch(() => null);
      if (!body) return [];
      const rawKey = readTrimmed(body.screen_key) ?? readTrimmed(body.display_name);
      return liteScreenCandidateIssues(c, tenantId, {
        screen_key: rawKey ? normalizeScreenKey(rawKey) : '',
        screen_kind: typeof body.screen_kind === 'string' ? body.screen_kind : '',
        fields: normalizeFields(body.fields),
        active: body.is_active === undefined ? true : readBoolean(body.is_active, true),
      });
    },
    write: () => adminScreenCreateUnguarded(c),
  });
}

export async function adminScreenUpdateHandler(c: AdminContext) {
  const tenantId = getTenantIdFromContext(c);
  return runLiteGuardedWrite(c, tenantId, {
    check: async () => {
      const body = await c.req.json<Row>().catch(() => null);
      const db = createAuthContextFromHono(c, tenantId).coreAdapter;
      const existing = await db.queryOne<Row>(
        'SELECT id, screen_key, screen_kind, fields_json, is_active, is_system FROM screens WHERE tenant_id = ? AND id = ?',
        [tenantId, c.req.param('id')]
      );
      if (!body || !existing || readBoolean(existing.is_system, false)) return [];
      const screenKey = typeof existing.screen_key === 'string' ? existing.screen_key : '';
      const wasActive = readBoolean(existing.is_active, false);
      // Read as the save reads it (adminScreenUpdateUnguarded), so the two cannot disagree.
      const active = body.is_active !== undefined ? readBoolean(body.is_active, true) : wasActive;
      if (wasActive && !active) {
        return liteIssuesOfScreenRemoval(db, tenantId, {
          id: String(existing.id),
          screen_key: screenKey,
        });
      }
      return liteScreenCandidateIssues(c, tenantId, {
        screen_key: screenKey,
        screen_kind:
          typeof body.screen_kind === 'string'
            ? body.screen_kind
            : typeof existing.screen_kind === 'string'
              ? existing.screen_kind
              : '',
        fields:
          body.fields !== undefined
            ? normalizeFields(body.fields)
            : parseJson<ScreenField[]>(existing.fields_json, []),
        active,
      });
    },
    write: () => adminScreenUpdateUnguarded(c),
  });
}

/**
 * Deleting a screen of a tenant in lite mode: refused when an assigned sign-in or sign-up Flow
 * would then name a screen that does not resolve.
 */
export async function adminScreenDeleteHandler(c: AdminContext) {
  const tenantId = getTenantIdFromContext(c);
  return runLiteGuardedWrite(c, tenantId, {
    check: async () => {
      const db = createAuthContextFromHono(c, tenantId).coreAdapter;
      const existing = await db.queryOne<Row>(
        'SELECT id, screen_key, is_active, is_system FROM screens WHERE tenant_id = ? AND id = ?',
        [tenantId, c.req.param('id')]
      );
      if (!existing || readBoolean(existing.is_system, false)) return [];
      if (!readBoolean(existing.is_active, false)) return [];
      return liteIssuesOfScreenRemoval(db, tenantId, {
        id: String(existing.id),
        screen_key: typeof existing.screen_key === 'string' ? existing.screen_key : '',
      });
    },
    write: () => adminScreenDeleteUnguarded(c),
  });
}

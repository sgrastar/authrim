/**
 * Japanese Translations for Authrim Setup Tool
 * Japanese translations
 */

import type { Translations } from '../types.js';
import { awsGuidedJa } from './aws-guided.js';

const ja: Translations = {
  // Language selection
  'language.select': 'Select language / 言語を選択 / 选择语言',
  'language.selected': '言語: {{language}}',

  // Banner
  'banner.title': 'Authrim セットアップ',
  'banner.subtitle': 'Cloudflare Workers上のOIDCプロバイダー',
  'banner.exitHint': 'Ctrl+Cでいつでも終了できます',

  // Mode selection
  'mode.prompt': 'セットアップ方法を選択',
  'mode.quick': 'Web UI（推奨）',
  'mode.quickDesc': 'ブラウザでの対話型セットアップ',
  'mode.advanced': 'CLIモード',
  'mode.advancedDesc': 'ターミナルでの対話型セットアップ',

  // Startup menu
  'startup.description': 'Cloudflare Workers上にAuthrim OIDCプロバイダーをセットアップします。',
  'startup.cancel': 'キャンセル',
  'startup.cancelDesc': 'セットアップを終了',
  'startup.cancelled': 'セットアップがキャンセルされました。',
  'startup.resumeLater': '後で再開するには:',

  // Main menu
  'menu.prompt': '何をしますか？',
  'menu.quick': 'クイックセットアップ',
  'menu.quickDesc': '最小限の設定でAuthrimをデプロイ',
  'menu.custom': 'カスタムセットアップ',
  'menu.customDesc': 'すべてのオプションを段階的に設定',

  // Setup titles
  'quick.title': '⚡ クイックセットアップ',
  'custom.title': '🔧 カスタムセットアップ',
  'menu.manage': '既存の環境を表示',
  'menu.manageDesc': '環境の表示、検査、削除',
  'menu.load': '既存の設定を読み込む',
  'menu.loadDesc': 'authrim-config.jsonからセットアップを再開',
  'menu.exit': '終了',
  'menu.exitDesc': 'セットアップを終了',
  'menu.goodbye': 'さようなら！',

  // Update check
  'update.checking': 'アップデートを確認中...',
  'update.available': 'アップデートあり: {{localVersion}} → {{remoteVersion}}',
  'update.prompt': '何をしますか？',
  'update.continue': '現在のバージョンで続行 ({{version}})',
  'update.continueDesc': '既存のソースコードを使用',
  'update.update': '最新版にアップデート ({{version}})',
  'update.updateDesc': '新しいバージョンをダウンロードして置き換え',
  'update.cancel': 'キャンセル',
  'update.cancelled': 'キャンセルしました。',
  'update.current': 'Authrimソースを使用中 (v{{version}})',

  // Source download
  'source.downloading': 'ソースコードをダウンロード中...',
  'source.downloaded': 'ソースコードをダウンロードしました ({{version}})',
  'source.extracting': 'ソースコードを展開中...',
  'source.installing': '依存関係をインストール中（数分かかる場合があります）...',
  'source.installed': '依存関係をインストールしました',
  'source.installFailed': '依存関係のインストールに失敗しました',
  'source.installManually': '手動でインストールしてください:',
  'source.notInSourceDir': 'Authrimソースコードが見つかりません',
  'source.downloadPrompt': 'ソースコードを{{path}}にダウンロードしますか？',
  'source.downloadOption': 'ソースコードをダウンロード',
  'source.downloadOptionDesc': '最新版をダウンロード',
  'source.exitOption': '終了',
  'source.exitOptionDesc': 'セットアップを終了',
  'source.cloneManually': '手動でクローンするには:',
  'source.directoryExists':
    'ディレクトリ {{path}} は存在しますが、有効なAuthrimソースではありません',
  'source.replaceOption': '新しいダウンロードで置き換え',
  'source.replaceOptionDesc': '{{path}} を削除して最新版をダウンロード',
  'source.differentOption': '別のディレクトリを使用',
  'source.differentOptionDesc': '別の場所を指定',
  'source.enterPath': 'ディレクトリパスを入力:',
  'source.updateFailed': 'アップデートに失敗しました',
  'source.downloadFailed': 'ダウンロードに失敗しました',
  'source.verificationWarnings': 'ソース構造の検証で警告があります:',

  // WSL Environment
  'wsl.detected': 'WSL環境を検出しました',
  'wsl.cliOnly': 'WSL環境ではWeb UIは利用できません。CLIモードで続行します。',
  'wsl.explanation': 'WindowsブラウザからWeb UIにアクセスするには、サーバーを',
  'wsl.explanationCont': 'localhostではなく0.0.0.0にバインドする必要があります。',
  'wsl.securityNote': 'セキュリティに関する注意:',
  'wsl.securityWarning': 'これにより、ネットワーク上の他のデバイスからもアクセス可能になります。',
  'wsl.trustedNetworkOnly': '信頼できるネットワークでのみ使用してください。',
  'wsl.bindPrompt': '0.0.0.0にバインドしてWindowsからアクセス可能にしますか？ (y/N):',
  'wsl.bindingToAll': '0.0.0.0にバインドします',
  'wsl.usingLocalhost': 'localhostを使用します（WSL内部のみ）',

  // Prerequisites
  'prereq.checking': 'wranglerのステータスを確認中...',
  'prereq.wranglerNotInstalled': 'wranglerがインストールされていません',
  'prereq.wranglerInstallHint': '以下のコマンドでインストールしてください:',
  'prereq.notLoggedIn': 'Cloudflareにログインしていません',
  'prereq.loginHint': '以下のコマンドで認証してください:',
  'prereq.loggedInAs': 'Cloudflareに接続しました ({{email}})',
  'prereq.authenticated': 'Cloudflareに接続しました',
  'prereq.checkFailed': 'wranglerの確認に失敗しました',
  'prereq.accountId': 'アカウントID: {{accountId}}',

  // Environment
  'env.prompt': '環境名を入力',
  'env.prod': '本番環境',
  'env.prodDesc': '本番利用向け',
  'env.staging': 'ステージング',
  'env.stagingDesc': '本番前のテスト用',
  'env.dev': '開発',
  'env.devDesc': 'ローカル開発用',
  'env.custom': 'カスタム',
  'env.customDesc': 'カスタム環境名を入力',
  'env.customPrompt': 'カスタム環境名を入力',
  'env.customValidation': '小文字英数字とハイフンのみ使用可能（例: prod, main, tokyo, acme-dev）',
  'env.detected': '検出された環境:',
  'env.selectExisting': '既存の環境を選択',
  'env.createNew': '新しい環境を作成',
  'env.createNewDesc': '新しい環境をセットアップ',
  'env.checking': '既存の環境を確認中...',
  'env.alreadyExists': '環境 "{{env}}" は既に存在します',
  'env.existingResources': '既存のリソース:',
  'env.workers': 'Workers: {{count}}',
  'env.d1Databases': 'D1データベース: {{count}}',
  'env.kvNamespaces': 'KV名前空間: {{count}}',
  'env.chooseAnother': '別の名前を選択するか、"{{command}} manage" で先に削除してください。',
  'env.available': '環境名は利用可能です',
  'env.checkFailed': '既存の環境を確認できませんでした（続行します）',
  'env.noEnvFound': 'Authrim環境が見つかりません。',

  // Region
  'region.prompt': 'リージョンを選択',
  'region.auto': '自動（最寄りの場所）',
  'region.autoDesc': 'Cloudflareが最寄りのリージョンを選択',
  'region.wnam': '北米（西部）',
  'region.wnamDesc': '北米西部',
  'region.enam': '北米（東部）',
  'region.enamDesc': '北米東部',
  'region.weur': '欧州（西部）',
  'region.weurDesc': '西ヨーロッパ',
  'region.eeur': '欧州（東部）',
  'region.eeurDesc': '東ヨーロッパ',
  'region.apac': 'アジア太平洋',
  'region.apacDesc': 'アジア太平洋地域',
  'region.oceania': 'オセアニア',
  'region.oceaniaDesc': 'オーストラリアと太平洋諸島',
  'region.euJurisdiction': 'EU管轄（GDPR準拠）',
  'region.euJurisdictionDesc': 'データをEU内に保存',

  // UI deployment
  'ui.prompt': 'UIのデプロイ方法',
  'ui.pagesOption': 'Cloudflare Workers',
  'ui.pagesDesc': 'Cloudflare Workersにデプロイ（推奨）',
  'ui.customOption': 'カスタムドメイン',
  'ui.customDesc': '独自のホスティングを使用',
  'ui.skipOption': 'スキップ',
  'ui.skipDesc': 'UIのデプロイをスキップ',
  'ui.customPrompt': 'カスタムUI URLを入力',

  // Domain
  'domain.prompt': 'カスタムドメインを設定しますか？',
  'domain.workersDevOption': 'workers.devドメインを使用',
  'domain.workersDevDesc': 'Cloudflareのデフォルトドメインを使用',
  'domain.customOption': 'カスタムドメインを設定',
  'domain.customDesc': '独自のドメインを使用',
  'domain.customPrompt': 'カスタムドメインを入力（例: auth.example.com）',
  'domain.customValidation': '有効なドメインを入力してください（例: auth.example.com）',
  'domain.issuerUrl': 'Issuer URL: {{url}}',
  'domain.checkZoneButton': 'ゾーン確認',
  'domain.checkingZone': '{{domain}} のCloudflareゾーンを確認中...',
  'domain.zoneFound': "ゾーン '{{zone}}' が見つかりました（ステータス: {{status}}）",
  'domain.zoneNotFound': "ゾーン '{{zone}}' がCloudflareアカウントに見つかりません",
  'domain.zoneNotFoundHint': 'カスタムドメインルーティングにはCloudflareへのゾーン追加が必要です。',
  'domain.zoneCheckFailed': 'ゾーンを確認できませんでした',
  'domain.zoneCheckSkipped': 'ゾーン確認をスキップしてセットアップを続行します...',
  'domain.continueWithoutZone': 'ゾーン確認なしで続行しますか？',
  'domain.configureBinding': 'Workersのカスタムドメインバインディングを設定する',
  'domain.configureBindingDesc':
    'ベースドメインをルーターWorkerへ直接割り当て、DNSとTLS証明書をCloudflareに管理させます。テナントのサブドメインには引き続きワイルドカードルーティングを使用します。',
  'domain.customHostnamesDesc':
    'Cloudflare Custom Hostnamesを使ってテナントの独自ドメイン設定を自動化します。',
  'domain.customHostnamesPrivacy':
    'トークンはローカルのシークレットファイルにのみ保存し、Workerシークレットとしてアップロードします。D1、KV、セットアップ設定には保存しません。',
  'domain.customHostnamesPrompt': 'Cloudflare Custom Hostnamesの自動化を有効にしますか？',
  'domain.action.retryCheck': '再確認',
  'domain.action.reloadPage': 'ページを再読み込み',
  'domain.action.openCloudflareDashboard': 'Cloudflare ダッシュボードを開く',
  'domain.prereq.reviewTitle': 'カスタムドメインの確認に追加チェックが必要です',
  'domain.prereq.reviewBody':
    'カスタムドメインを使う予定なら、ページを再読み込みするか Cloudflare のログイン状態を更新してから再確認してください。',
  'domain.diagnostic.zone_found.title': 'Cloudflare ゾーンを確認できました',
  'domain.diagnostic.zone_found.body':
    'ゾーン「{{zone}}」は現在の Cloudflare アカウントで利用できます。',
  'domain.diagnostic.zone_found.next': 'このままカスタムドメインバインディングの設定へ進めます。',
  'domain.diagnostic.not_logged_in.title': 'Cloudflare へのログインが必要です',
  'domain.diagnostic.not_logged_in.body':
    'このゾーン確認では Cloudflare のログイン状態を確認できませんでした。',
  'domain.diagnostic.not_logged_in.next':
    '1. ターミナルで `{{command}}` を実行します。\n2. このページを再読み込みします。\n3. ゾーンを再確認します。',
  'domain.diagnostic.token_unavailable.title': 'Cloudflare の token を読み込めませんでした',
  'domain.diagnostic.token_unavailable.body':
    'wrangler のログイン状態はありそうですが、ゾーン確認に必要な API token をまだ取得できていません。',
  'domain.diagnostic.token_unavailable.next':
    '1. まずこのページを再読み込みして再確認します。\n2. 改善しなければ `{{command}}` をやり直します。\n3. その後でもう一度ゾーン確認を実行します。',
  'domain.diagnostic.zone_read_forbidden.title': 'ゾーン一覧の参照権限が不足しています',
  'domain.diagnostic.zone_read_forbidden.body':
    '現在の Cloudflare token ではゾーン一覧を読めません。既存ゾーンは利用できる可能性がありますが、自動確認と DNS 補助は制限されます。',
  'domain.diagnostic.zone_read_forbidden.next':
    '1. まず再確認します。\n2. 改善しなければ `{{command}}` をやり直します。\n3. token に Zone:Read 権限があるか確認します。\n4. 既存ゾーンなら手動で続行できます。',
  'domain.diagnostic.zone_not_found.title': 'このアカウントではゾーンが見つかりません',
  'domain.diagnostic.zone_not_found.body':
    'Cloudflare から応答はありましたが、ゾーン「{{zone}}」は現在のアカウント配下で確認できませんでした。',
  'domain.diagnostic.zone_not_found.next':
    '1. 利用中の Cloudflare アカウントに対象ゾーンが存在するか確認します。\n2. 必要ならアカウントを切り替えるか Cloudflare ダッシュボードを開きます。\n3. その後でゾーンを再確認します。',
  'domain.diagnostic.api_error.title': 'Cloudflare API の確認に失敗しました',
  'domain.diagnostic.api_error.body':
    'このゾーン確認中に Cloudflare API から想定外の応答が返されました。',
  'domain.diagnostic.api_error.next':
    'まず再確認し、改善しなければこのページを再読み込みしてからもう一度試してください。',
  'domain.diagnostic.network_error.title': 'Cloudflare との通信確認に失敗しました',
  'domain.diagnostic.network_error.body':
    'Cloudflare またはネットワークの応答が不安定で、ゾーン確認を完了できませんでした。',
  'domain.diagnostic.network_error.next':
    'まず再確認し、改善しなければこのページを再読み込みしてからもう一度試してください。',
  'domain.apiDomain': 'API / Issuerドメイン（例: auth.example.com）',
  'domain.loginUiDomain': 'ログインUIドメイン（Enterでスキップ）',
  'domain.adminUiDomain': '管理UIドメイン（Enterでスキップ）',
  'domain.baseDomainDepthError':
    'Base DomainにはテナントURLの親ドメインを指定してください。「{{hostname}}」は登録ドメインの前のラベル数が多すぎます。',
  'domain.uiDomainDepthError':
    '{{label}}ドメイン「{{hostname}}」は標準のテナントドメイン構成に対して深すぎます。',
  'domain.suggestedHost': '推奨ホスト: {{hostname}}',
  'domain.uiRequiresOwnRoute': '{{label}}のカスタムドメインには個別のWorkerルートが必要です。',
  'domain.enterDomains': 'カスタムドメインを入力（空欄でCloudflareデフォルトを使用）',
  'domain.singleTenantNote': 'シングルテナントモードでは、Issuer URL = APIドメインです',
  'domain.usingWorkersDev': '（Cloudflare workers.devドメインを使用）',
  'web.form.multiTenantEnable': 'マルチテナントを有効にする',
  'web.form.multiTenantHint': 'カスタムドメイン配下にテナントサブドメインを作成します',
  'web.form.multiTenantExamples': 'テナントURLの例',
  'web.form.multiTenantExampleDefaultOmitted': 'defaultテナント名省略の場合: {{url}}',
  'web.form.multiTenantExampleDefaultIncluded': 'defaultテナント名省略しない場合: {{url}}',
  'web.form.multiTenantExampleOther': 'defaultテナント以外の場合: {{url}}',

  // Database
  'db.title': 'データベース設定',
  'db.regionWarning': 'データベースのリージョンは作成後に変更できません。',
  'db.coreDescription': 'プラットフォームDB: メタデータと非PII監査ログを保存',
  'db.coreRegion': 'コアデータベースのリージョン',
  'db.piiDescription': 'プラットフォームPII DB: PII監査と匿名化データを保存',
  'db.piiNote': 'データ保護要件を考慮してください。',
  'db.piiRegion': 'PIIデータベースのリージョン',
  'db.creating': 'データベースを作成中...',
  'db.created': 'データベースを作成しました: {{name}}',
  'db.existing': '既存のデータベースを使用: {{name}}',
  'db.error': 'データベースの作成に失敗しました',
  'db.locationHints': '場所ヒント',
  'db.jurisdictionCompliance': '管轄（コンプライアンス）',

  // KV
  'kv.creating': 'KV名前空間を作成中...',
  'kv.created': 'KV名前空間を作成しました: {{name}}',
  'kv.existing': '既存のKV名前空間を使用: {{name}}',
  'kv.error': 'KV名前空間の作成に失敗しました',

  // Queue
  'queue.creating': 'キューを作成中...',
  'queue.created': 'キューを作成しました: {{name}}',
  'queue.existing': '既存のキューを使用: {{name}}',
  'queue.error': 'キューの作成に失敗しました',

  // R2
  'r2.creating': 'R2バケットを作成中...',
  'r2.created': 'R2バケットを作成しました: {{name}}',
  'r2.existing': '既存のR2バケットを使用: {{name}}',
  'r2.error': 'R2バケットの作成に失敗しました',

  // Keys
  'keys.generating': '暗号化キーを生成中...',
  'keys.generated': 'キーを生成しました ({{path}})',
  'keys.existing': '環境 "{{env}}" のキーが既に存在します',
  'keys.existingWarning': '既存のキーは上書きされます。',
  'keys.replaced': '環境名が利用可能であることを確認した後、既存のキーを置き換えました。',
  'keys.error': 'キーの生成に失敗しました',
  'keys.regeneratePrompt': 'キーを再生成しますか？',
  'keys.regenerateWarning': 'これにより既存のすべてのトークンが無効になります！',

  // Config
  'config.saving': '設定を保存中...',
  'config.saved': '設定を保存しました: {{path}}',
  'config.error': '設定の保存に失敗しました',
  'config.path': '設定ファイルのパス',
  'config.summary': '設定サマリー',
  'config.infrastructure': 'インフラストラクチャ:',
  'config.environment': '環境:',
  'config.workerPrefix': 'Workerプレフィックス:',
  'config.profile': 'プロファイル:',
  'config.tenantIssuer': 'テナントとIssuer:',
  'config.mode': 'モード:',
  'config.multiTenant': 'マルチテナント',
  'config.singleTenant': 'シングルテナント',
  'config.baseDomain': 'ベースドメイン:',
  'config.issuerFormat': 'Issuer形式:',
  'config.issuerUrl': 'Issuer URL:',
  'config.defaultTenant': 'デフォルトテナント:',
  'config.displayName': '表示名:',
  'config.publicUrls': '公開URL:',
  'config.apiRouter': 'APIルーター:',
  'config.loginUi': 'ログインUI:',
  'config.adminUi': '管理UI:',
  'config.components': 'コンポーネント:',
  'config.featureFlags': '機能フラグ:',
  'config.emailSettings': 'メール:',
  'config.oidcSettings': 'OIDC設定:',
  'config.accessTtl': 'アクセスTTL:',
  'config.refreshTtl': 'リフレッシュTTL:',
  'config.authCodeTtl': '認可コードTTL:',
  'config.pkceRequired': 'PKCE必須:',
  'config.sharding': 'シャーディング:',
  'config.authCodeShards': '認可コード:',
  'config.refreshTokenShards': 'リフレッシュトークン:',
  'config.database': 'データベース:',
  'config.coreDb': 'コアDB:',
  'config.piiDb': 'PII DB:',
  'config.enabled': '有効',
  'config.disabled': '無効',
  'config.standard': '（標準）',
  'config.notConfigured': '未設定（後で設定）',
  'config.yes': 'はい',
  'config.no': 'いいえ',
  'config.shards': 'シャード',
  'config.sec': '秒',
  'config.automatic': '自動',
  'config.d1Routing': 'D1ルーティング:',
  'config.placement': '配置:',
  'config.provisioning': 'プロビジョニング:',
  'config.uiEnvNoApi': 'API URLの設定後に ui.env が作成されます。',
  'config.wranglerConfigsSaved': 'wrangler.toml マスター設定を {{count}} 件保存しました',
  'config.wranglerConfigsPartial': '一部のwrangler設定を保存できませんでした',
  'config.wranglerConfigsSyncing': 'wrangler設定をパッケージへ同期中...',
  'config.wranglerConfigsSynced': 'wrangler設定を {{count}} 個のコンポーネントへ同期しました',
  'config.wranglerConfigsSyncFailed': 'wrangler設定の同期に失敗しました',

  // Deploy
  'deploy.prompt': 'この設定でセットアップを開始しますか？',
  'deploy.starting': 'セットアップを実行中...',
  'deploy.building': 'パッケージをビルド中...',
  'deploy.deploying': 'Cloudflareにデプロイ中...',
  'deploy.success': 'セットアップ完了！',
  'deploy.error': 'デプロイに失敗しました',
  'deploy.skipped': 'デプロイをスキップしました',
  'deploy.component': '{{component}}をデプロイ中...',
  'deploy.uploadingSecrets': 'シークレットをアップロード中...',
  'deploy.secretsUploaded': 'シークレットをアップロードしました',
  'deploy.runningMigrations': 'データベースマイグレーションを実行中...',
  'deploy.migrationsComplete': 'マイグレーション完了',
  'deploy.deployingWorker': 'Worker {{name}} をデプロイ中...',
  'deploy.workerDeployed': 'Workerをデプロイしました: {{name}}',
  'deploy.deployingUI': 'UIをデプロイ中...',
  'deploy.uiDeployed': 'UIをデプロイしました',
  'deploy.creatingResources': 'Cloudflareリソースを作成中...',
  'deploy.resourcesFailed': 'リソースの作成に失敗しました',
  'deploy.continueWithout':
    'プロビジョニングなしで続行しますか？（手動でリソースを作成する必要があります）',
  'deploy.emailSecretsSaved': 'メールシークレットを保存しました: {{path}}',
  'deploy.confirmStart': 'デプロイを開始しますか？',
  'deploy.confirmDryRun': 'ドライランモードでデプロイを実行しますか？',
  'deploy.cancelled': 'デプロイがキャンセルされました。',
  'deploy.wranglerChanged': 'これらの変更をどのように処理しますか？',
  'deploy.wranglerKeep': '📝 手動変更を保持（そのままデプロイ）',
  'deploy.wranglerBackup': '💾 バックアップしてマスターで上書き',
  'deploy.wranglerOverwrite': '⚠️  マスターで上書き（変更を破棄）',
  'deploy.initialProvisioningFailed':
    'Cloudflareのプロビジョニングが完了しませんでした。環境ロックは作成されていません。initを再実行すると安全に再開できます。',

  // Email provider
  'email.title': 'メールプロバイダー',
  'email.description': 'マジックリンクと確認コードのメール送信を設定します。',
  'email.prompt': 'メールプロバイダーを今すぐ設定しますか？',
  'email.resendOption': 'Resend',
  'email.resendDesc': '開発者向けの最新メールAPI',
  'email.sesOption': 'AWS SES',
  'email.sesDesc': 'Amazon Simple Email Service',
  'email.smtpOption': 'SMTP',
  'email.smtpDesc': '汎用SMTPサーバー',
  'email.skipOption': 'なし（後で設定）',
  'email.skipDesc': 'メール設定をスキップ',
  'email.apiKeyPrompt': 'Resend APIキー',
  'email.apiKeyHint': 'APIキーはこちらで取得: https://resend.com/api-keys',
  'email.domainHint': 'ドメインの設定: https://resend.com/domains',
  'email.apiKeyRequired': 'APIキーは必須です',
  'email.apiKeyWarning': '警告: Resend APIキーは通常 "re_" で始まります',
  'email.fromAddressPrompt': '送信元メールアドレス',
  'email.fromAddressValidation': '有効なメールアドレスを入力してください',
  'email.fromNamePrompt': '送信元表示名（オプション）',
  'email.domainVerificationRequired': '独自ドメインからの送信にはドメイン認証が必要です。',
  'email.seeDocumentation': '詳細: https://resend.com/docs/dashboard/domains/introduction',
  'email.provider': 'プロバイダー:',
  'email.fromAddress': '送信元アドレス:',
  'email.fromName': '送信元名:',

  // SMS provider
  'sms.prompt': 'SMSプロバイダーを設定しますか？',
  'sms.twilioOption': 'Twilio',
  'sms.twilioDesc': 'Twilio経由のSMS',
  'sms.skipOption': 'なし（後で設定）',
  'sms.skipDesc': 'SMS設定をスキップ',
  'sms.accountSidPrompt': 'Twilioアカウント SID',
  'sms.authTokenPrompt': 'Twilio Auth Token',
  'sms.fromNumberPrompt': '送信元電話番号',

  // Social providers
  'social.prompt': 'ソーシャルログインプロバイダーを設定しますか？',
  'social.googleOption': 'Google',
  'social.googleDesc': 'Googleでサインイン',
  'social.githubOption': 'GitHub',
  'social.githubDesc': 'GitHubでサインイン',
  'social.appleOption': 'Apple',
  'social.appleDesc': 'Appleでサインイン',
  'social.microsoftOption': 'Microsoft',
  'social.microsoftDesc': 'Microsoftでサインイン',
  'social.skipOption': 'なし（後で設定）',
  'social.skipDesc': 'ソーシャルログイン設定をスキップ',
  'social.clientIdPrompt': 'クライアントID',
  'social.clientSecretPrompt': 'クライアントシークレット',

  // Cloudflare API Token
  'cf.apiTokenPrompt': 'Cloudflare APIトークンを入力',
  'cf.apiTokenValidation': '有効なAPIトークンを入力してください',
  'cf.apiTokenCreationMethod': 'APIトークンをどのように作成しますか？',
  'cf.apiTokenCreateFromLink': '設定済みリンクから作成（推奨）',
  'cf.apiTokenCreateFromLinkDesc': '必要な権限と対象Zoneを選択済みの状態でCloudflareを開きます',
  'cf.apiTokenCreateManually': '手動で作成',
  'cf.apiTokenCreateManuallyDesc': '必要な権限を確認して自分でトークンを設定します',
  'cf.apiTokenTemplateUrl': 'Cloudflareトークン作成URL:',
  'cf.apiTokenTemplateOpenPrompt': 'Enterを押してCloudflareをブラウザで開く',
  'cf.apiTokenTemplateOpened': 'Cloudflareのトークン作成ページを開きました',
  'cf.apiTokenTemplateOpenFailed': 'ブラウザを開けませんでした。以下のURLを手動で開いてください。',
  'cf.apiTokenManualTitle': '以下の設定でユーザーAPIトークンを作成してください:',
  'cf.apiTokenManualType': 'Global API KeyではなくAPI Tokenを使用します。',
  'cf.apiTokenManualPermission': '権限: Zone > SSL and Certificates > Edit',
  'cf.apiTokenManualResource': 'Zoneリソース: Include > Specific zone > {{zone}}',
  'cf.apiTokenManualLeastPrivilege': '無関係な権限やZoneは追加しないでください。',
  'cf.apiTokenSecretOnce':
    'トークンの値は一度しか表示されません。Cloudflareを離れる前にコピーしてください。',
  'cf.apiTokenSelectedZone': 'この環境で使用するZone',

  // Tenant configuration
  'tenant.title': 'テナントモード',
  'tenant.multiTenantPrompt':
    'マルチテナントモードを有効にしますか？（サブドメインベースのテナント分離）',
  'tenant.multiTenantTitle': 'マルチテナントURL設定',
  'tenant.multiTenantNote1': 'マルチテナントモードでは:',
  'tenant.multiTenantNote2': '各テナントはサブドメインを持ちます: https://{tenant}.{base-domain}',
  'tenant.multiTenantNote3': 'ベースドメインはルーターWorkerを指します',
  'tenant.multiTenantNote4': 'Issuer URLはHostヘッダーから動的に構築されます',
  'tenant.baseDomainPrompt': 'ベースドメイン（例: authrim.com）',
  'tenant.baseDomainRequired': 'マルチテナントモードにはベースドメインが必要です',
  'tenant.baseDomainValidation': '有効なドメインを入力してください（例: authrim.com）',
  'tenant.issuerFormat': 'Issuer URL形式: https://{tenant}.{{domain}}',
  'tenant.issuerExample': '例: https://acme.{{domain}}',
  'tenant.defaultTenantPrompt': 'デフォルトテナント名（識別子）',
  'tenant.defaultTenantValidation': '小文字英数字とハイフンのみ使用可能',
  'tenant.displayNamePrompt': 'デフォルトテナントの表示名',
  'tenant.domainSetupHint': '空欄の場合はworkers.devを使うシングルテナントモードになります。',
  'tenant.customDomainExamples': 'カスタムドメインを使う場合:',
  'tenant.nakedDomainExample': 'https://example.com（テナントサブドメインなしのIssuer）',
  'tenant.subdomainExample': 'https://acme.example.com（テナントサブドメイン付きのIssuer）',
  'tenant.idRules':
    'テナントIDは1〜63文字で、小文字から始まり、小文字・数字・ハイフンのみ使用できます。',
  'tenant.randomIdHint':
    'ランダムなテナントIDを使うと、Issuer URLに顧客名や企業名が露出するのを防げます。',
  'tenant.randomIdPrompt': 'ランダムなテナントIDを生成しますか？（{{id}}）',
  'tenant.initialDisplayName': '初期テナント',
  'tenant.nakedDomainPrompt': 'プライマリテナントのIssuerにベースドメインを使用しますか？',
  'tenant.primaryTenantPrompt':
    'ベースドメインで使用するプライマリテナントID（空欄で初期テナントを使用）',
  'tenant.singleTenantTitle': 'シングルテナントURL設定',
  'tenant.singleTenantNote1': 'シングルテナントモードでは:',
  'tenant.singleTenantNote2': 'Issuer URL = APIカスタムドメイン（またはworkers.devフォールバック）',
  'tenant.singleTenantNote3': 'すべてのクライアントが同じIssuerを共有します',
  'tenant.organizationName': '組織名（表示名）',
  'tenant.uiDomainTitle': 'UIドメイン設定',
  'tenant.customUiDomainPrompt': 'カスタムUIドメインを設定しますか？',
  'tenant.loginUiDomain': 'ログインUIドメイン（例: login.example.com）',
  'tenant.adminUiDomain': '管理UIドメイン（例: admin.example.com）',

  // User ID format
  'userId.title': 'ユーザーID形式',
  'userId.prompt': 'ユーザーIDの形式を選択してください',
  'userId.nanoid': 'NanoID（推奨）',
  'userId.nanoidDesc': 'URLで使いやすい、21文字の短いIDです。',
  'userId.uuid': 'UUID v4',
  'userId.uuidDesc': 'ハイフンを含む、標準的な36文字のIDです。',
  'userId.note': '注意: この設定はユーザー作成後に変更できません。',
  'userId.selected': 'ユーザーID形式: {{format}}',

  // Standard components
  'components.title': '標準コンポーネント',
  'components.note':
    'SAML、Device Flow/CIBA、VC、ソーシャルログイン、ポリシーエンジンは標準でインストールされます',
  'components.samlPrompt': 'SAMLサポートを有効にしますか？',
  'components.vcPrompt': 'Verifiable Credentialsを有効にしますか？',
  'components.saml': 'SAML:',
  'components.vc': 'VC:',
  'components.socialLogin': 'ソーシャルログイン:',
  'components.policyEngine': 'ポリシーエンジン:',

  // Feature flags
  'features.title': '機能フラグ',
  'features.queuePrompt':
    'Cloudflare Queuesを有効にしますか？デフォルトは無効です。Freeプランの目安は約3,000配信メッセージ/日です。Authrimでは非同期audit fan-out、logging delivery retry、export build jobなどで1 queued messageを使います。',
  'features.r2Prompt': 'Cloudflare R2オブジェクトストレージを有効にしますか？',
  'features.queue': 'Queue:',
  'features.r2': 'R2:',

  // OIDC settings
  'oidc.configurePrompt': 'OIDC設定を行いますか？（トークンTTLなど）',
  'oidc.title': 'OIDC設定',
  'oidc.accessTokenTtl': 'アクセストークンTTL（秒）',
  'oidc.refreshTokenTtl': 'リフレッシュトークンTTL（秒）',
  'oidc.authCodeTtl': '認可コードTTL（秒）',
  'oidc.pkceRequired': 'PKCEを必須にしますか？',
  'oidc.positiveInteger': '正の整数を入力してください',

  // Sharding settings
  'sharding.configurePrompt': 'シャーディングを設定しますか？（高負荷環境向け）',
  'sharding.title': 'シャーディング設定',
  'sharding.note': '注: シャード数は2の累乗を推奨（4, 8, 16, 32, 64, 128）',
  'sharding.authCodeShards': '認可コードのシャード数',
  'sharding.refreshTokenShards': 'リフレッシュトークンのシャード数',

  // Infrastructure
  'infra.title': 'インフラストラクチャ（自動生成）',
  'infra.workersNote': '以下のWorkersがデプロイされます:',
  'infra.router': 'ルーター:',
  'infra.auth': '認証:',
  'infra.token': 'トークン:',
  'infra.management': '管理:',
  'infra.otherWorkers': '... その他のサポートWorkers',
  'infra.defaultEndpoints': 'デフォルトエンドポイント（カスタムドメインなし）:',
  'infra.api': 'API:',
  'infra.ui': 'UI:',
  'infra.workersToDeploy': 'デプロイするWorkers: {{workers}}',
  'infra.defaultApi': 'デフォルトAPI: {{url}}',

  // Completion
  'complete.title': 'セットアップ完了！',
  'complete.summary': 'Authrim OIDCプロバイダーがデプロイされました。',
  'complete.issuerUrl': 'Issuer URL: {{url}}',
  'complete.adminUrl': '管理パネル: {{url}}',
  'complete.uiUrl': 'ログインUI: {{url}}',
  'complete.nextSteps': '次のステップ:',
  'complete.nextStep1': '1. Issuer URLにアクセスしてデプロイを確認',
  'complete.nextStep2': '2. 管理パネルでOAuthクライアントを設定',
  'complete.nextStep3': '3. 必要に応じてカスタムドメインを設定',
  'complete.warning': 'キーは安全に保管し、バックアップを取っておいてください！',
  'complete.success': 'セットアップが正常に完了しました！',
  'complete.urls': 'URL:',
  'complete.configLocation': '設定:',
  'complete.keysLocation': 'キー:',
  'complete.createdResources': '作成したリソース:',
  'complete.generatedFiles': '生成したファイル:',
  'complete.automaticStep1': '1. スキーマを適用し、リリース全体をデプロイします:',
  'complete.automaticStep2':
    '2. 表示されたら、1回限りのCloudflareブートストラップトークンを作成して入力します。',
  'complete.automaticStep2Detail':
    'Setupは分割した子トークンをControlに直接登録し、ブートストラップトークンを無効化します。',
  'complete.manualStep1': '1. 現在のWrangler OAuthログインでスキーマを適用し、デプロイします:',
  'complete.manualStep2': '2. Adminから要求された保留中のプロビジョニング操作をSetupで実行します。',
  'complete.manualStep2Detail':
    '自動プロビジョニングはオフで、Cloudflare APIトークンはControlに保存されません。',

  // Resource provisioning
  'resource.provisioning': '{{resource}}をプロビジョニング中...',
  'resource.provisioned': '{{resource}}のプロビジョニングが成功しました',
  'resource.failed': '{{resource}}のプロビジョニングに失敗しました',
  'resource.skipped': '{{resource}}をスキップしました',

  // Manage environments
  'manage.title': '既存の環境',
  'manage.loading': '読み込み中...',
  'manage.detecting': '環境を検出中...',
  'manage.detected': '検出された環境:',
  'manage.noEnvs': 'Authrim環境が見つかりません。',
  'manage.selectAction': 'アクションを選択',
  'manage.viewDetails': '詳細を表示',
  'manage.viewDetailsDesc': '詳細なリソース情報を表示',
  'manage.deleteEnv': '環境を削除',
  'manage.deleteEnvDesc': '環境とリソースを削除',
  'manage.backToMenu': 'メインメニューに戻る',
  'manage.backToMenuDesc': 'メインメニューに戻る',
  'manage.selectEnv': '環境を選択',
  'manage.back': '戻る',
  'manage.continueManaging': '環境の管理を続けますか？',

  // Load config
  'loadConfig.title': '既存の設定を読み込む',
  'loadConfig.found': '{{count}}件の設定が見つかりました:',
  'loadConfig.new': '（新）',
  'loadConfig.legacy': '（レガシー）',
  'loadConfig.legacyDetected': 'レガシー構造を検出',
  'loadConfig.legacyFiles': 'レガシーファイル:',
  'loadConfig.newBenefits': '新構造の利点:',
  'loadConfig.benefit1': '環境のポータビリティ（.authrim/prod/ をzip化）',
  'loadConfig.benefit2': '環境ごとのバージョン追跡',
  'loadConfig.benefit3': 'よりクリーンなプロジェクト構造',
  'loadConfig.migratePrompt': '新構造に移行しますか？',
  'loadConfig.migrateOption': '新構造に移行 (.authrim/{env}/)',
  'loadConfig.continueOption': 'レガシー構造で続行',
  'loadConfig.migrationComplete': '移行が正常に完了しました！',
  'loadConfig.validationPassed': '検証に合格しました',
  'loadConfig.validationIssues': '検証の問題:',
  'loadConfig.newLocation': '新しい設定場所:',
  'loadConfig.migrationFailed': '移行に失敗しました:',
  'loadConfig.continuingLegacy': 'レガシー構造で続行します...',
  'loadConfig.loadThis': 'この設定を読み込む',
  'loadConfig.specifyOther': '別のファイルを指定',
  'loadConfig.noConfigFound': '現在のディレクトリに設定が見つかりません。',
  'loadConfig.tip': 'ヒント: 以下のように設定ファイルを指定できます:',
  'loadConfig.specifyPath': 'ファイルパスを指定',
  'loadConfig.enterPath': '設定ファイルのパスを入力',
  'loadConfig.pathRequired': 'パスを入力してください',
  'loadConfig.fileNotFound': 'ファイルが見つかりません: {{path}}',
  'loadConfig.selectConfig': '読み込む設定を選択',

  // Common
  'common.yes': 'はい',
  'common.no': 'いいえ',
  'common.example': '例',
  'common.comingSoon': '近日対応',
  'common.continue': '続行',
  'common.cancel': 'キャンセル',
  'common.skip': 'スキップ',
  'common.back': '戻る',
  'common.confirm': '確認',
  'common.error': 'エラー',
  'common.warning': '警告',
  'common.success': '成功',
  'common.info': '情報',
  'common.loading': '読み込み中...',
  'common.saving': '保存中...',
  'common.processing': '処理中...',
  'common.done': '完了',
  'common.required': '必須',
  'common.optional': 'オプション',

  // Errors
  'error.generic': 'エラーが発生しました',
  'error.network': 'ネットワークエラー',
  'error.timeout': 'リクエストがタイムアウトしました',
  'error.invalidInput': '無効な入力',
  'error.fileNotFound': 'ファイルが見つかりません',
  'error.permissionDenied': '権限がありません',
  'error.configNotFound': '設定が見つかりません',
  'error.configInvalid': '無効な設定',
  'error.deployFailed': 'デプロイに失敗しました',
  'error.resourceCreationFailed': 'リソースの作成に失敗しました',

  // Validation
  'validation.required': 'この項目は必須です',
  'validation.invalidFormat': '形式が無効です',
  'validation.tooShort': '短すぎます',
  'validation.tooLong': '長すぎます',
  'validation.invalidDomain': '無効なドメイン',
  'validation.invalidEmail': '無効なメールアドレス',
  'validation.invalidUrl': '無効なURL',

  // Delete command
  'delete.title': '環境を削除',
  'delete.prompt': '削除するリソースを選択',
  'delete.confirm': '"{{env}}"を削除してもよろしいですか？',
  'delete.confirmPermanent': '⚠️  "{{env}}"のすべてのリソースが完全に削除されます。続行しますか？',
  'delete.deleting': '{{resource}}を削除中...',
  'delete.deleted': '{{resource}}を削除しました',
  'delete.error': '{{resource}}の削除に失敗しました',
  'delete.cancelled': '削除がキャンセルされました',
  'delete.noEnvFound': '環境が見つかりません',
  'delete.selectEnv': '削除する環境を選択',
  'delete.workers': 'Workers',
  'delete.databases': 'D1データベース',
  'delete.kvNamespaces': 'KV名前空間',
  'delete.queues': 'Queues',
  'delete.r2Buckets': 'R2バケット',
  'delete.pages': 'Pagesプロジェクト',
  'delete.partialSuccess': '選択したリソースを削除し、残りの環境情報は保持しました',
  'delete.inventoryUnavailable':
    'Cloudflareのリソース一覧を確認できなかったため、削除を開始しませんでした',

  // Info command
  'info.title': '環境情報',
  'info.loading': '環境情報を読み込み中...',
  'info.noResources': 'リソースが見つかりません',
  'info.environment': '環境',
  'info.issuer': 'Issuer',
  'info.workers': 'Workers',
  'info.databases': 'データベース',
  'info.kvNamespaces': 'KV名前空間',
  'info.queues': 'Queues',
  'info.r2Buckets': 'R2バケット',
  'info.status': 'ステータス',
  'info.deployed': 'デプロイ済み',
  'info.notDeployed': '未デプロイ',

  // Config command
  'configCmd.title': '設定',
  'configCmd.showing': '設定を表示中',
  'configCmd.validating': '設定を検証中...',
  'configCmd.valid': '設定は有効です',
  'configCmd.invalid': '設定は無効です',
  'configCmd.notFound': '設定が見つかりません',
  'configCmd.error': '設定の読み取りエラー',

  // Migrate command
  'migrate.title': '新構造への移行',
  'migrate.checking': '移行ステータスを確認中...',
  'migrate.noLegacyFound': 'レガシー構造が見つかりません',
  'migrate.legacyFound': 'レガシー構造を検出しました',
  'migrate.prompt': '新構造に移行しますか？',
  'migrate.migrating': '移行中...',
  'migrate.success': '移行が成功しました',
  'migrate.cancelled': '移行がキャンセルされました。',
  'migrate.error': '移行に失敗しました',
  'migrate.dryRun': 'ドライラン - 変更は行われません',
  'migrate.backup': 'バックアップを作成中...',
  'migrate.backupCreated': 'バックアップを作成しました: {{path}}',

  // Security configuration
  'security.title': 'セキュリティ設定',
  'security.description': 'データ保護設定を構成します。初期データ保存後は変更できません。',
  'security.piiEncryption': 'PII暗号化',
  'security.piiEncryptionEnabled': 'アプリケーションレベル暗号化（推奨）',
  'security.piiEncryptionEnabledDesc': 'PIIデータをアプリケーションレベルで暗号化（D1推奨）',
  'security.piiEncryptionDisabled': 'データベースレベル暗号化のみ',
  'security.piiEncryptionDisabledDesc': 'マネージドDB暗号化に依存（Aurora等）',
  'security.domainHash': 'メールドメインハッシュ化',
  'security.domainHashEnabled': 'ドメインハッシュを有効化（推奨）',
  'security.domainHashEnabledDesc': '分析用にメールドメインをハッシュ化してプライバシー保護',
  'security.domainHashDisabled': 'ドメインを平文で保存',
  'security.domainHashDisabledDesc': 'メールドメインをハッシュ化せずに保存',
  'security.warning': '⚠️ これらの設定はデータ保存後に変更できません',

  // Manage command
  'manage.commandTitle': 'Authrim環境マネージャー',

  // Web UI specific
  'web.title': 'Authrim セットアップ',
  'web.subtitle': 'Cloudflare Workers上のOIDCプロバイダー',
  'web.loading': '読み込み中...',
  'web.error': 'エラーが発生しました',
  'web.retry': '再試行',
  'web.languageSelector': '言語',
  'web.darkMode': 'ダーク',
  'web.lightMode': 'ライト',
  'web.systemMode': 'システム',

  // Web UI cloud platform selection
  'web.platform.title': '構築先を選択',
  'web.platform.description': 'Authrimを構築するクラウドを選んでください。',
  'web.platform.cloudflareAction': 'Cloudflareで構築',
  'web.platform.cloudflareDescription': 'Cloudflare WorkersでAuthrimをセットアップします。',
  'web.platform.awsAction': 'AWSで構築',
  'web.platform.development': '開発中',
  'web.platform.awsScope': '現在はSAML DR対応のみ',
  'web.platform.choose': '選択する',
  'web.platform.back': '構築先の選択に戻る',
  'web.platform.awsTitle': 'AWSでSAML DRを準備',
  'web.platform.awsDescription': 'Cloudflare障害時に備えるSAML IdPの復旧環境を準備します。',
  'web.platform.awsGuide':
    '現在はAWS用のセットアップコマンドで事前確認と計画作成を進められます。ブラウザからの構築は開発中です。',
  'web.platform.awsPrerequisites':
    'AWSアカウント、リージョン、専用ロールでログインするプロファイルを用意してください。',
  'web.platform.awsCommand': '事前確認コマンド',
  'web.platform.awsCommandNote':
    'アカウントIDとプロファイル名を、ご利用のAWS設定に置き換えてください。',
  'web.platform.targetPending': '未選択',
  'web.platform.chooseCloudflare': 'Cloudflareのセットアップに進む',

  // Web UI Prerequisites
  'web.prereq.title': '準備',
  'web.prereq.checking': '確認中...',
  'web.prereq.checkingRequirements': 'システム要件を確認しています...',
  'web.prereq.ready': '準備完了',
  'web.prereq.wranglerInstalled': 'Wrangler インストール済み',
  'web.prereq.workersPlanPaid': 'Workers 有料プラン: はい',
  'web.prereq.workersPlanFree': 'Workers 有料プラン: いいえ（無料プラン）',
  'web.prereq.loggedInAs': '{{email}} でログイン中',

  // Web UI Top Menu
  'web.menu.title': '開始',
  'web.menu.subtitle': 'オプションを選択してください:',
  'web.menu.newSetup': '新規セットアップ',
  'web.menu.newSetupDesc': '新しい Authrim デプロイメントを作成',
  'web.menu.loadConfig': '設定を読み込む',
  'web.menu.loadConfigDesc': '既存の設定を使って再開または再デプロイ',
  'web.menu.manageEnv': '環境を管理',
  'web.menu.manageEnvDesc': '既存の環境を表示、確認、または削除',

  // Web UI Setup Mode
  'web.mode.title': 'セットアップモード',
  'web.mode.subtitle': 'Authrim のセットアップ方法を選択:',
  'web.mode.quick': 'クイックセットアップ',
  'web.mode.quickDesc': '約5分で開始',
  'web.mode.quickEnv': '環境の選択',
  'web.mode.quickDomain': 'カスタムドメイン（オプション）',
  'web.mode.quickDefault': 'デフォルトコンポーネント',
  'web.mode.recommended': '推奨',
  'web.mode.custom': 'カスタムセットアップ',
  'web.mode.customDesc': '設定を完全にコントロール',
  'web.mode.customComp': 'コンポーネントの選択',
  'web.mode.customUrl': 'URL設定',
  'web.mode.customAdvanced': '詳細設定',

  // Web UI Load Config
  'web.loadConfig.title': '設定を読み込む',
  'web.loadConfig.subtitle': 'authrim-config.json ファイルを選択:',
  'web.loadConfig.chooseFile': 'ファイルを選択',
  'web.loadConfig.preview': '設定プレビュー',
  'web.loadConfig.validationFailed': '設定の検証に失敗',
  'web.loadConfig.valid': '設定は有効です',
  'web.loadConfig.loadContinue': '読み込んで続行',

  // Web UI Configuration
  'web.config.title': '設定',
  'web.config.components': 'コンポーネント',
  'web.config.apiRequired': 'API（必須）',
  'web.config.apiDesc':
    'OIDCプロバイダーエンドポイント: authorize, token, userinfo, discovery, 管理API',
  'web.config.saml': 'SAML IdP',
  'web.config.deviceFlow': 'Device Flow / CIBA',
  'web.config.vcSdJwt': 'VC SD-JWT',
  'web.config.loginUi': 'ログインUI',
  'web.config.loginUiDesc': 'Cloudflare Workersにデプロイされる認証UI',
  'web.config.adminUi': '管理UI',
  'web.config.adminUiDesc': 'ユーザー、クライアント、設定を管理するダッシュボード',

  // Web UI URLs
  'web.url.title': 'URL設定',
  'web.url.apiDomain': 'APIドメイン',
  'web.url.apiDomainHint': '空欄の場合 workers.dev サブドメインを使用',
  'web.url.loginDomain': 'ログインUIドメイン',
  'web.url.loginDomainHint': '空欄の場合 workers.dev サブドメインを使用',
  'web.url.adminDomain': '管理UIドメイン',
  'web.url.adminDomainHint': '空欄の場合 workers.dev サブドメインを使用',

  // Web UI Database
  'web.db.title': 'データベース設定',
  'web.db.coreTitle': 'Core データベース',
  'web.db.coreSubtitle': '（非PII）',
  'web.db.coreDesc':
    'クライアント、認可コード、トークン、セッションを保存。グローバルにレプリケート可能。',
  'web.db.piiTitle': 'PII データベース',
  'web.db.piiSubtitle': '（個人識別情報）',
  'web.db.piiDesc':
    'ユーザープロファイル、認証情報、PIIを保存。コンプライアンスのため単一の管轄区域内に配置推奨。',
  'web.db.name': '名前',
  'web.db.region': 'リージョン',
  'web.db.regionAuto': '自動（最寄り）',
  'web.db.controlPlaneTitle': 'D1 Control Plane',
  'web.db.controlPlaneDesc':
    'Control Planeと初期tenant shardを構築します。以後のtenant容量は必要に応じて自動作成されます。',
  'web.db.controlPlaneWorkerDesc':
    'Authrimがテナント用データベースを管理するための機能です。セットアップ時に必要な管理用リソースを作成します。',
  'web.db.controlPlaneTenantPlacement':
    '初期テナントは専用の保存先で開始します。テナントが増えた後は、テナントごとに保存先を選択できます。',
  'web.db.controlPlaneResolverNote':
    'データベースの作成と接続先の管理は、Authrimが自動で行います。',
  'web.db.automaticProvisioningTitle': 'テナント用データベースの自動作成',
  'web.db.automaticProvisioningOn': 'オン（自動で作成）',
  'web.db.automaticProvisioningOnDesc':
    'テナントやデータ量が増えたとき、Authrimが必要なデータベースを自動で作成します。',
  'web.db.automaticProvisioningTokenNote':
    '専用のControl Workerに、必要な権限だけを持つCloudflare API tokenを保存し、テナント用データベースの作成時に使用します。',
  'web.db.automaticProvisioningOff': 'オフ（Setupから作成）',
  'web.db.automaticProvisioningOffDesc':
    'データベースを自動では作成しません。必要になったときにSetupツールから作成します。',
  'web.db.automaticProvisioningNote': 'オフにしても、テナントごとのデータ分離は維持されます。',

  // Control Plane credentials
  'web.deploy.controlCredentialsTitle': 'Cloudflare接続情報',
  'web.deploy.bootstrapTokenTitle': '自動作成用の一時Cloudflare token',
  'web.deploy.cloudflareLoginNote':
    'Cloudflare DashboardのログインはWrangler OAuthとは別で、再度ログインを求められる場合があります。',
  'web.deploy.createBootstrapToken': '一回限りのCloudflare tokenを作成',
  'web.deploy.bootstrapTokenLabel': '一時Cloudflare token',
  'web.deploy.bootstrapTokenPlaceholder': '一時Cloudflare tokenを入力',
  'web.deploy.bootstrapTokenHelp': 'このtokenは一度だけ使用され、必要なtokenの登録後に失効します。',
  'web.deploy.bootstrapTokenDescription':
    'この一時tokenは、Authrimがテナント用データベースを自動作成するために使用します。入力するtokenには、API tokenを作成・編集する権限（アカウント所有の場合は Account API Tokens: Write/Edit、ユーザー所有の場合は API Tokens: Write/Edit）が必要です。Setupはこのtokenを使い、必要な範囲に限定したD1・Workers・KV・R2用のAPI tokenを作成してControl Workerに登録します。登録後、一時tokenは失効します。',
  'web.deploy.manualDnsSectionTitle': 'DNS設定',
  'web.deploy.bootstrapTokenCreateStatus':
    'Cloudflare DashboardでEnd Dateを{{endDate}}（UTC）に設定して一時tokenを作成し、下の欄に入力してください。',
  'web.deploy.bootstrapPopupBlocked':
    '新しいタブがブラウザにブロックされました。ポップアップを許可して、もう一度このボタンを選択してください。',
  'web.deploy.bootstrapTokenRequired':
    'Control Workerを動かすための権限限定D1・Workers・KV・R2認証情報を作成する、一回限りのCloudflare API tokenが必要です。デプロイ前に作成して入力してください。',
  'web.deploy.cfBootstrapNote':
    'このワンタイムトークンは、cfのサインインを使ってSetupが発行し、完了後に失効させます。',
  'web.deploy.cfBootstrapFailed':
    'Setupはcf経由でワンタイムトークンを発行できませんでした。Cloudflareダッシュボードで作成し、ここに貼り付けてください。',
  'web.envDetail.automaticProvisioningTitle': '自動プロビジョニング',
  'web.envDetail.automaticProvisioningChecking': '確認中…',
  'web.envDetail.automaticProvisioningUnavailable': '利用できません',
  'web.envDetail.createOneTimeCloudflareToken': '一回限りのCloudflare tokenを作成',
  'web.envDetail.oneTimeBootstrapTokenPlaceholder': '一回限りのbootstrap token',
  'web.envDetail.enableAutomaticProvisioning': '有効化',
  'web.envDetail.enterOneTimeTokenThenEnable':
    'End Dateを{{endDate}}（UTC）に設定して一回限りのtokenを作成・入力し、「有効化」を選択してください。',
  'web.envDetail.bootstrapPopupBlocked':
    'Cloudflare Dashboardのタブがブラウザにブロックされました。',
  'web.envDetail.enterOneTimeTokenFirst': '先に一回限りのCloudflare tokenを入力してください。',
  'web.envDetail.preparingControlAuthority': 'Controlのプロビジョニング権限を準備しています…',
  'web.envDetail.deployingControlWorker': 'Control Workerの設定をデプロイしています…',
  'web.envDetail.registeringScopedCredentials': '権限範囲付きcredentialを登録しています…',
  'web.envDetail.automaticProvisioningOn': 'オン',
  'web.envDetail.automaticProvisioningOff': 'オフ',
  'web.envDetail.automaticProvisioningCredentialsRegistered':
    '権限範囲付きControl Worker credentialが登録されています。',
  'web.envDetail.automaticProvisioningBlocked': '自動プロビジョニングがブロックされています。',
  'web.envDetail.automaticProvisioningMissing': '（不足: {{missing}}）',
  'web.envDetail.automaticProvisioningRepairHint':
    '修復するには新しい一回限りのtokenを入力してください。',
  'web.envDetail.bootstrapRetainedForRetry':
    'Cloudflareで一時的なエラーが発生しました。bootstrap tokenは有効なままです。同じtokenを再入力して「有効化」を選択すると再開できます。',
  'web.envDetail.bootstrapNotSubmittedForRetry':
    'bootstrap tokenを送信する前にSetupが停止しました。入力欄に保持されているため、そのまま再試行できます。',
  'web.envDetail.revokeTokensBeforeRetry':
    '再試行前に、Cloudflare Dashboardで表示されたAuthrim bootstrap tokenと子tokenを失効させてください。',
  'web.envDetail.bootstrapRevokedPendingReset':
    'bootstrap tokenは失効しましたが、保留状態をリセットできませんでした。保留中の操作を再試行または修復してください。',
  'web.envDetail.bootstrapRevokedDisabled':
    'bootstrap tokenを失効させ、自動プロビジョニングをオフに戻しました。',

  // Web UI Email
  'web.email.title': 'メールプロバイダー',
  'web.email.subtitle': 'パスワードリセットと確認メール用のサービスを選択:',
  'web.email.none': 'なし',
  'web.email.noneDesc': 'メール機能を無効化',
  'web.email.resend': 'Resend',
  'web.email.resendDesc': '開発者向けメールAPI',
  'web.email.sendgrid': 'SendGrid',
  'web.email.sendgridDesc': 'スケーラブルなメール配信',
  'web.email.ses': 'Amazon SES',
  'web.email.sesDesc': 'AWSシンプルメールサービス',
  'web.email.resendConfig': 'Resend 設定',
  'web.email.apiKey': 'APIキー',
  'web.email.apiKeyPlaceholder': 're_xxxxxxxx',
  'web.email.fromAddress': '送信元アドレス',
  'web.email.fromAddressPlaceholder': 'noreply@yourdomain.com',

  // Web UI Provision
  'web.provision.title': 'Cloudflareリソースを作成',
  'web.provision.ready': 'プロビジョニング準備完了',
  'web.provision.desc': '以下のリソースがCloudflareアカウントに作成されます:',
  'web.provision.createResources': 'リソースを作成',
  'web.provision.saveConfig': '設定を保存',
  'web.provision.continueDeploy': 'デプロイへ進む →',

  // Web UI Deploy
  'web.deploy.title': 'デプロイ',
  'web.deploy.desc': 'WorkersとUIをCloudflareにデプロイ:',
  'web.deploy.startDeploy': 'デプロイ開始',
  'web.deploy.deploying': 'デプロイ中...',

  // Web UI Complete
  'web.complete.title': 'セットアップ完了！',
  'web.complete.desc': 'Authrimのデプロイメントが完了しました。',
  'web.complete.issuerUrl': 'Issuer URL',
  'web.complete.loginUrl': 'ログインURL',
  'web.complete.adminUrl': '管理URL',
  'web.complete.saveConfig': '設定を保存',
  'web.complete.backToMain': 'メインに戻る',
  'web.config.saveToFileTitle': '設定をファイルに保存',
  'web.complete.backToMainTitle': 'メイン画面に戻る',
  'web.complete.canClose': 'セットアップが完了しました。このウィンドウを閉じても問題ありません。',
  'web.complete.adminAccountTitle': '管理者セットアップURL',
  'web.complete.adminAccountImportant': '重要',
  'web.complete.adminAccountDesc':
    'このURLをブラウザで開き、最初の管理者アカウントをパスキーで登録してください。パスワードは使いません。期限切れの場合は環境管理画面から再発行できます。',
  'web.complete.copy': 'コピー',
  'web.complete.copied': '✓ コピー済み',
  'web.complete.openSetup': 'セットアップを開く ↗',
  'web.complete.urlWarning':
    'このURLは<strong>1回のみ</strong>使用可能で、<strong>{{date}}</strong>に失効します。',
  'web.complete.adminSetupUnavailable':
    'セットアップURLが利用できません。後で管理UIから管理者アクセスを設定できます。',
  'web.complete.customDomainNote':
    'ℹ️ カスタムドメインのDNS反映には数分〜数時間かかることがあります。上記URLにまだアクセスできない場合は、しばらくお待ちください。',

  // Web UI Environment Management
  'web.env.title': '環境',
  'web.env.loading': '環境を読み込み中...',
  'web.env.noEnvFound': '環境が見つかりません',
  'web.env.refresh': '更新',
  'web.env.adminSetup': '管理者初期設定',
  'web.env.adminSetupDesc': '管理者アカウントを作成',
  'web.env.openSetup': '設定を開く',
  'web.env.copyUrl': 'コピー',
  'web.env.deleteTitle': '環境を削除',
  'web.env.deleteWarning': '以下の選択したリソースを削除します:',
  'web.env.confirmDelete': '選択項目を削除',
  'web.env.cancel': 'キャンセル',

  // Web UI Common buttons
  'web.btn.back': '戻る',
  'web.btn.continue': '続行',
  'web.btn.cancel': 'キャンセル',
  'web.btn.save': '保存',
  'web.btn.skip': 'スキップ',

  // Web UI Save Modal
  'web.modal.saveTitle': '設定を保存しますか？',
  'web.modal.saveDesc': '設定をローカルマシンに保存して後で使用できます。',
  'web.modal.skipSave': 'スキップ',
  'web.modal.saveConfig': '設定を保存',

  // Web UI steps
  'web.step.environment': '環境',
  'web.step.region': 'リージョン',
  'web.step.domain': 'ドメイン',
  'web.step.email': 'メール',
  'web.step.sms': 'SMS',
  'web.step.social': 'ソーシャル',
  'web.step.advanced': '詳細設定',
  'web.step.review': '確認',
  'web.step.deploy': 'デプロイ',

  // Web UI forms
  'web.form.submit': '送信',
  'web.form.next': '次へ',
  'web.form.previous': '戻る',
  'web.form.reset': 'リセット',
  'web.form.validation': '上記のエラーを修正してください',

  // Web UI progress
  'web.progress.preparing': 'デプロイを準備中...',
  'web.progress.creatingResources': 'Cloudflareリソースを作成中...',
  'web.progress.generatingKeys': '暗号化キーを生成中...',
  'web.progress.configuringWorkers': 'Workersを設定中...',
  'web.progress.deployingWorkers': 'Workersをデプロイ中...',
  'web.progress.deployingUI': 'UIをデプロイ中...',
  'web.progress.runningMigrations': 'データベースマイグレーションを実行中...',
  'web.progress.complete': 'デプロイ完了！',
  'web.progress.failed': 'デプロイに失敗しました',

  // Web UI Form Labels
  'web.form.envName': '環境名',
  'web.form.envNamePlaceholder': '例: prod, main, tokyo, acme-dev',
  'web.form.envNameHint': '小文字英数字とハイフンのみ使用可能',
  'web.form.envNameError': '環境名は小文字英数字とハイフンのみ使用可能です（先頭は英字）',
  'web.form.baseDomain': 'ベースドメイン（APIドメイン）',
  'web.form.baseDomainPlaceholder': 'oidc.example.com',
  'web.form.baseDomainHint': 'Authrim用のカスタムドメイン。空欄でworkers.devを使用',
  'web.form.nakedDomain': 'URLからテナント名を除外',
  'web.form.nakedDomainHint': 'https://{tenant}.example.com の代わりに https://example.com を使用',
  'web.form.nakedDomainWarning':
    'テナントサブドメインにはカスタムドメインが必要です。Workers.devはワイルドカードサブドメインをサポートしていません。',
  'web.form.tenantId': 'デフォルトテナントID',
  'web.form.tenantIdPlaceholder': 'default',
  'web.form.tenantIdHint': '最初のテナント識別子（小文字、スペースなし）',
  'web.form.tenantIdWorkerNote':
    '（テナントIDは内部で使用。URLサブドメインにはカスタムドメインが必要）',
  'web.form.tenantDisplay': 'テナント表示名',
  'web.form.tenantDisplayPlaceholder': 'My Company',
  'web.form.tenantDisplayHint': 'ログインページと同意画面に表示される名前',
  'web.form.userIdFormat': 'ユーザーID形式',
  'web.form.userIdNanoid': 'NanoID（推奨）',
  'web.form.userIdUuid': 'UUID v4',
  'web.form.userIdExample': '例:',
  'web.form.userIdFormatHint': 'ユーザー作成後は変更できません。',
  'web.form.loginDomainPlaceholder': 'login.example.com',
  'web.form.adminDomainPlaceholder': 'admin.example.com',

  // Web UI Section Headers
  'web.section.apiDomain': 'API / Issuer ドメイン',
  'web.section.uiDomains': 'UIドメイン（オプション）',
  'web.section.uiDomainsHint':
    'ログイン/管理UIのカスタムドメイン。個別に設定可能です。空欄でCloudflare Workersデフォルトを使用。',
  'web.section.corsHint':
    'CORS: ログイン/管理UIからAPIへのクロスオリジンリクエストは自動的に許可されます。',
  'web.section.configPreview': '設定プレビュー',
  'web.section.resourceNames': 'リソース名',

  // Web UI Preview Labels
  'web.preview.components': 'コンポーネント:',
  'web.preview.workers': 'Workers:',
  'web.preview.issuerUrl': 'Issuer URL:',
  'web.preview.loginUi': 'ログインUI:',
  'web.preview.adminUi': '管理UI:',
  'web.preview.pagesUrl': 'ログインUI Origin:',
  'web.preview.tenantDiscover': 'テナント選択 (共通入り口):',
  'web.preview.adminAccess': '管理UIアクセス先:',
  'web.preview.firstTenant': '{{name}} (初期テナント)',
  'web.preview.otherTenants': '他のテナント',
  'web.preview.allTenantsShared': '(全テナント共通)',
  'web.preview.loginUiOriginNote': '(デプロイ先Origin。テナントログインはIssuerの /login を使用)',
  'web.preview.viaApiProxy': '(APIと同じドメイン経由でプロキシ)',
  'web.preview.conflictWarningTitle': '⚠️ 設定上の問題',
  'web.preview.conflictWarningMsg':
    '{{conflictUI}}のカスタムドメインがAPIと同じ（{{baseDomain}}）ですが、「URLからテナント名を除外」が無効のため、{{baseDomain}} へのAPIリクエスト（/authorize, /api/auth/* 等）が 404 になり、ログインフローが機能しません。',
  'web.preview.conflictActionMsg':
    '対処方法: 「URLからテナント名を除外」を有効にし、最初のテナント（{{tenantName}}）をプライマリテナントに設定する。または、{{conflictUI}}のドメインをAPIとは別のドメイン（例: login.{{baseDomain}}）に変更する。',

  // Web UI Component Labels
  'web.comp.loginUi': 'ログインUI',
  'web.comp.loginUiDesc': 'ログイン、登録、同意、アカウント管理ページ',
  'web.comp.adminUi': '管理UI',
  'web.comp.adminUiDesc': 'テナント、クライアント、ユーザー、システム設定を管理するダッシュボード',
  'web.comp.adminUiVariant': '管理UIの種類',
  'web.comp.adminUiLegacy': '現行の管理UI',
  'web.comp.adminUiLegacyDesc': '現在使っている管理UIです。すべての機能があります。',
  'web.comp.adminUiConsole': '新しい管理コンソール（プレビュー）',
  'web.comp.adminUiConsoleDesc':
    '作り直し中の管理コンソールです。機能は順に追加され、まだ作り直していない項目は準備中と表示されます。URLと管理者のパスキーは現行の管理UIと同じです。',

  // Web UI Domain Row Labels
  'web.domain.loginUi': 'ログインUI',
  'web.domain.adminUi': '管理UI',

  // Web UI Database Section
  'web.db.introDesc':
    'Authrimは個人データとアプリケーションデータを分離するため、2つの別々のD1データベースを使用します。',
  'web.db.regionNote': '注意: データベースのリージョンは作成後に変更できません。',
  'web.db.coreNonPii': '非PII',
  'web.db.coreDataDesc': '以下の非個人アプリケーションデータを保存:',
  'web.db.coreData1': 'OAuthクライアントと設定',
  'web.db.coreData2': '認可コードとアクセストークン',
  'web.db.coreData3': 'ユーザーセッションとログイン状態',
  'web.db.coreData4': 'テナント設定と構成',
  'web.db.coreData5': '監査ログとセキュリティイベント',
  'web.db.coreHint':
    'このデータベースはすべての認証フローを処理するため、主要ユーザーベースの近くに配置してください。',
  'web.db.piiLabel': '個人情報',
  'web.db.piiDataDesc': '以下の個人ユーザーデータを保存:',
  'web.db.piiData1': 'ユーザープロフィール（名前、メール、電話）',
  'web.db.piiData2': 'Passkey/WebAuthn認証情報',
  'web.db.piiData3': 'ユーザー設定とプリファレンス',
  'web.db.piiData4': 'カスタムユーザー属性',
  'web.db.piiHint':
    'このデータベースには個人データが含まれます。データ保護要件に準拠したリージョンへの配置を検討してください。',
  'web.db.locationHints': '場所ヒント',
  'web.db.jurisdiction': '管轄（コンプライアンス）',
  'web.db.autoNearest': '自動（現在地から最寄り）',
  'web.db.northAmericaWest': '北米（西）',
  'web.db.northAmericaEast': '北米（東）',
  'web.db.europeWest': '欧州（西）',
  'web.db.europeEast': '欧州（東）',
  'web.db.asiaPacific': 'アジア太平洋',
  'web.db.oceania': 'オセアニア',
  'web.db.euJurisdiction': 'EU管轄（GDPR準拠）',

  // Web UI Email Section
  'web.email.introDesc':
    'メールOTPとメールアドレス確認の送信に使用します。後で設定することも可能です。',
  'web.email.configureLater': 'あとで設定する',
  'web.email.configureLaterHint': '今はスキップし、構築後に環境管理画面から設定します。',
  'web.email.configureCloudflare': 'Cloudflare Email Service',
  'web.email.configureCloudflareHint':
    'Workers ネイティブのEmailバインディングを使用。Workers Paid プランと Cloudflare DNS が必要です。',
  'web.email.configureResend': 'Resend',
  'web.email.configureResendHint': 'Resend で送信します（本番環境での利用を推奨）。',
  'web.email.cloudflareSetup': 'Cloudflare Email Service',
  'web.email.cloudflareRequirements': '要件',
  'web.email.cloudflareRequirementPaid': 'Workers Paid Plan が必要です',
  'web.email.cloudflareRequirementDns': 'Cloudflare DNS / ドメインのオンボーディングが必要です',
  'web.email.cloudflareRequirementManual':
    'ドメインのゾーンがこの Cloudflare アカウントにある場合は、セットアップが送信ドメインを登録します。そうでない場合は、必要な手順を表示します',
  'web.email.resendSetup': 'Resend設定',
  'web.email.beforeBegin': '開始前に:',
  'web.email.step1': 'Resendアカウントを作成:',
  'web.email.step2': 'ドメインを追加・認証:',
  'web.email.step3': 'APIキーを作成:',
  'web.email.resendApiKey': 'Resend APIキー',
  'web.email.resendApiKeyHint':
    'APIキーは re_ で始まります。Workersのシークレットとして保存され、設定ファイルには平文で残りません。',
  'web.email.resendApiKeyMissing': 'Resend APIキーを入力してください',
  'web.email.resendApiKeyConfirmInvalid':
    'APIキーが "re_" で始まっていません。有効な Resend APIキーではない可能性があります。このまま続行しますか？',
  'web.email.fromEmailAddress': '送信元メールアドレス',
  'web.email.cloudflareFromHint':
    'Cloudflare Email Service にオンボード済みのドメインのアドレスである必要があります',
  'web.email.fromEmailHint': 'Resendで検証済みのドメインのアドレスである必要があります。',
  'web.email.fromEmailMissing': '送信元メールアドレスを入力してください',
  'web.email.fromEmailInvalid': '有効なメールアドレスを入力してください',
  'web.email.fromDisplayName': '送信者表示名（任意）',
  'web.email.fromDisplayHint': 'メールクライアントで送信者名として表示されます。',
  'web.email.saveConfigFailed': 'メール設定の保存に失敗しました',
  'web.email.domainVerificationTitle': 'ドメイン検証が必要',
  'web.email.domainVerificationDesc':
    'ドメインが認証されるまで、メールは onboarding@resend.dev からのみ送信可能（テスト用）。',
  'web.email.learnMore': 'ドメイン認証の詳細 →',

  // Web UI Provision Section
  'web.provision.resourcePreview': 'リソース名',
  'web.provision.d1Databases': 'D1 データベース',
  'web.provision.kvNamespaces': 'KV 名前空間',
  'web.provision.cryptoKeys': '暗号鍵',
  'web.provision.initializing': '初期化中...',
  'web.provision.showLog': '詳細ログを表示',
  'web.provision.hideLog': '詳細ログを非表示',
  'web.provision.keysSavedTo': 'キーの保存先:',
  'web.provision.keepSafe': 'このディレクトリを安全に保管し、.gitignoreに追加してください',

  // Web UI Deploy Section
  'web.deploy.readyText': 'AuthrimワーカーをCloudflareにデプロイする準備ができました。',

  // Web UI Environment List
  'web.env.detectedDesc': 'Cloudflareアカウントで検出されたAuthrim環境:',
  'web.env.noEnvsDetected': 'このCloudflareアカウントにAuthrim環境が検出されませんでした。',
  'web.env.backToList': '← リストに戻る',
  'web.env.deleteEnv': '環境を削除...',

  // Web UI Environment Detail
  'web.envDetail.title': '環境詳細',
  'web.envDetail.initialDeployRecoveryTitle': '初回デプロイが完了していません',
  'web.envDetail.initialDeployRecoveryDesc':
    '前回のデプロイは検証前に停止しました。作成済みのリソースを再利用して再開できます。',
  'web.envDetail.initialDeployRecoveryAction': '初回デプロイを再開',
  'web.envDetail.initialDeployRecoveryVerified':
    'Cloudflare 上の状態を確認しました。完了済み: {{completed}}。{{stage}}から再開できます。',
  'web.envDetail.initialDeployRecoveryStageMigrations': 'データベースマイグレーションの検証',
  'web.envDetail.initialDeployRecoveryStageControlPlane': '初回デプロイの準備',
  'web.envDetail.initialDeployRecoveryStageWorkers': 'Worker のデプロイ',
  'web.envDetail.initialDeployRecoveryStageVerification': 'デプロイ後の検証',
  'web.envDetail.initialDeployRecoveryResources': 'リソース作成',
  'web.envDetail.initialDeployRecoverySchema': 'データベースマイグレーション',
  'web.envDetail.initialDeployRecoveryWorkers': 'Worker のデプロイ',
  'web.envDetail.initialDeployRecoveryRecreate':
    '保存されたチェックポイントと Cloudflare 上の状態が一致しないため、再開を無効にしました。この不完全な環境を削除して、最初から作り直してください。',
  'web.envDetail.initialDeployRecoveryManifestChanged':
    '初回デプロイ開始後にデータベースの定義が変わり、保存済みの進行状況と現在のデータベースが一致しない可能性があります。安全のため再開を無効にしました。この不完全な環境を削除して、最初から作り直してください。',
  'web.envDetail.initialDeployRecoveryBlocked':
    '現在の状態を確認できなかったため、再開を無効にしました。Cloudflare 接続を確認して、この環境を再チェックしてください。確認できない状態が続く場合は、不完全な環境を削除して作り直してください。',
  'web.envDetail.initialDeployRecoveryTokenRequired':
    ' デプロイ用の接続情報を更新するため、新しい一時 Cloudflare token の入力が必要です。',
  'web.envDetail.adminNotConfigured': '管理者アカウント未設定',
  'web.envDetail.adminNotConfiguredDesc': 'この環境の初期管理者がまだ設定されていません。',
  'web.envDetail.startPasskey': 'Passkeyで管理者アカウント設定を開始',
  'web.envDetail.setupUrlGenerated': 'セットアップURLが生成されました:',
  'web.envDetail.copyBtn': 'コピー',
  'web.envDetail.openSetup': 'セットアップを開く',
  'web.envDetail.urlValidFor':
    'このURLは1時間有効です。ブラウザで開いて最初の管理者アカウントを登録してください。',
  'web.envDetail.workers': 'Workers',
  'web.envDetail.d1Databases': 'D1データベース',
  'web.envDetail.kvNamespaces': 'KV名前空間',
  'web.envDetail.queues': 'Queues',
  'web.envDetail.r2Buckets': 'R2バケット',
  'web.envDetail.pagesProjects': 'Legacy Pages Projects',
  'web.envDetail.emailSettings': 'メール設定',
  'web.envDetail.emailDesc':
    '.authrim を更新し、wrangler binding を再生成し、メール用 secret をアップロードして、ar-auth と ar-management を再デプロイします。',
  'web.envDetail.emailCurrentProvider': '現在のプロバイダー',
  'web.envDetail.emailCurrentStatus': '状態',
  'web.envDetail.emailCurrentFrom': '送信元アドレス',
  'web.envDetail.emailConfigured': '設定済み',
  'web.envDetail.emailNotConfigured': '未設定',
  'web.envDetail.emailProviderNone': '未設定',
  'web.envDetail.emailCloudflareRequirements': '要件',
  'web.envDetail.emailCloudflareRequirementPaid': 'Workers Paid Plan が必要です',
  'web.envDetail.emailCloudflareRequirementDns':
    'Cloudflare DNS / ドメインのオンボーディングが必要です',
  'web.envDetail.emailCloudflareRequirementManual':
    'ドメインのゾーンがこの Cloudflare アカウントにある場合は、セットアップが送信ドメインを登録します。そうでない場合は、必要な手順を表示します',
  'emailSendingDomain.ready': '{{domain}} は Cloudflare Email Sending で送信できる状態です。',
  'emailSendingDomain.dnsUnchecked':
    '{{domain}} は送信ドメインとして登録済みですが、Cloudflare の DNS チェックの結果を読み取れませんでした。Cloudflare ダッシュボードの Email Sending でドメインを確認してください。',
  'emailSendingDomain.created':
    'セットアップが {{domain}} を Cloudflare Email Sending の送信ドメインとして登録しました。DNS レコードは Cloudflare が追加します。',
  'emailSendingDomain.dnsIncomplete':
    '{{domain}} は登録済みですが、Cloudflare が DNS レコードの不足を報告しています（{{codes}}）。ゾーンの DNS レコードを確認してください。',
  'emailSendingDomain.createdDnsIncomplete':
    'セットアップが {{domain}} を送信ドメインとして登録しましたが、DNS レコードがまだ不足しています（{{codes}}）。ゾーンの DNS レコードを確認してください。',
  'emailSendingDomain.disabled':
    '{{domain}} は登録済みですが、送信が無効です。Cloudflare ダッシュボードの Email Sending で有効にしてください。',
  'emailSendingDomain.notOnboarded':
    '{{domain}} はまだ送信ドメインとして登録されていません。デプロイ時にセットアップが登録します。',
  'emailSendingDomain.zoneNotFound':
    '{{domain}} のゾーンがこの Cloudflare アカウントにないため、セットアップでは登録できません。Cloudflare ダッシュボードで、ご自身でドメインを Email Sending に追加してください。',
  'emailSendingDomain.zoneNotActive':
    'ゾーン {{zone}} はまだ有効ではありません。ネームサーバーの切り替えを完了してから、{{domain}} を Email Sending に追加してください。',
  'emailSendingDomain.forbidden':
    'サインイン中の Cloudflare の認証情報では、ゾーンまたは Email Sending を読み取れないため、{{domain}} を確認できません。Cloudflare ダッシュボードで、ご自身でドメインを Email Sending に追加してください。',
  'emailSendingDomain.notSignedIn':
    'セットアップが Cloudflare にサインインしていないため、{{domain}} を確認できません。サインインするか、Cloudflare ダッシュボードで、ご自身でドメインを Email Sending に追加してください。',
  'emailSendingDomain.unavailable':
    'セットアップは Cloudflare で {{domain}} を確認できませんでした。必要に応じて、Cloudflare ダッシュボードでドメインを Email Sending に追加してください。',
  'emailSendingDomain.unavailableDetail':
    'セットアップは Cloudflare で {{domain}} を確認できませんでした（{{detail}}）。必要に応じて、Cloudflare ダッシュボードでドメインを Email Sending に追加してください。',
  'emailSendingDomain.checking': '送信ドメインを確認しています...',
  'emailSendingDomain.limits': '送信上限: {{unit}}あたり {{quota}} 通。受信者モード: {{mode}}。',
  'emailSendingDomain.limitsModeOnly': '受信者モード: {{mode}}。',
  'customDomainCheck.checking': 'カスタムドメインを確認しています...',
  'customDomainCheck.attached': '{{hostname}} は {{worker}} に接続済みで、証明書も有効です。',
  'customDomainCheck.attachedCertificatePending':
    '{{hostname}} は {{worker}} に接続済みですが、証明書がまだ有効になっていません。Cloudflare の発行が終わるまで、HTTPS の警告が出ることがあります。',
  'customDomainCheck.attachedCertificateMissing':
    '{{hostname}} は {{worker}} に接続済みですが、このホスト名を含むエッジ証明書がありません。Cloudflare ダッシュボードで、ゾーンの SSL/TLS > エッジ証明書を確認してください。',
  'customDomainCheck.attachedCertificateUnknown':
    '{{hostname}} は {{worker}} に接続済みです。証明書の状態は読み取れませんでした。',
  'customDomainCheck.available':
    '{{hostname}} は {{worker}} に接続できます。有効な証明書がすでにこのホスト名を含んでいます。',
  'customDomainCheck.availableCertificatePending':
    '{{hostname}} は {{worker}} に接続できます。このホスト名を含む証明書がまだ有効になっていないため、最初は HTTPS の警告が出ることがあります。',
  'customDomainCheck.availableCertificateOnAttach':
    '{{hostname}} は {{worker}} に接続できます。証明書は接続時に Cloudflare が発行します。数分かかることがあります。',
  'customDomainCheck.availableCertificateUnknown':
    '{{hostname}} は {{worker}} に接続できます。証明書の状態は読み取れませんでした。',
  'customDomainCheck.attachedElsewhere':
    '{{hostname}} は別の Worker（{{other}}）に接続されているため、{{worker}} への接続は失敗する可能性が高いです。先に Cloudflare ダッシュボードで {{other}} から外すか、別のホスト名を使ってください。',
  'customDomainCheck.configConflict':
    '設定では、{{hostname}} が {{worker}} と {{other}} の両方に割り当てられています。1 つのホスト名をカスタムドメインにできる Worker は 1 つだけなので、どちらかのデプロイは失敗する可能性が高いです。別々のホスト名にしてください。',
  'customDomainCheck.routeConflict':
    '別のデプロイのルート（{{other}}: {{pattern}}）が {{hostname}} に一致するため、このホストへのリクエストは {{worker}} ではなく {{other}} に届きます。デプロイは開始しません。そのルートに一致しない環境名またはホスト名を使ってください。',
  'customDomainCheck.routeShadowsDomain':
    '{{hostname}} 配下に作られる {{worker}} のワイルドカードルートは、別のデプロイ（{{other}}）のカスタムドメイン {{otherHostname}} にも一致し、そのリクエストに応答してしまいます。末尾が重ならない環境名またはホスト名を使ってください。',
  'customDomainCheck.dnsConflict':
    '{{hostname}} には、Worker のカスタムドメインではない DNS レコード（{{types}}）がすでにあるため、{{worker}} への接続は失敗する可能性が高いです。セットアップはこれらを置き換えません。先に Cloudflare ダッシュボードで削除するか、別のホスト名を使ってください。',
  'customDomainCheck.zoneNotFound':
    '{{hostname}} のゾーンがこの Cloudflare アカウントにないため、{{worker}} に接続できません。先にドメインをこのアカウントに追加してください。',
  'customDomainCheck.zoneNotActive':
    'ゾーン {{zone}} はまだ有効ではないため、{{hostname}} で {{worker}} を公開できません。先にネームサーバーの切り替えを完了してください。',
  'customDomainCheck.forbidden':
    'サインイン中の Cloudflare の認証情報では、ゾーン、DNS レコード、または Worker のドメインを読み取れないため、{{hostname}} を確認できませんでした。',
  'customDomainCheck.notSignedIn':
    'セットアップが Cloudflare にサインインしていないため、{{hostname}} を確認できませんでした。',
  'customDomainCheck.unavailable':
    'セットアップは Cloudflare で {{hostname}} を確認できませんでした。デプロイは続行します。',
  'customDomainCheck.unavailableDetail':
    'セットアップは Cloudflare で {{hostname}} を確認できませんでした（{{detail}}）。デプロイは続行します。',
  'web.envDetail.emailCloudflareFromHint':
    'Cloudflare Email Service を使用する場合、オンボード済みのドメインのアドレスである必要があります。',
  'web.envDetail.emailCloudflareSettingsLink': 'Cloudflare Email Routing 設定',
  'web.envDetail.emailResendFromHint':
    'Resendを使用する場合、Resendにドメインを登録する必要があります。',
  'web.envDetail.emailResendDomainsLink': 'Resend Domains',
  'web.envDetail.emailFromAddress': '送信元メールアドレス',
  'web.envDetail.emailFromName': '送信者表示名（オプション）',
  'web.envDetail.emailEnableCloudflare': 'Cloudflare Email Service を有効化',
  'web.envDetail.emailDeploying': '反映中...',
  'web.envDetail.emailProgress': 'メール設定の進行状況:',
  'web.envDetail.emailUpdatedSuccess': 'Cloudflare Email を有効化しました。',
  'web.envDetail.emailUpdateFailed': 'Cloudflare Email の有効化に失敗しました。',
  'web.envDetail.emailFromMissing': '送信元メールアドレスを入力してください。',
  'web.envDetail.emailFromInvalid': '有効なメールアドレスを入力してください。',
  'web.envDetail.emailSwitchProviderConfirm':
    'この環境には別のメールプロバイダー設定があります。Cloudflare Email Service に切り替えますか？',
  'web.envDetail.emailStarting': 'Cloudflare Email 設定を開始しています...',
  'web.envDetail.emailSwitchProviderToResendConfirm':
    'この環境には別のメールプロバイダー設定があります。Resend に切り替えますか？',
  'web.envDetail.emailResendStarting': 'Resend メール設定を保存しています...',
  'web.envDetail.emailResendUpdatedSuccess': 'Resend メール設定を保存しました。',

  // Web UI Worker Update Section
  'web.envDetail.workerUpdate': '全てのWorkerを更新',
  'web.envDetail.workerName': 'Worker',
  'web.envDetail.deployedVersion': 'デプロイ済み',
  'web.envDetail.localVersion': 'ローカル',
  'web.envDetail.updateStatus': 'ステータス',
  'web.envDetail.needsUpdate': '更新あり',
  'web.envDetail.upToDate': '最新',
  'web.envDetail.notDeployed': '未デプロイ',
  'web.envDetail.updateOnlyChanged': '変更されたもののみ更新',
  'web.envDetail.updateIncludeUiWorkers': 'Admin UI / Login UI も更新',
  'web.envDetail.updateAllWorkers': '全てのWorkerを更新',
  'web.envDetail.refreshVersions': '更新',
  'web.envDetail.updateProgress': '更新状況:',
  'web.envDetail.updatesAvailable': '{{count}}件の更新があります',
  'web.envDetail.allUpToDate': 'すべて最新です',

  'web.envDetail.action': '操作',

  // Web UI Update Section
  'web.envDetail.uiUpdate': 'UI を更新（Workers）',
  'web.envDetail.uiUpdateDesc':
    'Admin UI または Login UI を個別に更新します。これらは Cloudflare Workers にデプロイされます。',
  'web.envDetail.updateNow': '更新',

  // Web UI Delete Section
  'web.delete.title': '環境を削除',
  'web.delete.warning': '選択したリソースをこの環境から削除します。',
  'web.delete.environment': '環境:',
  'web.delete.selectResources': '削除するリソースを選択:',
  'web.delete.workers': 'Workers',
  'web.delete.d1Databases': 'D1データベース',
  'web.delete.kvNamespaces': 'KV名前空間',
  'web.delete.queues': 'Queues',
  'web.delete.r2Buckets': 'R2バケット',
  'web.delete.pagesProjects': 'Legacy Pages Projects',
  'web.delete.cancelBtn': 'キャンセル',
  'web.delete.confirmBtn': '選択項目を削除',

  // Web UI Save Modal
  'web.modal.saveQuestion': '続行する前に設定をファイルに保存しますか？',
  'web.modal.saveReason':
    '後でセットアップを再開したり、別のデプロイメントに同じ設定を使用できます。',
  'web.modal.skipBtn': 'スキップ',
  'web.modal.saveBtn': '設定を保存',

  // Web UI Error Messages
  'web.error.wranglerNotInstalled': 'Wranglerがインストールされていません',
  'web.error.pleaseInstall': '最初にwranglerをインストールしてください:',
  'web.error.notLoggedIn': 'Cloudflareにログインしていません',
  'web.error.runCommand': 'ターミナルで以下のコマンドを実行してください:',
  'web.error.thenRefresh': 'その後、このページを更新してください。',
  'web.error.checkingPrereq': '準備の確認中にエラー:',
  'web.error.invalidJson': '無効なJSON:',
  'web.error.validationFailed': '検証リクエストが失敗しました:',

  // Web UI Status Messages
  'web.status.checking': '確認中...',
  'web.status.running': '実行中...',
  'web.status.deploying': 'デプロイ中...',
  'web.status.complete': '完了',
  'web.status.error': 'エラー',
  'web.status.scanning': 'スキャン中...',
  'web.status.saving': '保存中...',
  'web.status.notDeployed': '（未デプロイ）',
  'web.status.startingDeploy': 'デプロイを開始中...',
  'web.status.none': 'なし',
  'web.status.loading': '読み込み中...',
  'web.status.failedToLoad': '読み込みに失敗しました',
  'web.status.adminNotConfigured': '管理者未設定',
  'web.status.initializing': '初期化中...',
  'web.status.found': '{{count}}件検出',
  'web.status.serverUnreachable':
    'Setup サーバーに接続できません。起動しているターミナルで動作中か確認し、止まっていれば再起動してからやり直してください。',
  'web.status.operationInProgress':
    '別のセットアップ操作を実行中です。完了後にもう一度お試しください。',
  'web.status.warning': '警告：',

  // Web UI Button Labels (dynamic)
  'web.btn.reprovision': '再プロビジョニング（削除して作成）',
  'web.btn.createResources': 'リソースを作成',
  'web.btn.saveConfiguration': '設定を保存',

  // Quick setup specific
  'quickSetup.title': 'クイックセットアップ',

  // Custom setup specific
  'customSetup.title': 'カスタムセットアップ',
  'customSetup.cancelled': 'セットアップがキャンセルされました。',

  // Web UI starting
  'webUi.starting': 'Web UIを起動中...',

  ...awsGuidedJa,
};

export default ja;

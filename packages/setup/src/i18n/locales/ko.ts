/**
 * Korean Translations for Authrim Setup Tool
 * 한국어 번역 (합니다체 사용)
 */

import type { Translations } from '../types.js';
import { awsGuidedEn } from './aws-guided.js';

const ko: Translations = {
  // Language selection
  'language.select': 'Select language / 언어 선택 / 言語を選択',
  'language.selected': '언어: {{language}}',

  // Banner
  'banner.title': 'Authrim 설정',
  'banner.subtitle': 'Cloudflare Workers 기반 OIDC 제공자',
  'banner.exitHint': '언제든지 Ctrl+C를 눌러 종료할 수 있습니다',

  // Mode selection
  'mode.prompt': '설정 방법을 선택하세요',
  'mode.quick': 'Web UI (권장)',
  'mode.quickDesc': '브라우저에서 대화형 설정',
  'mode.advanced': 'CLI 모드',
  'mode.advancedDesc': '터미널에서 대화형 설정',

  // Startup menu
  'startup.description': 'Cloudflare Workers에 Authrim OIDC 제공자를 설정합니다.',
  'startup.cancel': '취소',
  'startup.cancelDesc': '설정 종료',
  'startup.cancelled': '설정이 취소되었습니다.',
  'startup.resumeLater': '나중에 재개하려면:',

  // Main menu
  'menu.prompt': '무엇을 하시겠습니까?',
  'menu.quick': '빠른 설정',
  'menu.quickDesc': '최소 구성으로 Authrim 배포',
  'menu.custom': '사용자 정의 설정',
  'menu.customDesc': '모든 옵션을 단계별로 구성',

  // Setup titles
  'quick.title': '⚡ 빠른 설정',
  'custom.title': '🔧 사용자 정의 설정',
  'menu.manage': '기존 환경 보기',
  'menu.manageDesc': '기존 환경 조회, 검사 또는 삭제',
  'menu.load': '기존 구성 로드',
  'menu.loadDesc': 'authrim-config.json에서 설정 재개',
  'menu.exit': '종료',
  'menu.exitDesc': '설정 종료',
  'menu.goodbye': '안녕히 가세요!',

  // Update check
  'update.checking': '업데이트 확인 중...',
  'update.available': '업데이트 가능: {{localVersion}} → {{remoteVersion}}',
  'update.prompt': '무엇을 하시겠습니까?',
  'update.continue': '현재 버전으로 계속 ({{version}})',
  'update.continueDesc': '기존 소스 코드 사용',
  'update.update': '최신 버전으로 업데이트 ({{version}})',
  'update.updateDesc': '새 버전 다운로드 및 교체',
  'update.cancel': '취소',
  'update.cancelled': '취소되었습니다.',
  'update.current': 'Authrim 소스 사용 중 (v{{version}})',

  // Source download
  'source.downloading': '소스 코드 다운로드 중...',
  'source.downloaded': '소스 코드 다운로드 완료 ({{version}})',
  'source.extracting': '소스 코드 추출 중...',
  'source.installing': '의존성 설치 중 (몇 분 소요될 수 있습니다)...',
  'source.installed': '의존성 설치 완료',
  'source.installFailed': '의존성 설치 실패',
  'source.installManually': '수동으로 설치를 시도해 보세요:',
  'source.notInSourceDir': 'Authrim 소스 코드를 찾을 수 없습니다',
  'source.downloadPrompt': '소스 코드를 {{path}}에 다운로드하시겠습니까?',
  'source.downloadOption': '소스 코드 다운로드',
  'source.downloadOptionDesc': '최신 버전 다운로드',
  'source.exitOption': '종료',
  'source.exitOptionDesc': '설정 종료',
  'source.cloneManually': '수동으로 클론하려면:',
  'source.directoryExists': '{{path}} 디렉토리가 존재하지만 유효한 Authrim 소스가 아닙니다',
  'source.replaceOption': '새로 다운로드하여 교체',
  'source.replaceOptionDesc': '{{path}}를 삭제하고 최신 버전 다운로드',
  'source.differentOption': '다른 디렉토리 사용',
  'source.differentOptionDesc': '다른 위치 지정',
  'source.enterPath': '디렉토리 경로 입력:',
  'source.updateFailed': '업데이트 실패',
  'source.downloadFailed': '다운로드 실패',
  'source.verificationWarnings': '소스 구조 검증 경고:',

  // WSL Environment
  'wsl.detected': 'WSL 환경 감지됨',
  'wsl.cliOnly': 'WSL 환경에서는 Web UI를 사용할 수 없습니다. CLI 모드로 진행합니다.',
  'wsl.explanation': 'Windows 브라우저에서 Web UI에 접근하려면 서버를',
  'wsl.explanationCont': 'localhost 대신 0.0.0.0에 바인딩해야 합니다.',
  'wsl.securityNote': '보안 참고:',
  'wsl.securityWarning': '이렇게 하면 네트워크의 다른 장치에서도 서버에 접근할 수 있습니다.',
  'wsl.trustedNetworkOnly': '신뢰할 수 있는 네트워크에서만 사용하세요.',
  'wsl.bindPrompt': 'Windows 접근을 위해 0.0.0.0에 바인딩할까요? (y/N):',
  'wsl.bindingToAll': '0.0.0.0에 바인딩',
  'wsl.usingLocalhost': 'localhost 사용 (WSL 내부 전용)',

  // Prerequisites
  'prereq.checking': 'wrangler 상태 확인 중...',
  'prereq.wranglerNotInstalled': 'wrangler가 설치되지 않았습니다',
  'prereq.wranglerInstallHint': '다음 명령어를 실행하여 설치하세요:',
  'prereq.notLoggedIn': 'Cloudflare에 로그인되지 않았습니다',
  'prereq.loginHint': '다음 명령어를 실행하여 인증하세요:',
  'prereq.loggedInAs': 'Cloudflare에 연결됨 ({{email}})',
  'prereq.authenticated': 'Cloudflare에 연결됨',
  'prereq.checkFailed': 'wrangler 확인에 실패했습니다',
  'prereq.accountId': '계정 ID: {{accountId}}',

  // Environment
  'env.prompt': '환경 이름을 입력하세요',
  'env.prod': '프로덕션',
  'env.prodDesc': '프로덕션 용도',
  'env.staging': '스테이징',
  'env.stagingDesc': '프로덕션 전 테스트용',
  'env.dev': '개발',
  'env.devDesc': '로컬 개발용',
  'env.custom': '사용자 정의',
  'env.customDesc': '사용자 정의 환경 이름 입력',
  'env.customPrompt': '사용자 정의 환경 이름 입력',
  'env.customValidation': '소문자 영숫자와 하이픈만 허용됩니다 (예: prod, main, tokyo, acme-dev)',
  'env.detected': '감지된 환경:',
  'env.selectExisting': '기존 환경 선택',
  'env.createNew': '새 환경 생성',
  'env.createNewDesc': '새 환경 설정',
  'env.checking': '기존 환경 확인 중...',
  'env.alreadyExists': '"{{env}}" 환경이 이미 존재합니다',
  'env.existingResources': '기존 리소스:',
  'env.workers': 'Workers: {{count}}',
  'env.d1Databases': 'D1 데이터베이스: {{count}}',
  'env.kvNamespaces': 'KV 네임스페이스: {{count}}',
  'env.chooseAnother': '다른 이름을 선택하거나 "{{command}} manage"를 사용하여 먼저 삭제하세요.',
  'env.available': '환경 이름 사용 가능',
  'env.checkFailed': '기존 환경을 확인할 수 없습니다 (계속 진행)',
  'env.noEnvFound': 'Authrim 환경을 찾을 수 없습니다.',

  // Region
  'region.prompt': '지역 선택',
  'region.auto': '자동 (가장 가까운 지역)',
  'region.autoDesc': 'Cloudflare가 가장 가까운 지역 선택',
  'region.wnam': '북미 (서부)',
  'region.wnamDesc': '북미 서부 지역',
  'region.enam': '북미 (동부)',
  'region.enamDesc': '북미 동부 지역',
  'region.weur': '유럽 (서부)',
  'region.weurDesc': '서유럽 지역',
  'region.eeur': '유럽 (동부)',
  'region.eeurDesc': '동유럽 지역',
  'region.apac': '아시아 태평양',
  'region.apacDesc': '아시아 태평양 지역',
  'region.oceania': '오세아니아',
  'region.oceaniaDesc': '호주 및 태평양 제도',
  'region.euJurisdiction': 'EU 관할권 (GDPR 준수)',
  'region.euJurisdictionDesc': 'EU 내 데이터 저장',

  // UI deployment
  'ui.prompt': 'UI 배포 방법',
  'ui.pagesOption': 'Cloudflare Workers',
  'ui.pagesDesc': 'Cloudflare Workers에 배포 (권장)',
  'ui.customOption': '사용자 정의 도메인',
  'ui.customDesc': '자체 호스팅 사용',
  'ui.skipOption': '건너뛰기',
  'ui.skipDesc': 'UI 배포 건너뛰기',
  'ui.customPrompt': '사용자 정의 UI URL 입력',

  // Domain
  'domain.prompt': '사용자 정의 도메인을 구성하시겠습니까?',
  'domain.workersDevOption': 'workers.dev 도메인 사용',
  'domain.workersDevDesc': 'Cloudflare 기본 도메인 사용',
  'domain.customOption': '사용자 정의 도메인 구성',
  'domain.customDesc': '자체 도메인 사용',
  'domain.customPrompt': '사용자 정의 도메인 입력 (예: auth.example.com)',
  'domain.customValidation': '유효한 도메인을 입력하세요 (예: auth.example.com)',
  'domain.checkZoneButton': '영역 확인',
  'domain.checkingZone': '{{domain}}의 Cloudflare 영역을 확인하는 중...',
  'domain.zoneFound': "'{{zone}}' 영역을 찾았습니다 (상태: {{status}})",
  'domain.zoneNotFound': "Cloudflare 계정에서 '{{zone}}' 영역을 찾을 수 없습니다",
  'domain.zoneNotFoundHint':
    '사용자 정의 도메인 라우팅을 위해서는 먼저 Cloudflare에 영역을 추가해야 합니다.',
  'domain.zoneCheckFailed': '영역을 확인할 수 없습니다',
  'domain.zoneCheckSkipped': '영역 확인을 건너뛰고 설정을 계속합니다...',
  'domain.continueWithoutZone': '영역 확인 없이 계속하시겠습니까?',
  'domain.configureBinding': 'Workers에 대한 사용자 정의 도메인 바인딩 구성',
  'domain.configureBindingDesc':
    '기본 도메인을 라우터 Worker에 직접 할당하여 Cloudflare가 DNS와 TLS 인증서를 관리하도록 합니다. 테넌트 하위 도메인은 계속 와일드카드 라우팅을 사용합니다.',
  'domain.customHostnamesDesc':
    'Cloudflare Custom Hostnames로 테넌트 사용자 정의 도메인을 자동화합니다.',
  'domain.customHostnamesPrivacy':
    '토큰은 로컬 비밀 파일에만 저장되고 Worker 비밀로 업로드되며 D1, KV 또는 설정 구성에는 저장되지 않습니다.',
  'domain.customHostnamesPrompt': 'Cloudflare Custom Hostnames 자동화를 활성화하시겠습니까?',
  'domain.action.retryCheck': '다시 확인',
  'domain.action.reloadPage': '페이지 새로고침',
  'domain.action.openCloudflareDashboard': 'Cloudflare 대시보드 열기',
  'domain.prereq.reviewTitle': '사용자 정의 도메인 확인에 추가 검토가 필요합니다',
  'domain.prereq.reviewBody':
    '사용자 정의 도메인을 사용할 예정이라면 페이지를 새로고침하거나 Cloudflare 로그인 상태를 다시 맞춘 뒤 다시 확인하세요.',
  'domain.diagnostic.zone_found.title': 'Cloudflare 영역을 확인했습니다',
  'domain.diagnostic.zone_found.body':
    '"{{zone}}" 영역을 현재 Cloudflare 계정에서 사용할 수 있습니다.',
  'domain.diagnostic.zone_found.next':
    '이제 사용자 정의 도메인 바인딩 설정으로 계속할 수 있습니다.',
  'domain.diagnostic.not_logged_in.title': 'Cloudflare 로그인이 필요합니다',
  'domain.diagnostic.not_logged_in.body':
    '이 영역 확인에서 Cloudflare 로그인 상태를 확인할 수 없었습니다.',
  'domain.diagnostic.not_logged_in.next':
    '1. 터미널에서 `{{command}}`을 실행합니다.\n2. 이 페이지를 새로고침합니다.\n3. 영역을 다시 확인합니다.',
  'domain.diagnostic.token_unavailable.title': 'Cloudflare 토큰을 불러올 수 없습니다',
  'domain.diagnostic.token_unavailable.body':
    'Wrangler 로그인 상태는 있는 것 같지만, 영역 확인에 필요한 API 토큰을 아직 사용할 수 없습니다.',
  'domain.diagnostic.token_unavailable.next':
    '1. 먼저 이 페이지를 새로고침하고 다시 확인합니다.\n2. 계속 실패하면 `{{command}}`을 다시 실행합니다.\n3. 그다음 영역 확인을 다시 시도합니다.',
  'domain.diagnostic.zone_read_forbidden.title': '영역 목록 조회 권한이 부족합니다',
  'domain.diagnostic.zone_read_forbidden.body':
    '현재 Cloudflare 토큰으로는 영역 목록을 읽을 수 없습니다. 기존 영역은 계속 사용할 수 있을 수 있지만 자동 확인과 DNS 보조는 제한됩니다.',
  'domain.diagnostic.zone_read_forbidden.next':
    '1. 먼저 다시 확인합니다.\n2. 계속 실패하면 `{{command}}`을 다시 실행합니다.\n3. 토큰에 Zone:Read 권한이 있는지 확인합니다.\n4. 이미 있는 영역이라면 수동으로 계속할 수 있습니다.',
  'domain.diagnostic.zone_not_found.title': '현재 계정에서 영역을 찾지 못했습니다',
  'domain.diagnostic.zone_not_found.body':
    'Cloudflare 응답은 있었지만 "{{zone}}" 영역은 현재 계정에서 보이지 않았습니다.',
  'domain.diagnostic.zone_not_found.next':
    '1. 사용 중인 Cloudflare 계정에 해당 영역이 있는지 확인합니다.\n2. 필요하면 계정을 전환하거나 Cloudflare 대시보드를 엽니다.\n3. 그 후 영역을 다시 확인합니다.',
  'domain.diagnostic.api_error.title': 'Cloudflare API 확인에 실패했습니다',
  'domain.diagnostic.api_error.body':
    '이 영역을 확인하는 동안 Cloudflare API가 예상하지 못한 응답을 반환했습니다.',
  'domain.diagnostic.api_error.next':
    '먼저 다시 확인하고, 계속 실패하면 이 페이지를 새로고침한 뒤 다시 시도하세요.',
  'domain.diagnostic.network_error.title': 'Cloudflare 네트워크 확인에 실패했습니다',
  'domain.diagnostic.network_error.body':
    'Cloudflare 또는 네트워크 응답이 불안정하여 영역 확인을 완료할 수 없었습니다.',
  'domain.diagnostic.network_error.next':
    '먼저 다시 확인하고, 계속 실패하면 이 페이지를 새로고침한 뒤 다시 시도하세요.',
  'domain.issuerUrl': '발급자 URL: {{url}}',
  'domain.apiDomain': 'API / 발급자 도메인 (예: auth.example.com)',
  'domain.loginUiDomain': '로그인 UI 도메인 (건너뛰려면 Enter)',
  'domain.adminUiDomain': '관리자 UI 도메인 (건너뛰려면 Enter)',
  'domain.baseDomainDepthError':
    'Base Domain은 테넌트 URL에 사용되는 상위 도메인이어야 합니다. "{{hostname}}"에는 등록 도메인 앞에 너무 많은 레이블이 있습니다.',
  'domain.uiDomainDepthError':
    '{{label}} 도메인 "{{hostname}}"은 표준 테넌트 도메인 모델에 비해 너무 깊습니다.',
  'domain.suggestedHost': '권장 호스트: {{hostname}}',
  'domain.uiRequiresOwnRoute':
    '{{label}} 사용자 지정 도메인에는 별도의 Worker 라우트가 필요합니다.',
  'domain.enterDomains': '사용자 정의 도메인 입력 (Cloudflare 기본값을 사용하려면 비워두세요)',
  'domain.singleTenantNote': '단일 테넌트 모드에서는 발급자 URL = API 도메인',
  'domain.usingWorkersDev': '(Cloudflare workers.dev 도메인 사용)',
  'web.form.multiTenantEnable': '멀티 테넌트 모드 활성화',
  'web.form.multiTenantHint': '사용자 지정 도메인 아래에 테넌트 서브도메인을 생성합니다',
  'web.form.multiTenantExamples': '테넌트 URL 예시',
  'web.form.multiTenantExampleDefaultOmitted': '기본 테넌트 이름 생략: {{url}}',
  'web.form.multiTenantExampleDefaultIncluded': '기본 테넌트 이름 명시: {{url}}',
  'web.form.multiTenantExampleOther': '기본 이외 테넌트: {{url}}',

  // Database
  'db.title': '데이터베이스 구성',
  'db.regionWarning': '데이터베이스 지역은 생성 후 변경할 수 없습니다.',
  'db.coreDescription': '플랫폼 DB: 메타데이터와 비PII 감사 로그 저장',
  'db.coreRegion': 'Core 데이터베이스 지역',
  'db.piiDescription': '플랫폼 PII DB: PII 감사와 익명화 데이터 저장',
  'db.piiNote': '데이터 보호 요구사항을 고려하세요.',
  'db.piiRegion': 'PII 데이터베이스 지역',
  'db.creating': '데이터베이스 생성 중...',
  'db.created': '데이터베이스 생성됨: {{name}}',
  'db.existing': '기존 데이터베이스 사용: {{name}}',
  'db.error': '데이터베이스 생성 실패',
  'db.locationHints': '위치 힌트',
  'db.jurisdictionCompliance': '관할권 (컴플라이언스)',

  // KV
  'kv.creating': 'KV 네임스페이스 생성 중...',
  'kv.created': 'KV 네임스페이스 생성됨: {{name}}',
  'kv.existing': '기존 KV 네임스페이스 사용: {{name}}',
  'kv.error': 'KV 네임스페이스 생성 실패',

  // Queue
  'queue.creating': '큐 생성 중...',
  'queue.created': '큐 생성됨: {{name}}',
  'queue.existing': '기존 큐 사용: {{name}}',
  'queue.error': '큐 생성 실패',

  // R2
  'r2.creating': 'R2 버킷 생성 중...',
  'r2.created': 'R2 버킷 생성됨: {{name}}',
  'r2.existing': '기존 R2 버킷 사용: {{name}}',
  'r2.error': 'R2 버킷 생성 실패',

  // Keys
  'keys.generating': '암호화 키 생성 중...',
  'keys.generated': '키 생성됨 ({{path}})',
  'keys.existing': '"{{env}}" 환경의 키가 이미 존재합니다',
  'keys.existingWarning': '기존 키가 덮어쓰기됩니다.',
  'keys.replaced': '환경 이름을 사용할 수 있음을 확인한 후 기존 키를 교체했습니다.',
  'keys.error': '키 생성 실패',
  'keys.regeneratePrompt': '키를 재생성하시겠습니까?',
  'keys.regenerateWarning': '기존의 모든 토큰이 무효화됩니다!',

  // Config
  'config.saving': '구성 저장 중...',
  'config.saved': '구성이 {{path}}에 저장됨',
  'config.error': '구성 저장 실패',
  'config.path': '구성 경로',
  'config.summary': '구성 요약',
  'config.infrastructure': '인프라:',
  'config.environment': '환경:',
  'config.workerPrefix': 'Worker 접두사:',
  'config.profile': '프로필:',
  'config.tenantIssuer': '테넌트 & 발급자:',
  'config.mode': '모드:',
  'config.multiTenant': '멀티 테넌트',
  'config.singleTenant': '단일 테넌트',
  'config.baseDomain': '기본 도메인:',
  'config.issuerFormat': '발급자 형식:',
  'config.issuerUrl': '발급자 URL:',
  'config.defaultTenant': '기본 테넌트:',
  'config.displayName': '표시 이름:',
  'config.publicUrls': '공개 URL:',
  'config.apiRouter': 'API 라우터:',
  'config.loginUi': '로그인 UI:',
  'config.adminUi': '관리자 UI:',
  'config.components': '컴포넌트:',
  'config.featureFlags': '기능 플래그:',
  'config.emailSettings': '이메일:',
  'config.oidcSettings': 'OIDC 설정:',
  'config.accessTtl': '액세스 TTL:',
  'config.refreshTtl': '리프레시 TTL:',
  'config.authCodeTtl': '인증 코드 TTL:',
  'config.pkceRequired': 'PKCE 필수:',
  'config.sharding': '샤딩:',
  'config.authCodeShards': '인증 코드:',
  'config.refreshTokenShards': '리프레시 토큰:',
  'config.database': '데이터베이스:',
  'config.coreDb': 'Core DB:',
  'config.piiDb': 'PII DB:',
  'config.enabled': '활성화됨',
  'config.disabled': '비활성화됨',
  'config.standard': '(표준)',
  'config.notConfigured': '구성되지 않음 (나중에 구성)',
  'config.yes': '예',
  'config.no': '아니오',
  'config.shards': '샤드',
  'config.sec': '초',
  'config.automatic': '자동',
  'config.d1Routing': 'D1 라우팅:',
  'config.placement': '배치:',
  'config.provisioning': '프로비저닝:',
  'config.uiEnvNoApi': 'API URL을 설정하면 ui.env가 생성됩니다.',
  'config.wranglerConfigsSaved': 'wrangler.toml 마스터 설정 {{count}}개를 저장했습니다',
  'config.wranglerConfigsPartial': '일부 wrangler 설정을 저장하지 못했습니다',
  'config.wranglerConfigsSyncing': 'wrangler 설정을 패키지에 동기화하는 중...',
  'config.wranglerConfigsSynced': 'wrangler 설정을 {{count}}개 컴포넌트에 동기화했습니다',
  'config.wranglerConfigsSyncFailed': 'wrangler 설정 동기화에 실패했습니다',

  // Deploy
  'deploy.prompt': '이 구성으로 설정을 시작하시겠습니까?',
  'deploy.starting': '설정 실행 중...',
  'deploy.building': '패키지 빌드 중...',
  'deploy.deploying': 'Cloudflare에 배포 중...',
  'deploy.success': '설정 완료!',
  'deploy.error': '배포 실패',
  'deploy.skipped': '배포 건너뜀',
  'deploy.component': '{{component}} 배포 중...',
  'deploy.uploadingSecrets': '시크릿 업로드 중...',
  'deploy.secretsUploaded': '시크릿 업로드됨',
  'deploy.runningMigrations': '데이터베이스 마이그레이션 실행 중...',
  'deploy.migrationsComplete': '마이그레이션 완료',
  'deploy.deployingWorker': '{{name}} worker 배포 중...',
  'deploy.workerDeployed': 'Worker 배포됨: {{name}}',
  'deploy.deployingUI': 'UI 배포 중...',
  'deploy.uiDeployed': 'UI 배포됨',
  'deploy.creatingResources': 'Cloudflare 리소스 생성 중...',
  'deploy.resourcesFailed': '리소스 생성 실패',
  'deploy.continueWithout': '프로비저닝 없이 계속하시겠습니까? (리소스를 수동으로 생성해야 합니다)',
  'deploy.emailSecretsSaved': '이메일 시크릿이 {{path}}에 저장됨',
  'deploy.confirmStart': '배포를 시작하시겠습니까?',
  'deploy.confirmDryRun': 'dry-run 모드로 배포를 실행하시겠습니까?',
  'deploy.cancelled': '배포가 취소되었습니다.',
  'deploy.wranglerChanged': '이러한 변경 사항을 어떻게 처리하시겠습니까?',
  'deploy.wranglerKeep': '📝 수동 변경 유지 (현재 상태로 배포)',
  'deploy.wranglerBackup': '💾 백업 후 마스터로 덮어쓰기',
  'deploy.wranglerOverwrite': '⚠️  마스터로 덮어쓰기 (변경 사항 손실)',
  'deploy.initialProvisioningFailed':
    'Cloudflare 프로비저닝이 완료되지 않았습니다. 환경 잠금은 생성되지 않았으며, init을 다시 실행하면 안전하게 재개할 수 있습니다.',

  // Email provider
  'email.title': '이메일 제공자',
  'email.description': '매직 링크 및 인증 코드를 위한 이메일 발송을 구성합니다.',
  'email.prompt': '지금 이메일 제공자를 구성하시겠습니까?',
  'email.resendOption': 'Resend',
  'email.resendDesc': '개발자를 위한 현대적인 이메일 API',
  'email.sesOption': 'AWS SES',
  'email.sesDesc': 'Amazon Simple Email Service',
  'email.smtpOption': 'SMTP',
  'email.smtpDesc': '일반 SMTP 서버',
  'email.skipOption': '없음 (나중에 구성)',
  'email.skipDesc': '이메일 구성 건너뛰기',
  'email.apiKeyPrompt': 'Resend API 키',
  'email.apiKeyHint': 'API 키는 https://resend.com/api-keys 에서 받으세요',
  'email.domainHint': '도메인 설정: https://resend.com/domains',
  'email.apiKeyRequired': 'API 키가 필요합니다',
  'email.apiKeyWarning': '경고: Resend API 키는 일반적으로 "re_"로 시작합니다',
  'email.fromAddressPrompt': '발신 이메일 주소',
  'email.fromAddressValidation': '유효한 이메일 주소를 입력하세요',
  'email.fromNamePrompt': '발신자 표시 이름 (선택 사항)',
  'email.domainVerificationRequired': '자체 도메인에서 발송하려면 도메인 인증이 필요합니다.',
  'email.seeDocumentation': '참조: https://resend.com/docs/dashboard/domains/introduction',
  'email.provider': '제공자:',
  'email.fromAddress': '발신 주소:',
  'email.fromName': '발신자 이름:',

  // SMS provider
  'sms.prompt': 'SMS 제공자를 구성하시겠습니까?',
  'sms.twilioOption': 'Twilio',
  'sms.twilioDesc': 'Twilio를 통한 SMS',
  'sms.skipOption': '없음 (나중에 구성)',
  'sms.skipDesc': 'SMS 구성 건너뛰기',
  'sms.accountSidPrompt': 'Twilio Account SID',
  'sms.authTokenPrompt': 'Twilio Auth Token',
  'sms.fromNumberPrompt': '발신 전화번호',

  // Social providers
  'social.prompt': '소셜 로그인 제공자를 구성하시겠습니까?',
  'social.googleOption': 'Google',
  'social.googleDesc': 'Google로 로그인',
  'social.githubOption': 'GitHub',
  'social.githubDesc': 'GitHub로 로그인',
  'social.appleOption': 'Apple',
  'social.appleDesc': 'Apple로 로그인',
  'social.microsoftOption': 'Microsoft',
  'social.microsoftDesc': 'Microsoft로 로그인',
  'social.skipOption': '없음 (나중에 구성)',
  'social.skipDesc': '소셜 로그인 구성 건너뛰기',
  'social.clientIdPrompt': '클라이언트 ID',
  'social.clientSecretPrompt': '클라이언트 시크릿',

  // Cloudflare API Token
  'cf.apiTokenPrompt': 'Cloudflare API 토큰 입력',
  'cf.apiTokenValidation': '유효한 API 토큰을 입력하세요',
  'cf.apiTokenCreationMethod': 'API 토큰을 어떻게 생성하시겠습니까?',
  'cf.apiTokenCreateFromLink': '미리 설정된 링크에서 생성(권장)',
  'cf.apiTokenCreateFromLinkDesc': '필요한 권한과 Zone이 선택된 상태로 Cloudflare를 엽니다',
  'cf.apiTokenCreateManually': '수동으로 생성',
  'cf.apiTokenCreateManuallyDesc': '필요한 권한을 확인하고 토큰을 직접 설정합니다',
  'cf.apiTokenTemplateUrl': 'Cloudflare 토큰 생성 URL:',
  'cf.apiTokenTemplateOpenPrompt': 'Enter를 눌러 브라우저에서 Cloudflare 열기',
  'cf.apiTokenTemplateOpened': 'Cloudflare 토큰 생성 페이지를 열었습니다',
  'cf.apiTokenTemplateOpenFailed': '브라우저를 열 수 없습니다. 아래 URL을 직접 여세요.',
  'cf.apiTokenManualTitle': '다음 설정으로 사용자 API 토큰을 생성하세요:',
  'cf.apiTokenManualType': 'Global API Key가 아닌 API Token을 사용하세요.',
  'cf.apiTokenManualPermission': '권한: Zone > SSL and Certificates > Edit',
  'cf.apiTokenManualResource': 'Zone 리소스: Include > Specific zone > {{zone}}',
  'cf.apiTokenManualLeastPrivilege': '관련 없는 권한이나 Zone을 추가하지 마세요.',
  'cf.apiTokenSecretOnce': '토큰 비밀값은 한 번만 표시됩니다. Cloudflare를 나가기 전에 복사하세요.',
  'cf.apiTokenSelectedZone': '이 환경에서 사용하는 Zone',

  // Tenant configuration
  'tenant.title': '테넌트 모드',
  'tenant.multiTenantPrompt':
    '멀티 테넌트 모드를 활성화하시겠습니까? (서브도메인 기반 테넌트 격리)',
  'tenant.multiTenantTitle': '멀티 테넌트 URL 구성',
  'tenant.multiTenantNote1': '멀티 테넌트 모드에서는:',
  'tenant.multiTenantNote2': '각 테넌트에 서브도메인이 있습니다: https://{tenant}.{base-domain}',
  'tenant.multiTenantNote3': '기본 도메인은 라우터 Worker를 가리킵니다',
  'tenant.multiTenantNote4': '발급자 URL은 Host 헤더에서 동적으로 생성됩니다',
  'tenant.baseDomainPrompt': '기본 도메인 (예: authrim.com)',
  'tenant.baseDomainRequired': '멀티 테넌트 모드에는 기본 도메인이 필요합니다',
  'tenant.baseDomainValidation': '유효한 도메인을 입력하세요 (예: authrim.com)',
  'tenant.issuerFormat': '발급자 URL 형식: https://{tenant}.{{domain}}',
  'tenant.issuerExample': '예시: https://acme.{{domain}}',
  'tenant.defaultTenantPrompt': '기본 테넌트 이름 (식별자)',
  'tenant.defaultTenantValidation': '소문자 영숫자와 하이픈만 허용됩니다',
  'tenant.displayNamePrompt': '기본 테넌트 표시 이름',
  'tenant.domainSetupHint': '비워 두면 단일 테넌트 모드에서 workers.dev를 사용합니다.',
  'tenant.customDomainExamples': '사용자 정의 도메인을 사용하는 경우:',
  'tenant.nakedDomainExample': 'https://example.com (테넌트 하위 도메인 없는 issuer)',
  'tenant.subdomainExample': 'https://acme.example.com (테넌트 하위 도메인이 있는 issuer)',
  'tenant.idRules':
    '테넌트 ID는 1~63자이며 소문자로 시작하고 소문자, 숫자, 하이픈만 포함해야 합니다.',
  'tenant.randomIdHint':
    '무작위 테넌트 ID를 사용하면 issuer URL에 고객명이나 회사명이 노출되지 않습니다.',
  'tenant.randomIdPrompt': '무작위 테넌트 ID를 생성하시겠습니까? ({{id}})',
  'tenant.initialDisplayName': '초기 테넌트',
  'tenant.nakedDomainPrompt': '기본 테넌트의 issuer로 기본 도메인을 사용하시겠습니까?',
  'tenant.primaryTenantPrompt': '기본 도메인용 기본 테넌트 ID (비워 두면 초기 테넌트 사용)',
  'tenant.singleTenantTitle': '단일 테넌트 URL 구성',
  'tenant.singleTenantNote1': '단일 테넌트 모드에서는:',
  'tenant.singleTenantNote2': '발급자 URL = API 사용자 정의 도메인 (또는 workers.dev 폴백)',
  'tenant.singleTenantNote3': '모든 클라이언트가 동일한 발급자를 공유합니다',
  'tenant.organizationName': '조직 이름 (표시 이름)',
  'tenant.uiDomainTitle': 'UI 도메인 구성',
  'tenant.customUiDomainPrompt': '사용자 정의 UI 도메인을 구성하시겠습니까?',
  'tenant.loginUiDomain': '로그인 UI 도메인 (예: login.example.com)',
  'tenant.adminUiDomain': '관리자 UI 도메인 (예: admin.example.com)',

  // User ID format
  'userId.title': '사용자 ID 형식',
  'userId.prompt': '사용자 ID 형식을 선택하세요',
  'userId.nanoid': 'NanoID (권장)',
  'userId.nanoidDesc': 'URL 안전한 21자 ID, 컴팩트하고 안전함',
  'userId.uuid': 'UUID v4',
  'userId.uuidDesc': '하이픈이 있는 표준 36자 UUID',
  'userId.note': '참고: 이 설정은 사용자 생성 후 변경할 수 없습니다.',
  'userId.selected': '사용자 ID 형식: {{format}}',

  // Standard components
  'components.title': '표준 컴포넌트',
  'components.note': 'SAML, Device Flow/CIBA, VC, 소셜 로그인, 정책 엔진은 기본으로 설치됩니다',
  'components.samlPrompt': 'SAML 지원을 활성화하시겠습니까?',
  'components.vcPrompt': '검증 가능한 자격 증명(VC)을 활성화하시겠습니까?',
  'components.saml': 'SAML:',
  'components.vc': 'VC:',
  'components.socialLogin': '소셜 로그인:',
  'components.policyEngine': '정책 엔진:',

  // Feature flags
  'features.title': '기능 플래그',
  'features.queuePrompt': 'Cloudflare Queues를 활성화하시겠습니까? (감사 로그용)',
  'features.r2Prompt': 'Cloudflare R2 객체 스토리지를 활성화하시겠습니까?',
  'features.queue': '큐:',
  'features.r2': 'R2:',

  // OIDC settings
  'oidc.configurePrompt': 'OIDC 설정을 구성하시겠습니까? (토큰 TTL 등)',
  'oidc.title': 'OIDC 설정',
  'oidc.accessTokenTtl': '액세스 토큰 TTL (초)',
  'oidc.refreshTokenTtl': '리프레시 토큰 TTL (초)',
  'oidc.authCodeTtl': '인증 코드 TTL (초)',
  'oidc.pkceRequired': 'PKCE 필수?',
  'oidc.positiveInteger': '양의 정수를 입력하세요',

  // Sharding settings
  'sharding.configurePrompt': '샤딩을 구성하시겠습니까? (고부하 환경용)',
  'sharding.title': '샤딩 설정',
  'sharding.note': '참고: 샤드 수는 2의 거듭제곱을 권장합니다 (4, 8, 16, 32, 64, 128)',
  'sharding.authCodeShards': '인증 코드 샤드 수',
  'sharding.refreshTokenShards': '리프레시 토큰 샤드 수',

  // Infrastructure
  'infra.title': '인프라 (자동 생성)',
  'infra.workersNote': '다음 Workers가 배포됩니다:',
  'infra.router': '라우터:',
  'infra.auth': '인증:',
  'infra.token': '토큰:',
  'infra.management': '관리:',
  'infra.otherWorkers': '... 및 기타 지원 workers',
  'infra.defaultEndpoints': '기본 엔드포인트 (사용자 정의 도메인 없이):',
  'infra.api': 'API:',
  'infra.ui': 'UI:',
  'infra.workersToDeploy': '배포할 Workers: {{workers}}',
  'infra.defaultApi': '기본 API: {{url}}',

  // Completion
  'complete.title': '설정 완료!',
  'complete.summary': 'Authrim OIDC 제공자가 배포되었습니다.',
  'complete.issuerUrl': '발급자 URL: {{url}}',
  'complete.adminUrl': '관리자 패널: {{url}}',
  'complete.uiUrl': '로그인 UI: {{url}}',
  'complete.nextSteps': '다음 단계:',
  'complete.nextStep1': '1. 발급자 URL을 방문하여 배포 확인',
  'complete.nextStep2': '2. 관리자 패널에서 OAuth 클라이언트 구성',
  'complete.nextStep3': '3. 필요시 사용자 정의 도메인 설정',
  'complete.warning': '키를 안전하게 보관하고 백업하세요!',
  'complete.success': '설정이 성공적으로 완료되었습니다!',
  'complete.urls': 'URL:',
  'complete.configLocation': '구성:',
  'complete.keysLocation': '키:',
  'complete.createdResources': '생성된 리소스:',
  'complete.generatedFiles': '생성된 파일:',
  'complete.automaticStep1': '1. 스키마를 적용하고 전체 릴리스를 배포합니다:',
  'complete.automaticStep2': '2. 요청되면 일회용 Cloudflare 부트스트랩 토큰을 생성하여 입력합니다.',
  'complete.automaticStep2Detail':
    'Setup이 분할된 하위 토큰을 Control에 직접 등록하고 부트스트랩 토큰을 폐기합니다.',
  'complete.manualStep1': '1. 현재 Wrangler OAuth 로그인으로 스키마를 적용하고 배포합니다:',
  'complete.manualStep2': '2. Setup으로 Admin이 요청한 대기 중인 프로비저닝 작업을 실행합니다.',
  'complete.manualStep2Detail':
    '자동 프로비저닝은 꺼져 있으며 Cloudflare API 토큰은 Control에 저장되지 않습니다.',

  // Resource provisioning
  'resource.provisioning': '{{resource}} 프로비저닝 중...',
  'resource.provisioned': '{{resource}} 프로비저닝 성공',
  'resource.failed': '{{resource}} 프로비저닝 실패',
  'resource.skipped': '{{resource}} 건너뜀',

  // Manage environments
  'manage.title': '기존 환경',
  'manage.loading': '로딩 중...',
  'manage.detecting': '환경 감지 중...',
  'manage.detected': '감지된 환경:',
  'manage.noEnvs': 'Authrim 환경을 찾을 수 없습니다.',
  'manage.selectAction': '작업 선택',
  'manage.viewDetails': '세부 정보 보기',
  'manage.viewDetailsDesc': '상세 리소스 정보 표시',
  'manage.deleteEnv': '환경 삭제',
  'manage.deleteEnvDesc': '환경 및 리소스 제거',
  'manage.backToMenu': '메인 메뉴로 돌아가기',
  'manage.backToMenuDesc': '메인 메뉴로 돌아가기',
  'manage.selectEnv': '환경 선택',
  'manage.back': '뒤로',
  'manage.continueManaging': '환경 관리를 계속하시겠습니까?',

  // Load config
  'loadConfig.title': '기존 구성 로드',
  'loadConfig.found': '{{count}}개의 구성을 찾았습니다:',
  'loadConfig.new': '(신규)',
  'loadConfig.legacy': '(레거시)',
  'loadConfig.legacyDetected': '레거시 구조 감지됨',
  'loadConfig.legacyFiles': '레거시 파일:',
  'loadConfig.newBenefits': '새 구조의 장점:',
  'loadConfig.benefit1': '환경 이식성 (zip .authrim/prod/)',
  'loadConfig.benefit2': '환경별 버전 추적',
  'loadConfig.benefit3': '더 깔끔한 프로젝트 구조',
  'loadConfig.migratePrompt': '새 구조로 마이그레이션하시겠습니까?',
  'loadConfig.migrateOption': '새 구조로 마이그레이션 (.authrim/{env}/)',
  'loadConfig.continueOption': '레거시 구조로 계속',
  'loadConfig.migrationComplete': '마이그레이션이 성공적으로 완료되었습니다!',
  'loadConfig.validationPassed': '유효성 검사 통과',
  'loadConfig.validationIssues': '유효성 검사 문제:',
  'loadConfig.newLocation': '새 구성 위치:',
  'loadConfig.migrationFailed': '마이그레이션 실패:',
  'loadConfig.continuingLegacy': '레거시 구조로 계속 진행 중...',
  'loadConfig.loadThis': '이 구성 로드',
  'loadConfig.specifyOther': '다른 파일 지정',
  'loadConfig.noConfigFound': '현재 디렉토리에서 구성을 찾을 수 없습니다.',
  'loadConfig.tip': '팁: 구성 파일을 다음과 같이 지정할 수 있습니다:',
  'loadConfig.specifyPath': '파일 경로 지정',
  'loadConfig.enterPath': '구성 파일 경로 입력',
  'loadConfig.pathRequired': '경로를 입력하세요',
  'loadConfig.fileNotFound': '파일을 찾을 수 없습니다: {{path}}',
  'loadConfig.selectConfig': '로드할 구성 선택',

  // Common
  'common.yes': '예',
  'common.no': '아니오',
  'common.example': '예',
  'common.comingSoon': '출시 예정',
  'common.continue': '계속',
  'common.cancel': '취소',
  'common.skip': '건너뛰기',
  'common.back': '뒤로',
  'common.confirm': '확인',
  'common.error': '오류',
  'common.warning': '경고',
  'common.success': '성공',
  'common.info': '정보',
  'common.loading': '로딩 중...',
  'common.saving': '저장 중...',
  'common.processing': '처리 중...',
  'common.done': '완료',
  'common.required': '필수',
  'common.optional': '선택 사항',

  // Errors
  'error.generic': '오류가 발생했습니다',
  'error.network': '네트워크 오류',
  'error.timeout': '요청 시간 초과',
  'error.invalidInput': '잘못된 입력',
  'error.fileNotFound': '파일을 찾을 수 없습니다',
  'error.permissionDenied': '권한이 거부되었습니다',
  'error.configNotFound': '구성을 찾을 수 없습니다',
  'error.configInvalid': '잘못된 구성',
  'error.deployFailed': '배포 실패',
  'error.resourceCreationFailed': '리소스 생성 실패',

  // Validation
  'validation.required': '이 필드는 필수입니다',
  'validation.invalidFormat': '잘못된 형식',
  'validation.tooShort': '너무 짧습니다',
  'validation.tooLong': '너무 깁니다',
  'validation.invalidDomain': '잘못된 도메인',
  'validation.invalidEmail': '잘못된 이메일 주소',
  'validation.invalidUrl': '잘못된 URL',

  // Delete command
  'delete.title': '환경 삭제',
  'delete.prompt': '삭제할 리소스 선택',
  'delete.confirm': '"{{env}}"를 삭제하시겠습니까?',
  'delete.confirmPermanent':
    '⚠️  "{{env}}"의 모든 리소스가 영구적으로 삭제됩니다. 계속하시겠습니까?',
  'delete.deleting': '{{resource}} 삭제 중...',
  'delete.deleted': '{{resource}} 삭제됨',
  'delete.error': '{{resource}} 삭제 실패',
  'delete.cancelled': '삭제가 취소되었습니다',
  'delete.noEnvFound': '환경을 찾을 수 없습니다',
  'delete.selectEnv': '삭제할 환경 선택',
  'delete.workers': 'Workers',
  'delete.databases': 'D1 데이터베이스',
  'delete.kvNamespaces': 'KV 네임스페이스',
  'delete.queues': '큐',
  'delete.r2Buckets': 'R2 버킷',
  'delete.pages': 'Pages 프로젝트',
  'delete.partialSuccess': '선택한 리소스를 삭제하고 나머지 환경 상태는 유지했습니다',
  'delete.inventoryUnavailable':
    'Cloudflare 리소스 목록을 확인할 수 없어 삭제를 시작하지 않았습니다',

  // Info command
  'info.title': '환경 정보',
  'info.loading': '환경 정보 로딩 중...',
  'info.noResources': '리소스를 찾을 수 없습니다',
  'info.environment': '환경',
  'info.issuer': '발급자',
  'info.workers': 'Workers',
  'info.databases': '데이터베이스',
  'info.kvNamespaces': 'KV 네임스페이스',
  'info.queues': '큐',
  'info.r2Buckets': 'R2 버킷',
  'info.status': '상태',
  'info.deployed': '배포됨',
  'info.notDeployed': '배포되지 않음',

  // Config command
  'configCmd.title': '구성',
  'configCmd.showing': '구성 표시',
  'configCmd.validating': '구성 유효성 검사 중...',
  'configCmd.valid': '구성이 유효합니다',
  'configCmd.invalid': '구성이 유효하지 않습니다',
  'configCmd.notFound': '구성을 찾을 수 없습니다',
  'configCmd.error': '구성 읽기 오류',

  // Migrate command
  'migrate.title': '새 구조로 마이그레이션',
  'migrate.checking': '마이그레이션 상태 확인 중...',
  'migrate.noLegacyFound': '레거시 구조를 찾을 수 없습니다',
  'migrate.legacyFound': '레거시 구조 감지됨',
  'migrate.prompt': '새 구조로 마이그레이션하시겠습니까?',
  'migrate.migrating': '마이그레이션 중...',
  'migrate.success': '마이그레이션 성공',
  'migrate.cancelled': '마이그레이션이 취소되었습니다.',
  'migrate.error': '마이그레이션 실패',
  'migrate.dryRun': 'Dry run - 변경 사항 없음',
  'migrate.backup': '백업 생성 중...',
  'migrate.backupCreated': '백업이 {{path}}에 생성됨',

  // Security configuration
  'security.title': '보안 설정',
  'security.description':
    '데이터 보호 설정을 구성합니다. 초기 데이터 저장 후에는 변경할 수 없습니다.',
  'security.piiEncryption': 'PII 암호화',
  'security.piiEncryptionEnabled': '애플리케이션 레벨 암호화 (권장)',
  'security.piiEncryptionEnabledDesc': '애플리케이션 레벨에서 PII 데이터 암호화 (D1에 권장)',
  'security.piiEncryptionDisabled': '데이터베이스 레벨 암호화만',
  'security.piiEncryptionDisabledDesc': '관리형 DB 암호화에 의존 (Aurora 등)',
  'security.domainHash': '이메일 도메인 해싱',
  'security.domainHashEnabled': '도메인 해싱 활성화 (권장)',
  'security.domainHashEnabledDesc': '분석에서 개인정보 보호를 위해 이메일 도메인 해싱',
  'security.domainHashDisabled': '도메인을 평문으로 저장',
  'security.domainHashDisabledDesc': '이메일 도메인을 해싱 없이 저장',
  'security.warning': '⚠️ 이 설정은 데이터 저장 후 변경할 수 없습니다',

  // Manage command
  'manage.commandTitle': 'Authrim 환경 관리자',

  // Web UI specific
  'web.title': 'Authrim 설정',
  'web.subtitle': 'Cloudflare Workers 기반 OIDC 제공자',
  'web.loading': '로딩 중...',
  'web.error': '오류가 발생했습니다',
  'web.retry': '재시도',
  'web.languageSelector': '언어',
  'web.darkMode': '다크',
  'web.lightMode': '라이트',
  'web.systemMode': '시스템',

  // Web UI cloud platform selection
  'web.platform.title': '구축할 클라우드 선택',
  'web.platform.description': 'Authrim을 구축할 클라우드를 선택하세요.',
  'web.platform.cloudflareAction': 'Cloudflare에 구축',
  'web.platform.cloudflareDescription': 'Cloudflare Workers에 Authrim을 설정합니다.',
  'web.platform.awsAction': 'AWS에 구축',
  'web.platform.development': '개발 중',
  'web.platform.awsScope': '현재 SAML DR만 지원',
  'web.platform.choose': '선택',
  'web.platform.back': '클라우드 선택으로 돌아가기',
  'web.platform.awsTitle': 'AWS에서 SAML DR 준비',
  'web.platform.awsDescription': 'Cloudflare 장애에 대비해 SAML IdP 복구 환경을 준비합니다.',
  'web.platform.awsGuide':
    '현재 AWS 설정 명령으로 사전 확인과 배포 계획 작성을 진행할 수 있습니다. 브라우저에서의 구축 기능은 개발 중입니다.',
  'web.platform.awsPrerequisites': 'AWS 계정, 리전, 전용 역할로 로그인할 프로필을 준비하세요.',
  'web.platform.awsCommand': '사전 확인 명령',
  'web.platform.awsCommandNote': '계정 ID와 프로필 이름을 사용 중인 AWS 설정으로 바꾸세요.',
  'web.platform.targetPending': '선택 안 됨',
  'web.platform.chooseCloudflare': 'Cloudflare 설정으로 이동',

  // Web UI Prerequisites
  'web.prereq.title': '준비',
  'web.prereq.checking': '확인 중...',
  'web.prereq.checkingRequirements': '시스템 요구사항 확인 중...',
  'web.prereq.ready': '준비됨',
  'web.prereq.wranglerInstalled': 'Wrangler 설치됨',
  'web.prereq.workersPlanPaid': 'Workers 유료 요금제: 예',
  'web.prereq.workersPlanFree': 'Workers 유료 요금제: 아니요 (무료 요금제)',
  'web.prereq.loggedInAs': '{{email}}로 로그인됨',

  // Web UI Top Menu
  'web.menu.title': '시작하기',
  'web.menu.subtitle': '계속하려면 옵션을 선택하세요:',
  'web.menu.newSetup': '새 설정',
  'web.menu.newSetupDesc': '새 Authrim 배포를 처음부터 생성',
  'web.menu.loadConfig': '구성 로드',
  'web.menu.loadConfigDesc': '기존 구성을 사용하여 재개 또는 재배포',
  'web.menu.manageEnv': '환경 관리',
  'web.menu.manageEnvDesc': '기존 환경 조회, 검사 또는 삭제',

  // Web UI Setup Mode
  'web.mode.title': '설정 모드',
  'web.mode.subtitle': 'Authrim 설정 방법을 선택하세요:',
  'web.mode.quick': '빠른 설정',
  'web.mode.quickDesc': '약 5분 안에 시작',
  'web.mode.quickEnv': '환경 선택',
  'web.mode.quickDomain': '선택적 사용자 정의 도메인',
  'web.mode.quickDefault': '기본 컴포넌트',
  'web.mode.recommended': '권장',
  'web.mode.custom': '사용자 정의 설정',
  'web.mode.customDesc': '구성에 대한 완전한 제어',
  'web.mode.customComp': '컴포넌트 선택',
  'web.mode.customUrl': 'URL 구성',
  'web.mode.customAdvanced': '고급 설정',

  // Web UI Load Config
  'web.loadConfig.title': '구성 로드',
  'web.loadConfig.subtitle': 'authrim-config.json 파일을 선택하세요:',
  'web.loadConfig.chooseFile': '파일 선택',
  'web.loadConfig.preview': '구성 미리보기',
  'web.loadConfig.validationFailed': '구성 유효성 검사 실패',
  'web.loadConfig.valid': '구성이 유효합니다',
  'web.loadConfig.loadContinue': '로드 및 계속',

  // Web UI Configuration
  'web.config.title': '구성',
  'web.config.components': '컴포넌트',
  'web.config.apiRequired': 'API (필수)',
  'web.config.apiDesc':
    'OIDC 제공자 엔드포인트: authorize, token, userinfo, discovery, management API.',
  'web.config.saml': 'SAML IdP',
  'web.config.deviceFlow': 'Device Flow / CIBA',
  'web.config.vcSdJwt': 'VC SD-JWT',
  'web.config.loginUi': '로그인 UI',
  'web.config.loginUiDesc': 'Cloudflare Workers에 배포되는 사전 구축된 인증 UI.',
  'web.config.adminUi': '관리자 UI',
  'web.config.adminUiDesc': '사용자, 클라이언트 및 설정을 위한 관리 대시보드.',

  // Web UI URLs
  'web.url.title': 'URL 구성',
  'web.url.apiDomain': 'API 도메인',
  'web.url.apiDomainHint': 'workers.dev 서브도메인을 사용하려면 비워두세요',
  'web.url.loginDomain': '로그인 UI 도메인',
  'web.url.loginDomainHint': 'workers.dev 서브도메인을 사용하려면 비워두세요',
  'web.url.adminDomain': '관리자 UI 도메인',
  'web.url.adminDomainHint': 'workers.dev 서브도메인을 사용하려면 비워두세요',

  // Web UI Database
  'web.db.title': '데이터베이스 구성',
  'web.db.coreTitle': 'Core 데이터베이스',
  'web.db.coreSubtitle': '(비PII)',
  'web.db.coreDesc': '클라이언트, 인증 코드, 토큰, 세션을 저장합니다. 전역 복제 가능.',
  'web.db.piiTitle': 'PII 데이터베이스',
  'web.db.piiSubtitle': '(개인 식별 정보)',
  'web.db.piiDesc':
    '사용자 프로필, 자격 증명, PII를 저장합니다. 컴플라이언스를 위해 단일 관할권에 있어야 합니다.',
  'web.db.name': '이름',
  'web.db.region': '지역',
  'web.db.regionAuto': '자동 (가장 가까운 지역)',
  'web.db.controlPlaneTitle': 'D1 Control Plane',
  'web.db.controlPlaneDesc':
    'Control Plane과 초기 tenant shard를 구성하며 이후 용량은 필요할 때 자동으로 생성됩니다.',
  'web.db.controlPlaneWorkerDesc':
    '이 기능은 Authrim이 tenant 데이터베이스를 관리하도록 합니다. 필요한 관리 리소스는 설정 중 생성됩니다.',
  'web.db.controlPlaneTenantPlacement':
    '초기 tenant는 자체 저장 위치로 시작합니다. tenant가 추가되면 각 tenant의 저장 위치를 선택할 수 있습니다.',
  'web.db.controlPlaneResolverNote':
    'Authrim이 데이터베이스 생성과 연결 경로를 자동으로 관리합니다.',
  'web.db.automaticProvisioningTitle': 'tenant 데이터베이스 자동 생성',
  'web.db.automaticProvisioningOn': '켜짐 (자동 생성)',
  'web.db.automaticProvisioningOnDesc':
    'tenant 또는 데이터가 증가하면 Authrim이 필요한 데이터베이스를 자동으로 생성합니다.',
  'web.db.automaticProvisioningTokenNote':
    '전용 Control Worker가 tenant 데이터베이스 생성에 필요한 제한된 권한의 Cloudflare API token을 저장하고 사용합니다.',
  'web.db.automaticProvisioningOff': '꺼짐 (Setup에서 생성)',
  'web.db.automaticProvisioningOffDesc':
    '데이터베이스를 자동으로 생성하지 않습니다. 필요할 때 Setup 도구에서 생성하세요.',
  'web.db.automaticProvisioningNote': '이 옵션을 꺼도 tenant별 데이터 분리는 유지됩니다.',
  'web.deploy.controlCredentialsTitle': 'Cloudflare 연결 정보',
  'web.deploy.bootstrapTokenTitle': '자동 설정용 임시 Cloudflare 토큰',
  'web.deploy.cloudflareLoginNote':
    'Cloudflare Dashboard 로그인은 Wrangler OAuth와 별개이며 다시 로그인을 요청할 수 있습니다.',
  'web.deploy.createBootstrapToken': '일회용 Cloudflare 토큰 생성',
  'web.deploy.bootstrapTokenLabel': '임시 Cloudflare 토큰',
  'web.deploy.bootstrapTokenPlaceholder': '임시 Cloudflare 토큰 입력',
  'web.deploy.bootstrapTokenHelp': '이 토큰은 한 번 사용되며 필요한 토큰을 등록한 후 폐기됩니다.',
  'web.deploy.bootstrapTokenDescription':
    '이 임시 토큰은 Authrim이 테넌트 데이터베이스를 자동으로 만들 수 있도록 합니다. 계정 소유 토큰에는 Account API Tokens: Write/Edit, 사용자 소유 토큰에는 API Tokens: Write/Edit 권한이 필요합니다. Setup은 필요에 따라 D1, Workers, KV, R2용 범위 제한 API 토큰을 만들고 Control Worker에 등록한 뒤 임시 토큰을 폐기합니다.',
  'web.deploy.manualDnsSectionTitle': 'DNS 설정',
  'web.deploy.bootstrapTokenCreateStatus':
    'Cloudflare Dashboard에서 End Date를 {{endDate}}(UTC)로 설정하고 임시 토큰을 만든 후 아래에 입력하세요.',
  'web.deploy.bootstrapPopupBlocked':
    '브라우저가 새 탭을 차단했습니다. 팝업을 허용하고 버튼을 다시 선택하세요.',
  'web.deploy.bootstrapTokenRequired': '배포 전에 임시 Cloudflare 토큰을 생성하고 입력하세요.',
  'web.deploy.cfBootstrapNote':
    'Setup이 cf 로그인을 통해 이 일회용 토큰을 발급하고, 완료되면 폐기합니다.',
  'web.deploy.cfBootstrapFailed':
    'Setup이 cf를 통해 일회용 토큰을 발급하지 못했습니다. Cloudflare 대시보드에서 직접 만들어 여기에 붙여넣어 주세요.',
  'web.envDetail.automaticProvisioningTitle': '자동 프로비저닝',
  'web.envDetail.automaticProvisioningChecking': '확인 중...',
  'web.envDetail.automaticProvisioningUnavailable': '사용할 수 없음',
  'web.envDetail.createOneTimeCloudflareToken': '일회용 Cloudflare 토큰 생성',
  'web.envDetail.oneTimeBootstrapTokenPlaceholder': '일회용 bootstrap 토큰',
  'web.envDetail.enableAutomaticProvisioning': '활성화',
  'web.envDetail.enterOneTimeTokenThenEnable':
    'End Date를 {{endDate}}(UTC)로 설정하고 일회용 토큰을 만들어 입력한 후 활성화를 선택하세요.',
  'web.envDetail.bootstrapPopupBlocked': '브라우저가 Cloudflare Dashboard 탭을 차단했습니다.',
  'web.envDetail.enterOneTimeTokenFirst': '먼저 일회용 Cloudflare 토큰을 입력하세요.',
  'web.envDetail.preparingControlAuthority': 'Control 프로비저닝 권한을 준비하는 중...',
  'web.envDetail.deployingControlWorker': 'Control Worker 구성을 배포하는 중...',
  'web.envDetail.registeringScopedCredentials': '범위 제한 자격 증명을 등록하는 중...',
  'web.envDetail.automaticProvisioningOn': '켜짐',
  'web.envDetail.automaticProvisioningOff': '꺼짐',
  'web.envDetail.automaticProvisioningCredentialsRegistered':
    '범위 제한 Control Worker 자격 증명이 등록되었습니다.',
  'web.envDetail.automaticProvisioningBlocked': '자동 프로비저닝이 차단되었습니다.',
  'web.envDetail.automaticProvisioningMissing': '(누락: {{missing}})',
  'web.envDetail.automaticProvisioningRepairHint': '복구하려면 새 일회용 토큰을 입력하세요.',
  'web.envDetail.bootstrapRetainedForRetry':
    'Cloudflare에서 일시적인 오류가 발생했습니다. Bootstrap token은 계속 활성 상태입니다. 같은 token을 다시 입력하고 활성화를 선택하여 재개하세요.',
  'web.envDetail.bootstrapNotSubmittedForRetry':
    'Bootstrap token을 제출하기 전에 Setup이 중지되었습니다. 입력란에 그대로 남아 있어 다시 시도할 수 있습니다.',
  'web.envDetail.revokeTokensBeforeRetry':
    '재시도 전에 Cloudflare Dashboard에서 표시된 Authrim bootstrap 및 하위 토큰을 폐기하세요.',
  'web.envDetail.bootstrapRevokedPendingReset':
    'Bootstrap 토큰은 폐기되었지만 대기 상태를 초기화하지 못했습니다.',
  'web.envDetail.bootstrapRevokedDisabled':
    'Bootstrap 토큰을 폐기하고 자동 프로비저닝을 꺼짐으로 되돌렸습니다.',

  // Web UI Email
  'web.email.title': '이메일 제공자',
  'web.email.subtitle': '비밀번호 재설정 및 인증 이메일을 위한 이메일 서비스 선택:',
  'web.email.none': '없음',
  'web.email.noneDesc': '이메일 기능 비활성화',
  'web.email.resend': 'Resend',
  'web.email.resendDesc': '개발자 친화적인 이메일 API',
  'web.email.sendgrid': 'SendGrid',
  'web.email.sendgridDesc': '확장 가능한 이메일 전송',
  'web.email.ses': 'Amazon SES',
  'web.email.sesDesc': 'AWS Simple Email Service',
  'web.email.resendConfig': 'Resend 구성',
  'web.email.apiKey': 'API 키',
  'web.email.apiKeyPlaceholder': 're_xxxxxxxx',
  'web.email.fromAddress': '발신 주소',
  'web.email.fromAddressPlaceholder': 'noreply@yourdomain.com',

  // Web UI Provision
  'web.provision.title': 'Cloudflare 리소스 생성',
  'web.provision.ready': '프로비저닝 준비됨',
  'web.provision.desc': '다음 리소스가 Cloudflare 계정에 생성됩니다:',
  'web.provision.createResources': '리소스 생성',
  'web.provision.saveConfig': '구성 저장',
  'web.provision.continueDeploy': '배포로 계속 →',

  // Web UI Deploy
  'web.deploy.title': '배포',
  'web.deploy.desc': 'Cloudflare에 workers와 UI 배포:',
  'web.deploy.startDeploy': '배포 시작',
  'web.deploy.deploying': '배포 중...',

  // Web UI Complete
  'web.complete.title': '설정 완료!',
  'web.complete.desc': 'Authrim 배포가 준비되었습니다.',
  'web.complete.issuerUrl': '발급자 URL',
  'web.complete.loginUrl': '로그인 URL',
  'web.complete.adminUrl': '관리자 URL',
  'web.complete.saveConfig': '구성 저장',
  'web.complete.backToMain': '메인으로 돌아가기',
  'web.config.saveToFileTitle': '구성을 파일로 저장',
  'web.complete.backToMainTitle': '메인 화면으로 돌아가기',
  'web.complete.canClose': '설정이 완료되었습니다. 이 창을 안전하게 닫을 수 있습니다.',
  'web.complete.adminAccountTitle': '관리자 계정 설정',
  'web.complete.adminAccountImportant': '중요',
  'web.complete.adminAccountDesc': '패스키 인증으로 첫 번째 관리자 계정을 등록하세요:',
  'web.complete.copy': '📋 복사',
  'web.complete.copied': '✓ 복사됨',
  'web.complete.openSetup': '🔑 설정 열기',
  'web.complete.urlWarning':
    '이 URL은 <strong>한 번만</strong> 사용할 수 있으며 <strong>{{date}}</strong>에 만료됩니다.',
  'web.complete.adminSetupUnavailable':
    '설정 URL을 사용할 수 없습니다. 나중에 관리 UI에서 관리자 액세스를 구성할 수 있습니다.',
  'web.complete.customDomainNote':
    'ℹ️ 커스텀 도메인: DNS 전파에 몇 분에서 몇 시간이 걸릴 수 있습니다. 위 URL에 아직 접근할 수 없는 경우 잠시 기다려 주세요.',

  // Web UI Environment Management
  'web.env.title': '환경',
  'web.env.loading': '환경 로딩 중...',
  'web.env.noEnvFound': '환경을 찾을 수 없습니다',
  'web.env.refresh': '새로고침',
  'web.env.adminSetup': '관리자 초기 설정',
  'web.env.adminSetupDesc': '관리자 계정 생성하려면 클릭',
  'web.env.openSetup': '설정 열기',
  'web.env.copyUrl': '복사',
  'web.env.deleteTitle': '환경 삭제',
  'web.env.deleteWarning': '선택한 다음 리소스를 삭제합니다:',
  'web.env.confirmDelete': '선택 항목 삭제',
  'web.env.cancel': '취소',

  // Web UI Common buttons
  'web.btn.back': '뒤로',
  'web.btn.continue': '계속',
  'web.btn.cancel': '취소',
  'web.btn.save': '저장',
  'web.btn.skip': '건너뛰기',

  // Web UI Save Modal
  'web.modal.saveTitle': '구성을 저장하시겠습니까?',
  'web.modal.saveDesc': '나중에 사용하기 위해 구성을 로컬 컴퓨터에 저장합니다.',
  'web.modal.skipSave': '건너뛰기',
  'web.modal.saveConfig': '구성 저장',

  // Web UI steps
  'web.step.environment': '환경',
  'web.step.region': '지역',
  'web.step.domain': '도메인',
  'web.step.email': '이메일',
  'web.step.sms': 'SMS',
  'web.step.social': '소셜',
  'web.step.advanced': '고급',
  'web.step.review': '검토',
  'web.step.deploy': '배포',

  // Web UI forms
  'web.form.submit': '제출',
  'web.form.next': '다음',
  'web.form.previous': '이전',
  'web.form.reset': '재설정',
  'web.form.validation': '위의 오류를 수정하세요',

  // Web UI progress
  'web.progress.preparing': '배포 준비 중...',
  'web.progress.creatingResources': 'Cloudflare 리소스 생성 중...',
  'web.progress.generatingKeys': '암호화 키 생성 중...',
  'web.progress.configuringWorkers': 'workers 구성 중...',
  'web.progress.deployingWorkers': 'workers 배포 중...',
  'web.progress.deployingUI': 'UI 배포 중...',
  'web.progress.runningMigrations': '데이터베이스 마이그레이션 실행 중...',
  'web.progress.complete': '배포 완료!',
  'web.progress.failed': '배포 실패',

  // Web UI Form Labels
  'web.form.envName': '환경 이름',
  'web.form.envNamePlaceholder': '예: prod, main, tokyo, acme-dev',
  'web.form.envNameHint': '소문자, 숫자 및 하이픈만 허용',
  'web.form.envNameError': '소문자, 숫자 및 하이픈만 허용됩니다 (첫 글자는 영문자여야 합니다)',
  'web.form.baseDomain': '기본 도메인 (API 도메인)',
  'web.form.baseDomainPlaceholder': 'oidc.example.com',
  'web.form.baseDomainHint': 'Authrim용 사용자 정의 도메인. workers.dev를 사용하려면 비워두세요',
  'web.form.nakedDomain': 'URL에서 테넌트 이름 제외',
  'web.form.nakedDomainHint': 'https://{tenant}.example.com 대신 https://example.com 사용',
  'web.form.nakedDomainWarning':
    '테넌트 서브도메인에는 사용자 정의 도메인이 필요합니다. Workers.dev는 와일드카드 서브도메인을 지원하지 않습니다.',
  'web.form.tenantId': '기본 테넌트 ID',
  'web.form.tenantIdPlaceholder': 'default',
  'web.form.tenantIdHint': '첫 번째 테넌트 식별자 (소문자, 공백 없음)',
  'web.form.tenantIdWorkerNote':
    '(테넌트 ID는 내부적으로 사용됩니다. URL 서브도메인에는 사용자 정의 도메인이 필요합니다.)',
  'web.form.tenantDisplay': '테넌트 표시 이름',
  'web.form.tenantDisplayPlaceholder': '내 회사',
  'web.form.tenantDisplayHint': '로그인 페이지와 동의 화면에 표시되는 이름',
  'web.form.userIdFormat': '사용자 ID 형식',
  'web.form.userIdNanoid': 'NanoID (권장)',
  'web.form.userIdUuid': 'UUID v4',
  'web.form.userIdExample': '예:',
  'web.form.userIdFormatHint': '사용자 생성 후 변경할 수 없습니다.',
  'web.form.loginDomainPlaceholder': 'login.example.com',
  'web.form.adminDomainPlaceholder': 'admin.example.com',

  // Web UI Section Headers
  'web.section.apiDomain': 'API / 발급자 도메인',
  'web.section.uiDomains': 'UI 도메인 (선택 사항)',
  'web.section.uiDomainsHint':
    '로그인/관리자 UI용 사용자 정의 도메인. 각각 독립적으로 설정할 수 있습니다. Cloudflare Workers 기본값을 사용하려면 비워두세요.',
  'web.section.corsHint':
    'CORS: 로그인/관리자 UI에서 API로의 교차 출처 요청은 자동으로 허용됩니다.',
  'web.section.configPreview': '구성 미리보기',
  'web.section.resourceNames': '리소스 이름',

  // Web UI Preview Labels
  'web.preview.components': '컴포넌트:',
  'web.preview.workers': 'Workers:',
  'web.preview.issuerUrl': '발급자 URL:',
  'web.preview.loginUi': '로그인 UI:',
  'web.preview.adminUi': '관리자 UI:',
  'web.preview.pagesUrl': '로그인 UI Origin:',
  'web.preview.tenantDiscover': '테넌트 선택 (공통 입구):',
  'web.preview.adminAccess': '관리자 UI 접속:',
  'web.preview.firstTenant': '{{name}} (기본 테넌트)',
  'web.preview.otherTenants': '다른 테넌트',
  'web.preview.allTenantsShared': '(모든 테넌트 공통)',
  'web.preview.loginUiOriginNote': '(배포 Origin. 테넌트 로그인은 Issuer /login 사용)',
  'web.preview.viaApiProxy': '(API와 동일 도메인 경유 프록시)',
  'web.preview.conflictWarningTitle': '⚠️ 구성 문제',
  'web.preview.conflictWarningMsg':
    '{{conflictUI}}의 커스텀 도메인이 API와 동일합니다（{{baseDomain}}）. "URL에서 테넌트 제거"가 비활성화되어 있어 {{baseDomain}}으로의 API 요청（/authorize, /api/auth/* 등）이 404를 반환하고 로그인 흐름이 작동하지 않습니다.',
  'web.preview.conflictActionMsg':
    '해결 방법: "URL에서 테넌트 제거"를 활성화하고 첫 번째 테넌트（{{tenantName}}）를 기본 테넌트로 설정하세요. 또는 {{conflictUI}}의 도메인을 API와 다른 도메인으로 변경하세요（예: login.{{baseDomain}}）.',

  // Web UI Component Labels
  'web.comp.loginUi': '로그인 UI',
  'web.comp.loginUiDesc': '로그인, 가입, 동의 및 계정 관리 페이지.',
  'web.comp.adminUi': '관리자 UI',
  'web.comp.adminUiDesc': '테넌트, 클라이언트, 사용자 및 시스템 설정을 관리하는 관리 대시보드.',
  'web.comp.adminUiVariant': '관리 UI 패키지',
  'web.comp.adminUiLegacy': '현재 관리 UI',
  'web.comp.adminUiLegacyDesc': '현재 사용 중인 관리 UI로, 모든 기능을 제공합니다.',
  'web.comp.adminUiConsole': '관리 콘솔 (미리보기)',
  'web.comp.adminUiConsoleDesc':
    '새로 설계된 관리 콘솔입니다. 기능은 하나씩 추가되며 아직 다시 만들지 않은 항목은 준비 중으로 표시됩니다. 현재 관리 UI와 같은 URL과 관리자 패스키를 사용합니다.',

  // Web UI Domain Row Labels
  'web.domain.loginUi': '로그인 UI',
  'web.domain.adminUi': '관리자 UI',

  // Web UI Database Section
  'web.db.introDesc':
    'Authrim은 개인 데이터를 애플리케이션 데이터에서 분리하기 위해 두 개의 별도 D1 데이터베이스를 사용합니다.',
  'web.db.regionNote': '참고: 데이터베이스 지역은 생성 후 변경할 수 없습니다.',
  'web.db.coreNonPii': '비PII',
  'web.db.coreDataDesc': '다음을 포함한 비개인 애플리케이션 데이터 저장:',
  'web.db.coreData1': 'OAuth 클라이언트 및 구성',
  'web.db.coreData2': '인증 코드 및 액세스 토큰',
  'web.db.coreData3': '사용자 세션 및 로그인 상태',
  'web.db.coreData4': '테넌트 설정 및 구성',
  'web.db.coreData5': '감사 로그 및 보안 이벤트',
  'web.db.coreHint':
    '이 데이터베이스는 모든 인증 흐름을 처리하며 주요 사용자 기반에 가깝게 배치되어야 합니다.',
  'web.db.piiLabel': '개인 식별 정보',
  'web.db.piiDataDesc': '다음을 포함한 개인 사용자 데이터 저장:',
  'web.db.piiData1': '사용자 프로필 (이름, 이메일, 전화번호)',
  'web.db.piiData2': 'Passkey/WebAuthn 자격 증명',
  'web.db.piiData3': '사용자 환경설정 및 설정',
  'web.db.piiData4': '사용자 정의 사용자 속성',
  'web.db.piiHint':
    '이 데이터베이스에는 개인 데이터가 포함됩니다. 데이터 보호 요구사항을 준수하는 지역에 배치하는 것을 고려하세요.',
  'web.db.locationHints': '위치 힌트',
  'web.db.jurisdiction': '관할권 (컴플라이언스)',
  'web.db.autoNearest': '자동 (가장 가까운 지역)',
  'web.db.northAmericaWest': '북미 (서부)',
  'web.db.northAmericaEast': '북미 (동부)',
  'web.db.europeWest': '유럽 (서부)',
  'web.db.europeEast': '유럽 (동부)',
  'web.db.asiaPacific': '아시아 태평양',
  'web.db.oceania': '오세아니아',
  'web.db.euJurisdiction': 'EU 관할권 (GDPR 준수)',

  // Web UI Email Section
  'web.email.introDesc':
    '메일 OTP 및 이메일 주소 인증 발송에 사용됩니다. 원하시면 나중에 구성할 수 있습니다.',
  'web.email.configureLater': '나중에 구성',
  'web.email.configureLaterHint': '지금은 건너뛰고 나중에 구성합니다.',
  'web.email.configureCloudflare': 'Cloudflare Email Service 구성',
  'web.email.configureCloudflareHint':
    'Workers의 기본 Email Service 바인딩을 사용합니다. Workers Paid 플랜과 Cloudflare DNS가 필요합니다.',
  'web.email.configureResend': 'Resend 구성',
  'web.email.configureResendHint': 'Resend로 이메일 발송 설정 (프로덕션 권장).',
  'web.email.cloudflareSetup': 'Cloudflare Email Service',
  'web.email.cloudflareRequirements': '요구 사항',
  'web.email.cloudflareRequirementPaid': 'Workers Paid 플랜이 필요합니다',
  'web.email.cloudflareRequirementDns': 'Cloudflare DNS / 도메인 온보딩이 필요합니다',
  'web.email.cloudflareRequirementManual':
    '도메인의 영역이 이 Cloudflare 계정에 있으면 설정 도구가 발신 도메인을 등록합니다. 그렇지 않으면 필요한 작업을 안내합니다',
  'web.email.resendSetup': 'Resend 구성',
  'web.email.beforeBegin': '시작하기 전에:',
  'web.email.step1': '다음에서 Resend 계정 생성',
  'web.email.step2': '다음에서 도메인 추가 및 인증',
  'web.email.step3': '다음에서 API 키 생성',
  'web.email.resendApiKey': 'Resend API 키',
  'web.email.resendApiKeyHint': 'API 키는 "re_"로 시작합니다',
  'web.email.resendApiKeyMissing': 'Resend API 키를 입력해 주세요',
  'web.email.resendApiKeyConfirmInvalid':
    'API 키가 "re_"로 시작하지 않습니다. 유효한 Resend API 키가 아닐 수 있습니다. 그래도 계속하시겠습니까?',
  'web.email.fromEmailAddress': '발신 이메일 주소',
  'web.email.cloudflareFromHint': 'Cloudflare Email Service에 온보딩된 도메인의 주소여야 합니다',
  'web.email.fromEmailHint': 'Resend 계정에서 인증된 도메인이어야 합니다',
  'web.email.fromEmailMissing': '발신 이메일 주소를 입력해 주세요',
  'web.email.fromEmailInvalid': '유효한 이메일 주소를 입력해 주세요',
  'web.email.fromDisplayName': '발신자 표시 이름 (선택 사항)',
  'web.email.fromDisplayHint': '이메일 클라이언트에서 발신자 이름으로 표시됩니다',
  'web.email.saveConfigFailed': '이메일 구성 저장에 실패했습니다',
  'web.email.domainVerificationTitle': '도메인 인증 필요',
  'web.email.domainVerificationDesc':
    '도메인이 인증되기 전에는 onboarding@resend.dev (테스트용)에서만 이메일을 보낼 수 있습니다.',
  'web.email.learnMore': '도메인 인증에 대해 자세히 알아보기 →',

  // Web UI Provision Section
  'web.provision.resourcePreview': '리소스 이름:',
  'web.provision.d1Databases': 'D1 데이터베이스:',
  'web.provision.kvNamespaces': 'KV 네임스페이스:',
  'web.provision.cryptoKeys': '암호화 키:',
  'web.provision.initializing': '초기화 중...',
  'web.provision.showLog': '상세 로그 보기',
  'web.provision.hideLog': '상세 로그 숨기기',
  'web.provision.keysSavedTo': '키 저장 위치:',
  'web.provision.keepSafe': '이 디렉토리를 안전하게 보관하고 .gitignore에 추가하세요',

  // Web UI Deploy Section
  'web.deploy.readyText': 'Cloudflare에 Authrim workers를 배포할 준비가 되었습니다.',

  // Web UI Environment List
  'web.env.detectedDesc': 'Cloudflare 계정에서 감지된 Authrim 환경:',
  'web.env.noEnvsDetected': '이 Cloudflare 계정에서 Authrim 환경이 감지되지 않았습니다.',
  'web.env.backToList': '← 목록으로 돌아가기',
  'web.env.deleteEnv': '환경 삭제...',

  // Web UI Environment Detail
  'web.envDetail.title': '환경 세부 정보',
  'web.envDetail.initialDeployRecoveryTitle': '초기 배포가 완료되지 않았습니다',
  'web.envDetail.initialDeployRecoveryDesc':
    '이전 배포가 검증 전에 중지되었습니다. 재개할 때 생성된 리소스를 재사용합니다.',
  'web.envDetail.initialDeployRecoveryAction': '초기 배포 재개',
  'web.envDetail.initialDeployRecoveryVerified':
    'Cloudflare 상태를 확인했습니다. 완료: {{completed}}. {{stage}}부터 재개합니다.',
  'web.envDetail.initialDeployRecoveryStageMigrations': '데이터베이스 마이그레이션 검증',
  'web.envDetail.initialDeployRecoveryStageControlPlane': '초기 배포 준비',
  'web.envDetail.initialDeployRecoveryStageWorkers': 'Worker 배포',
  'web.envDetail.initialDeployRecoveryStageVerification': '배포 후 검증',
  'web.envDetail.initialDeployRecoveryResources': '리소스 프로비저닝',
  'web.envDetail.initialDeployRecoverySchema': '데이터베이스 마이그레이션',
  'web.envDetail.initialDeployRecoveryWorkers': 'Worker 배포',
  'web.envDetail.initialDeployRecoveryRecreate':
    '저장된 체크포인트가 Cloudflare 상태와 일치하지 않아 재개를 비활성화했습니다. 이 불완전한 환경을 삭제하고 다시 생성하세요.',
  'web.envDetail.initialDeployRecoveryManifestChanged':
    '초기 배포를 시작한 후 draft migration 정의가 변경되었습니다. 저장된 배포 상태가 데이터베이스와 더 이상 일치하지 않을 수 있어 재개를 비활성화했습니다. 이 불완전한 환경을 삭제하고 다시 생성하세요.',
  'web.envDetail.initialDeployRecoveryBlocked':
    '현재 상태를 확인할 수 없어 재개를 비활성화했습니다. Cloudflare 연결을 확인하고 환경을 다시 검사하세요. 계속 확인할 수 없다면 불완전한 환경을 삭제하고 다시 생성하세요.',
  'web.envDetail.initialDeployRecoveryTokenRequired':
    ' 배포 자격 증명을 갱신해야 하며 새 일회용 Cloudflare token을 요청합니다.',
  'web.envDetail.adminNotConfigured': '관리자 계정 미구성',
  'web.envDetail.adminNotConfiguredDesc': '이 환경에 초기 관리자가 설정되지 않았습니다.',
  'web.envDetail.startPasskey': 'Passkey로 관리자 계정 설정 시작',
  'web.envDetail.setupUrlGenerated': '설정 URL 생성됨:',
  'web.envDetail.copyBtn': '복사',
  'web.envDetail.openSetup': '설정 열기',
  'web.envDetail.urlValidFor':
    '이 URL은 1시간 동안 유효합니다. 브라우저에서 열어 첫 번째 관리자 계정을 등록하세요.',
  'web.envDetail.workers': 'Workers',
  'web.envDetail.d1Databases': 'D1 데이터베이스',
  'web.envDetail.kvNamespaces': 'KV 네임스페이스',
  'web.envDetail.queues': '큐',
  'web.envDetail.r2Buckets': 'R2 버킷',
  'web.envDetail.pagesProjects': 'Legacy Pages Projects',
  'web.envDetail.emailSettings': '이메일 설정',
  'web.envDetail.emailDesc': '이 환경에 Cloudflare Email Service를 나중에 활성화합니다.',
  'web.envDetail.emailCurrentProvider': '현재 제공자',
  'web.envDetail.emailCurrentStatus': '상태',
  'web.envDetail.emailCurrentFrom': 'From 주소',
  'web.envDetail.emailConfigured': '설정됨',
  'web.envDetail.emailNotConfigured': '미설정',
  'web.envDetail.emailProviderNone': '미설정',
  'web.envDetail.emailCloudflareRequirements': '요구 사항',
  'web.envDetail.emailCloudflareRequirementPaid': 'Workers Paid Plan이 필요합니다',
  'web.envDetail.emailCloudflareRequirementDns': 'Cloudflare DNS 및 도메인 온보딩이 필요합니다',
  'web.envDetail.emailCloudflareRequirementManual':
    '도메인의 영역이 이 Cloudflare 계정에 있으면 설정 도구가 발신 도메인을 등록합니다. 그렇지 않으면 필요한 작업을 안내합니다',
  'emailSendingDomain.ready':
    '{{domain}}은(는) Cloudflare Email Sending으로 발송할 수 있는 상태입니다.',
  'emailSendingDomain.dnsUnchecked':
    '{{domain}}은(는) 발신 도메인으로 등록되어 있지만, 설정에서 Cloudflare의 DNS 확인 결과를 읽지 못했습니다. Cloudflare 대시보드의 Email Sending에서 도메인을 확인하세요.',
  'emailSendingDomain.created':
    '설정 도구가 {{domain}}을(를) Cloudflare Email Sending 발신 도메인으로 등록했습니다. DNS 레코드는 Cloudflare가 추가합니다.',
  'emailSendingDomain.dnsIncomplete':
    '{{domain}}은(는) 등록되어 있지만, Cloudflare가 DNS 레코드 누락을 보고했습니다({{codes}}). 영역의 DNS 레코드를 확인하세요.',
  'emailSendingDomain.createdDnsIncomplete':
    '설정 도구가 {{domain}}을(를) 발신 도메인으로 등록했지만, DNS 레코드가 아직 부족합니다({{codes}}). 영역의 DNS 레코드를 확인하세요.',
  'emailSendingDomain.disabled':
    '{{domain}}은(는) 등록되어 있지만 발송이 꺼져 있습니다. Cloudflare 대시보드의 Email Sending에서 켜 주세요.',
  'emailSendingDomain.notOnboarded':
    '{{domain}}은(는) 아직 발신 도메인으로 등록되지 않았습니다. 배포할 때 설정 도구가 등록합니다.',
  'emailSendingDomain.zoneNotFound':
    '{{domain}}의 영역이 이 Cloudflare 계정에 없어서 설정 도구가 등록할 수 없습니다. Cloudflare 대시보드에서 직접 도메인을 Email Sending에 추가하세요.',
  'emailSendingDomain.zoneNotActive':
    '영역 {{zone}}이(가) 아직 활성화되지 않았습니다. 네임서버 변경을 마친 뒤 {{domain}}을(를) Email Sending에 추가하세요.',
  'emailSendingDomain.forbidden':
    '로그인된 Cloudflare 자격 증명으로는 영역 또는 Email Sending을 읽을 수 없어서 {{domain}}을(를) 확인할 수 없습니다. Cloudflare 대시보드에서 직접 도메인을 Email Sending에 추가하세요.',
  'emailSendingDomain.notSignedIn':
    '설정 도구가 Cloudflare에 로그인하지 않아서 {{domain}}을(를) 확인할 수 없습니다. 로그인하거나 Cloudflare 대시보드에서 직접 도메인을 Email Sending에 추가하세요.',
  'emailSendingDomain.unavailable':
    '설정 도구가 Cloudflare에서 {{domain}}을(를) 확인하지 못했습니다. 필요하면 Cloudflare 대시보드에서 도메인을 Email Sending에 추가하세요.',
  'emailSendingDomain.unavailableDetail':
    '설정 도구가 Cloudflare에서 {{domain}}을(를) 확인하지 못했습니다({{detail}}). 필요하면 Cloudflare 대시보드에서 도메인을 Email Sending에 추가하세요.',
  'emailSendingDomain.checking': '발신 도메인을 확인하는 중...',
  'emailSendingDomain.limits': '발송 한도: {{unit}}당 {{quota}}. 수신자 모드: {{mode}}.',
  'emailSendingDomain.limitsModeOnly': '수신자 모드: {{mode}}.',
  'customDomainCheck.checking': '사용자 지정 도메인을 확인하는 중...',
  'customDomainCheck.attached':
    '{{hostname}}은(는) {{worker}}에 연결되어 있으며 인증서가 활성 상태입니다.',
  'customDomainCheck.attachedCertificatePending':
    '{{hostname}}은(는) {{worker}}에 연결되어 있지만 인증서가 아직 활성화되지 않았습니다. Cloudflare가 발급을 마칠 때까지 HTTPS 경고가 표시될 수 있습니다.',
  'customDomainCheck.attachedCertificateMissing':
    '{{hostname}}은(는) {{worker}}에 연결되어 있지만 이 호스트 이름을 포함하는 에지 인증서가 없습니다. Cloudflare 대시보드에서 영역의 SSL/TLS > 에지 인증서를 확인하세요.',
  'customDomainCheck.attachedCertificateUnknown':
    '{{hostname}}은(는) {{worker}}에 연결되어 있습니다. 인증서 상태는 읽을 수 없었습니다.',
  'customDomainCheck.available':
    '{{hostname}}은(는) {{worker}}에 연결할 수 있으며, 활성 인증서가 이미 이 호스트 이름을 포함합니다.',
  'customDomainCheck.availableCertificatePending':
    '{{hostname}}은(는) {{worker}}에 연결할 수 있습니다. 이 호스트 이름을 포함하는 인증서가 아직 활성화되지 않아 처음에는 HTTPS 경고가 표시될 수 있습니다.',
  'customDomainCheck.availableCertificateOnAttach':
    '{{hostname}}은(는) {{worker}}에 연결할 수 있습니다. 인증서는 연결할 때 Cloudflare가 발급하며 몇 분 정도 걸릴 수 있습니다.',
  'customDomainCheck.availableCertificateUnknown':
    '{{hostname}}은(는) {{worker}}에 연결할 수 있습니다. 인증서 상태는 읽을 수 없었습니다.',
  'customDomainCheck.attachedElsewhere':
    '{{hostname}}은(는) 다른 Worker({{other}})에 연결되어 있어 {{worker}}에 연결하는 작업이 실패할 가능성이 높습니다. 먼저 Cloudflare 대시보드에서 {{other}}와의 연결을 해제하거나 다른 호스트 이름을 사용하세요.',
  'customDomainCheck.configConflict':
    '설정에서 {{hostname}}이(가) {{worker}}와 {{other}} 모두에 지정되어 있습니다. 하나의 호스트 이름은 하나의 Worker의 사용자 지정 도메인만 될 수 있으므로 둘 중 하나의 배포가 실패할 가능성이 높습니다. 서로 다른 호스트 이름을 사용하세요.',
  'customDomainCheck.routeConflict':
    '다른 배포의 라우트({{other}}: {{pattern}})가 {{hostname}}과(와) 일치하므로, 이 호스트로 가는 요청이 {{worker}}가 아니라 {{other}}에 도달합니다. 배포를 시작하지 않습니다. 해당 라우트와 일치하지 않는 환경 이름이나 호스트 이름을 사용하세요.',
  'customDomainCheck.routeShadowsDomain':
    '{{hostname}} 아래에 만들어지는 {{worker}}의 와일드카드 라우트가 다른 배포({{other}})의 사용자 지정 도메인 {{otherHostname}}과(와)도 일치하여 그 요청에 응답하게 됩니다. 끝부분이 겹치지 않는 환경 이름이나 호스트 이름을 사용하세요.',
  'customDomainCheck.dnsConflict':
    '{{hostname}}에는 Worker 사용자 지정 도메인이 아닌 DNS 레코드({{types}})가 이미 있어 {{worker}}에 연결하는 작업이 실패할 가능성이 높습니다. 설정은 이 레코드를 교체하지 않습니다. 먼저 Cloudflare 대시보드에서 삭제하거나 다른 호스트 이름을 사용하세요.',
  'customDomainCheck.zoneNotFound':
    '이 Cloudflare 계정에 {{hostname}}의 영역이 없어 {{worker}}에 연결할 수 없습니다. 먼저 도메인을 이 계정에 추가하세요.',
  'customDomainCheck.zoneNotActive':
    '영역 {{zone}}이(가) 아직 활성 상태가 아니어서 {{hostname}}으로 {{worker}}를 제공할 수 없습니다. 먼저 네임서버 전환을 완료하세요.',
  'customDomainCheck.forbidden':
    '로그인한 Cloudflare 자격 증명으로는 영역, DNS 레코드 또는 Worker 도메인을 읽을 수 없어 {{hostname}}을(를) 확인하지 못했습니다.',
  'customDomainCheck.notSignedIn':
    '설정이 Cloudflare에 로그인되어 있지 않아 {{hostname}}을(를) 확인하지 못했습니다.',
  'customDomainCheck.unavailable':
    '설정이 Cloudflare에서 {{hostname}}을(를) 확인하지 못했습니다. 배포는 계속됩니다.',
  'customDomainCheck.unavailableDetail':
    '설정이 Cloudflare에서 {{hostname}}을(를) 확인하지 못했습니다({{detail}}). 배포는 계속됩니다.',
  'web.envDetail.emailCloudflareFromHint':
    'Cloudflare Email Service를 사용하는 경우 Cloudflare에 온보딩된 도메인의 주소여야 합니다.',
  'web.envDetail.emailCloudflareSettingsLink': 'Cloudflare Email Routing 설정',
  'web.envDetail.emailResendFromHint':
    'Resend를 사용하는 경우 Resend에 도메인을 추가하고 검증해야 합니다.',
  'web.envDetail.emailResendDomainsLink': 'Resend Domains',
  'web.envDetail.emailFromAddress': 'From 이메일 주소',
  'web.envDetail.emailFromName': '보낸 사람 표시 이름(선택)',
  'web.envDetail.emailEnableCloudflare': 'Cloudflare Email Service 활성화',
  'web.envDetail.emailDeploying': '적용 중...',
  'web.envDetail.emailProgress': '이메일 설정 진행 상황:',
  'web.envDetail.emailUpdatedSuccess': 'Cloudflare Email이 활성화되었습니다.',
  'web.envDetail.emailUpdateFailed': 'Cloudflare Email 활성화에 실패했습니다.',
  'web.envDetail.emailFromMissing': 'From 이메일 주소를 입력하세요.',
  'web.envDetail.emailFromInvalid': '유효한 이메일 주소를 입력하세요.',
  'web.envDetail.emailSwitchProviderConfirm':
    '이 환경에는 이미 다른 이메일 제공자가 설정되어 있습니다. Cloudflare Email Service로 전환할까요?',
  'web.envDetail.emailStarting': 'Cloudflare Email 설정을 시작합니다...',
  'web.envDetail.emailSwitchProviderToResendConfirm':
    '이 환경에는 이미 다른 이메일 제공자가 설정되어 있습니다. Resend로 전환할까요?',
  'web.envDetail.emailResendStarting': 'Resend 이메일 설정을 저장하는 중...',
  'web.envDetail.emailResendUpdatedSuccess': 'Resend 이메일 설정을 저장했습니다.',

  // Web UI Worker Update Section
  'web.envDetail.workerUpdate': '모든 Workers 업데이트',
  'web.envDetail.workerName': 'Worker',
  'web.envDetail.deployedVersion': '배포됨',
  'web.envDetail.localVersion': '로컬',
  'web.envDetail.updateStatus': '상태',
  'web.envDetail.needsUpdate': '업데이트',
  'web.envDetail.upToDate': '최신',
  'web.envDetail.notDeployed': '미배포',
  'web.envDetail.updateOnlyChanged': '변경된 버전만 업데이트',
  'web.envDetail.updateIncludeUiWorkers': 'Admin UI / Login UI 업데이트',
  'web.envDetail.updateAllWorkers': '모든 Workers 업데이트',
  'web.envDetail.refreshVersions': '새로고침',
  'web.envDetail.updateProgress': '업데이트 진행:',
  'web.envDetail.updatesAvailable': '{{count}}개 업데이트 가능',
  'web.envDetail.allUpToDate': '모두 최신입니다',

  'web.envDetail.action': '작업',

  // Web UI Update Section
  'web.envDetail.uiUpdate': 'UI 업데이트 (Workers)',
  'web.envDetail.uiUpdateDesc':
    'Admin UI 또는 Login UI를 개별적으로 업데이트합니다. 이들은 Cloudflare Workers에 배포됩니다.',
  'web.envDetail.updateNow': '업데이트',

  // Web UI Delete Section
  'web.delete.title': '환경 삭제',
  'web.delete.warning': '선택한 리소스를 이 환경에서 삭제합니다.',
  'web.delete.environment': '환경:',
  'web.delete.selectResources': '삭제할 리소스 선택:',
  'web.delete.workers': 'Workers',
  'web.delete.d1Databases': 'D1 데이터베이스',
  'web.delete.kvNamespaces': 'KV 네임스페이스',
  'web.delete.queues': '큐',
  'web.delete.r2Buckets': 'R2 버킷',
  'web.delete.pagesProjects': 'Legacy Pages Projects',
  'web.delete.cancelBtn': '취소',
  'web.delete.confirmBtn': '선택 항목 삭제',

  // Web UI Save Modal
  'web.modal.saveQuestion': '진행하기 전에 구성을 파일로 저장하시겠습니까?',
  'web.modal.saveReason':
    '이렇게 하면 나중에 설정을 재개하거나 다른 배포에 동일한 설정을 사용할 수 있습니다.',
  'web.modal.skipBtn': '건너뛰기',
  'web.modal.saveBtn': '구성 저장',

  // Web UI Error Messages
  'web.error.wranglerNotInstalled': 'Wrangler가 설치되지 않았습니다',
  'web.error.pleaseInstall': '먼저 wrangler를 설치하세요:',
  'web.error.notLoggedIn': 'Cloudflare에 로그인되지 않았습니다',
  'web.error.runCommand': '터미널에서 다음 명령을 실행하세요:',
  'web.error.thenRefresh': '그런 다음 이 페이지를 새로고침하세요.',
  'web.error.checkingPrereq': '준비 확인 오류:',
  'web.error.invalidJson': '잘못된 JSON:',
  'web.error.validationFailed': '유효성 검사 요청 실패:',

  // Web UI Status Messages
  'web.status.checking': '확인 중...',
  'web.status.running': '실행 중...',
  'web.status.deploying': '배포 중...',
  'web.status.complete': '완료',
  'web.status.error': '오류',
  'web.status.scanning': '스캔 중...',
  'web.status.saving': '저장 중...',
  'web.status.notDeployed': '(배포되지 않음)',
  'web.status.startingDeploy': '배포 시작 중...',
  'web.status.none': '없음',
  'web.status.loading': '로딩 중...',
  'web.status.failedToLoad': '로드 실패',
  'web.status.adminNotConfigured': '관리자 미구성',
  'web.status.initializing': '초기화 중...',
  'web.status.found': '{{count}}개 발견됨',
  'web.status.serverUnreachable':
    'Setup 서버에 연결할 수 없습니다. 터미널에서 서버가 계속 실행 중인지 확인하고, 필요하면 다시 시작한 뒤 재시도하세요.',
  'web.status.operationInProgress':
    '다른 설정 작업이 이미 진행 중입니다. 완료될 때까지 기다린 후 다시 시도하세요.',
  'web.status.warning': '경고:',

  // Web UI Button Labels (dynamic)
  'web.btn.reprovision': '재프로비저닝 (삭제 및 생성)',
  'web.btn.createResources': '리소스 생성',
  'web.btn.saveConfiguration': '구성 저장',

  // Quick setup specific
  'quickSetup.title': '빠른 설정',

  // Custom setup specific
  'customSetup.title': '사용자 정의 설정',
  'customSetup.cancelled': '설정이 취소되었습니다.',

  // Web UI starting
  'webUi.starting': 'Web UI 시작 중...',

  // Not translated yet: the guided AWS setup texts fall back to English (key parity is tested).
  ...awsGuidedEn,
};

export default ko;

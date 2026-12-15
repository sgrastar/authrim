/**
 * The stage list of the web wizard's long steps (the AWS build, Cloudflare provisioning and
 * deployment): every stage listed from the start as a numbered row with a state-neutral name and
 * a state at the right. Rows are created once and updated in place; a changed state is announced
 * alone through a polite live region. Styles: `.stage-list` in ui-style.ts.
 */

const STAGE_STATES = [
  'todo',
  'running',
  'waiting',
  'done',
  'failed',
  'stopped',
  'skipped',
] as const;

/** The list and its live region; `prefix` gives the ids `<prefix>-stages` / `<prefix>-stage-live`. */
export function getStageListMarkup(prefix: string): string {
  return `<div class="stage-list" id="${prefix}-stages" role="list"></div>
          <p id="${prefix}-stage-live" class="stage-list-live" aria-live="polite" aria-atomic="true"></p>`;
}

/**
 * Browser script. renderStageList draws any list of { id, name, state }; renderServerStageList
 * draws a Cloudflare run's list as the server sent it (web/stage-progress.ts), names from
 * web.provision.stage.* / web.deploy.stage.*, state words from web.stage.state.*.
 */
export const STAGE_LIST_SCRIPT = String.raw`
    const STAGE_MARKS = { todo: '○', running: '▶', waiting: '⏸', done: '✓', failed: '✕', stopped: '■', skipped: '–' };
    const stageListMemory = new WeakMap();
    function renderStageList(container, live, stages, stateText, rebuild) {
      if (!container) return;
      const key = stages.map((stage) => stage.id).join('\n');
      let memory = stageListMemory.get(container);
      if (rebuild || !memory || memory.key !== key || container.children.length !== stages.length) {
        container.replaceChildren();
        stages.forEach((stage, index) => {
          const line = document.createElement('div');
          line.setAttribute('role', 'listitem');
          line.setAttribute('data-stage', stage.id);
          const ix = document.createElement('span'); ix.className = 'ix'; ix.textContent = String(index + 1).padStart(2, '0');
          const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = stage.name;
          const st = document.createElement('span'); st.className = 'st';
          const mark = document.createElement('span'); mark.className = 'mk'; mark.setAttribute('aria-hidden', 'true');
          const text = document.createElement('span'); text.className = 'tx';
          st.append(mark, text);
          line.append(ix, nm, st);
          container.appendChild(line);
        });
        memory = { key, states: null };
        stageListMemory.set(container, memory);
      }
      const previous = memory.states;
      let announce = '';
      stages.forEach((stage, index) => {
        const line = container.children[index];
        line.className = 'stage-row ' + stage.state;
        const st = line.children[2];
        st.children[0].textContent = STAGE_MARKS[stage.state];
        st.children[1].textContent = stateText(stage.state);
        if (previous && previous[index] !== stage.state && stage.state !== 'todo')
          announce = stage.name + ': ' + stateText(stage.state);
      });
      memory.states = stages.map((stage) => stage.state);
      if (live && announce) live.textContent = announce;
    }
    function renderServerStageList(prefix, snapshot, rebuild) {
      if (!snapshot || !Array.isArray(snapshot.stages)) return;
      const names = snapshot.operation === 'deploy' ? 'web.deploy.stage.' : 'web.provision.stage.';
      const stages = snapshot.stages
        .filter((stage) => stage && typeof stage.id === 'string' && ${JSON.stringify(STAGE_STATES)}.includes(stage.state))
        .map((stage) => {
          const name = t(names + stage.id);
          const counted = Number.isSafeInteger(stage.count) && stage.count > 0;
          return {
            id: stage.id,
            name: counted ? t('web.stage.withCount', { name, count: stage.count }) : name,
            state: stage.state,
          };
        });
      renderStageList(
        document.getElementById(prefix + '-stages'),
        document.getElementById(prefix + '-stage-live'),
        stages,
        (state) => t('web.stage.state.' + state),
        rebuild
      );
    }
`;

type Copy = Record<string, string>;

function copy(
  states: [string, string, string, string, string, string, string],
  withCount: string,
  provision: [string, string, string, string, string, string, string, string],
  deploy: [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
  ]
): Copy {
  const provisionIds = [
    'keys',
    'preflight',
    'd1',
    'kv',
    'queues',
    'r2',
    'logArchive',
    'workerConfig',
  ];
  const deployIds = [
    'prepare',
    'build',
    'secrets',
    'schema',
    'configuration',
    'dns',
    'workers',
    'controlCredentials',
    'verification',
    'control',
    'bootstrap',
    'integrations',
    'ui',
    'logArchive',
    'finalize',
  ];
  return {
    ...Object.fromEntries(
      STAGE_STATES.map((state, index) => [`web.stage.state.${state}`, states[index]])
    ),
    'web.stage.withCount': withCount,
    ...Object.fromEntries(
      provisionIds.map((id, index) => [`web.provision.stage.${id}`, provision[index]])
    ),
    ...Object.fromEntries(deployIds.map((id, index) => [`web.deploy.stage.${id}`, deploy[index]])),
  };
}

/** Stage names and state words of the Cloudflare lists, for every locale of the wizard. */
export const STAGE_LIST_COPY_BY_LOCALE: Record<string, Copy> = {
  en: copy(
    ['Not started', 'Running', 'Waiting', 'Done', 'Failed', 'Stopped', 'Skipped'],
    '{{name}} ({{count}})',
    [
      'Cryptographic keys',
      'Preflight checks',
      'D1 databases',
      'KV namespaces',
      'Queues',
      'R2 buckets',
      'Log archive',
      'Worker configuration files',
    ],
    [
      'Deployment preparation',
      'Package build',
      'Worker secrets',
      'Database schema',
      'Worker configuration',
      'Wildcard DNS',
      'API deployment',
      'Automatic provisioning credentials',
      'Worker health check',
      'Control Plane check',
      'Tenant initialization',
      'Optional integrations',
      'UI deployment',
      'Log archive check',
      'Release record',
    ]
  ),
  ja: copy(
    ['未実行', '実行中', '待機中', '終了', '失敗', '停止', 'スキップ'],
    '{{name}}（{{count}}）',
    [
      '暗号鍵',
      '事前確認',
      'D1データベース',
      'KVネームスペース',
      'キュー',
      'R2バケット',
      'ログアーカイブ',
      'Worker設定ファイル',
    ],
    [
      'デプロイの準備',
      'パッケージのビルド',
      'Workerのシークレット',
      'データベーススキーマ',
      'Worker設定',
      'ワイルドカードDNS',
      'APIのデプロイ',
      '自動プロビジョニングの認証情報',
      'Workerの稼働確認',
      'コントロールプレーンの確認',
      'テナントの初期設定',
      '任意の連携機能',
      'UIのデプロイ',
      'ログアーカイブの確認',
      'リリースの記録',
    ]
  ),
  'zh-CN': copy(
    ['未开始', '进行中', '等待中', '完成', '失败', '已停止', '已跳过'],
    '{{name}}（{{count}}）',
    [
      '加密密钥',
      '预检',
      'D1 数据库',
      'KV 命名空间',
      '队列',
      'R2 存储桶',
      '日志归档',
      'Worker 配置文件',
    ],
    [
      '部署准备',
      '软件包构建',
      'Worker 密钥',
      '数据库架构',
      'Worker 配置',
      '通配符 DNS',
      'API 部署',
      '自动预配凭据',
      'Worker 运行检查',
      '控制平面检查',
      '租户初始化',
      '可选集成',
      'UI 部署',
      '日志归档检查',
      '发布记录',
    ]
  ),
  'zh-TW': copy(
    ['未開始', '進行中', '等待中', '完成', '失敗', '已停止', '已略過'],
    '{{name}}（{{count}}）',
    [
      '加密金鑰',
      '預檢',
      'D1 資料庫',
      'KV 命名空間',
      '佇列',
      'R2 儲存貯體',
      '日誌封存',
      'Worker 設定檔',
    ],
    [
      '部署準備',
      '套件建置',
      'Worker 密鑰',
      '資料庫結構',
      'Worker 設定',
      '萬用字元 DNS',
      'API 部署',
      '自動佈建憑證',
      'Worker 運作檢查',
      '控制平面檢查',
      '租戶初始化',
      '選用整合',
      'UI 部署',
      '日誌封存檢查',
      '發行記錄',
    ]
  ),
  es: copy(
    ['Sin iniciar', 'En curso', 'En espera', 'Terminado', 'Fallido', 'Detenido', 'Omitido'],
    '{{name}} ({{count}})',
    [
      'Claves criptográficas',
      'Comprobaciones previas',
      'Bases de datos D1',
      'Espacios de nombres KV',
      'Colas',
      'Buckets R2',
      'Archivo de registros',
      'Archivos de configuración de Workers',
    ],
    [
      'Preparación del despliegue',
      'Compilación de paquetes',
      'Secretos de Workers',
      'Esquema de base de datos',
      'Configuración de Workers',
      'DNS comodín',
      'Despliegue de la API',
      'Credenciales de aprovisionamiento automático',
      'Comprobación de Workers',
      'Comprobación del plano de control',
      'Inicialización del tenant',
      'Integraciones opcionales',
      'Despliegue de la UI',
      'Comprobación del archivo de registros',
      'Registro de la versión',
    ]
  ),
  pt: copy(
    ['Não iniciado', 'Em execução', 'Aguardando', 'Concluído', 'Falhou', 'Parado', 'Ignorado'],
    '{{name}} ({{count}})',
    [
      'Chaves criptográficas',
      'Verificações prévias',
      'Bancos de dados D1',
      'Namespaces KV',
      'Filas',
      'Buckets R2',
      'Arquivo de logs',
      'Arquivos de configuração dos Workers',
    ],
    [
      'Preparação do deploy',
      'Build dos pacotes',
      'Segredos dos Workers',
      'Schema do banco de dados',
      'Configuração dos Workers',
      'DNS curinga',
      'Deploy da API',
      'Credenciais de provisionamento automático',
      'Verificação dos Workers',
      'Verificação do plano de controle',
      'Inicialização do tenant',
      'Integrações opcionais',
      'Deploy da UI',
      'Verificação do arquivo de logs',
      'Registro da versão',
    ]
  ),
  fr: copy(
    ['Non démarré', 'En cours', 'En attente', 'Terminé', 'Échec', 'Arrêté', 'Ignoré'],
    '{{name}} ({{count}})',
    [
      'Clés cryptographiques',
      'Vérifications préalables',
      'Bases de données D1',
      'Espaces de noms KV',
      'Files d’attente',
      'Buckets R2',
      'Archive des journaux',
      'Fichiers de configuration des Workers',
    ],
    [
      'Préparation du déploiement',
      'Compilation des paquets',
      'Secrets des Workers',
      'Schéma de base de données',
      'Configuration des Workers',
      'DNS générique',
      'Déploiement de l’API',
      'Identifiants de provisionnement automatique',
      'Vérification des Workers',
      'Vérification du plan de contrôle',
      'Initialisation du tenant',
      'Intégrations facultatives',
      'Déploiement de l’UI',
      'Vérification de l’archive des journaux',
      'Enregistrement de la version',
    ]
  ),
  de: copy(
    ['Nicht gestartet', 'Läuft', 'Wartet', 'Fertig', 'Fehlgeschlagen', 'Gestoppt', 'Übersprungen'],
    '{{name}} ({{count}})',
    [
      'Kryptografische Schlüssel',
      'Vorabprüfungen',
      'D1-Datenbanken',
      'KV-Namespaces',
      'Queues',
      'R2-Buckets',
      'Log-Archiv',
      'Worker-Konfigurationsdateien',
    ],
    [
      'Deployment-Vorbereitung',
      'Paket-Build',
      'Worker-Secrets',
      'Datenbankschema',
      'Worker-Konfiguration',
      'Wildcard-DNS',
      'API-Deployment',
      'Zugangsdaten für die automatische Bereitstellung',
      'Worker-Prüfung',
      'Control-Plane-Prüfung',
      'Tenant-Initialisierung',
      'Optionale Integrationen',
      'UI-Deployment',
      'Log-Archiv-Prüfung',
      'Release-Eintrag',
    ]
  ),
  ko: copy(
    ['시작 전', '실행 중', '대기 중', '완료', '실패', '중지됨', '건너뜀'],
    '{{name}} ({{count}})',
    [
      '암호화 키',
      '사전 확인',
      'D1 데이터베이스',
      'KV 네임스페이스',
      '큐',
      'R2 버킷',
      '로그 아카이브',
      'Worker 설정 파일',
    ],
    [
      '배포 준비',
      '패키지 빌드',
      'Worker 시크릿',
      '데이터베이스 스키마',
      'Worker 설정',
      '와일드카드 DNS',
      'API 배포',
      '자동 프로비저닝 자격 증명',
      'Worker 동작 확인',
      '컨트롤 플레인 확인',
      '테넌트 초기화',
      '선택적 연동',
      'UI 배포',
      '로그 아카이브 확인',
      '릴리스 기록',
    ]
  ),
  ru: copy(
    ['Не начато', 'Выполняется', 'Ожидание', 'Готово', 'Ошибка', 'Остановлено', 'Пропущено'],
    '{{name}} ({{count}})',
    [
      'Криптографические ключи',
      'Предварительные проверки',
      'Базы данных D1',
      'Пространства имён KV',
      'Очереди',
      'Бакеты R2',
      'Архив журналов',
      'Файлы конфигурации Workers',
    ],
    [
      'Подготовка развертывания',
      'Сборка пакетов',
      'Секреты Workers',
      'Схема базы данных',
      'Конфигурация Workers',
      'Wildcard DNS',
      'Развертывание API',
      'Учётные данные автоматического выделения',
      'Проверка Workers',
      'Проверка Control Plane',
      'Инициализация тенанта',
      'Дополнительные интеграции',
      'Развертывание UI',
      'Проверка архива журналов',
      'Запись релиза',
    ]
  ),
  id: copy(
    ['Belum dimulai', 'Berjalan', 'Menunggu', 'Selesai', 'Gagal', 'Dihentikan', 'Dilewati'],
    '{{name}} ({{count}})',
    [
      'Kunci kriptografi',
      'Pemeriksaan awal',
      'Database D1',
      'Namespace KV',
      'Antrean',
      'Bucket R2',
      'Arsip log',
      'File konfigurasi Worker',
    ],
    [
      'Persiapan deployment',
      'Build paket',
      'Secret Worker',
      'Skema database',
      'Konfigurasi Worker',
      'DNS wildcard',
      'Deployment API',
      'Kredensial provisioning otomatis',
      'Pemeriksaan Worker',
      'Pemeriksaan Control Plane',
      'Inisialisasi tenant',
      'Integrasi opsional',
      'Deployment UI',
      'Pemeriksaan arsip log',
      'Catatan rilis',
    ]
  ),
};

/**
 * Portuguese Translations for Authrim Setup Tool
 * Traduções em português
 */

import type { Translations } from '../types.js';
import { awsGuidedEn } from './aws-guided.js';

const pt: Translations = {
  // Language selection
  'language.select': 'Select language / 言語を選択 / 选择语言',
  'language.selected': 'Idioma: {{language}}',

  // Banner
  'banner.title': 'Configuração do Authrim',
  'banner.subtitle': 'Provedor OIDC no Cloudflare Workers',
  'banner.exitHint': 'Pressione Ctrl+C a qualquer momento para sair',

  // Mode selection
  'mode.prompt': 'Escolha o método de configuração',
  'mode.quick': 'Web UI (Recomendado)',
  'mode.quickDesc': 'Configuração interativa no seu navegador',
  'mode.advanced': 'Modo CLI',
  'mode.advancedDesc': 'Configuração interativa no terminal',

  // Startup menu
  'startup.description': 'Configure o Provedor OIDC Authrim no Cloudflare Workers.',
  'startup.cancel': 'Cancelar',
  'startup.cancelDesc': 'Sair da configuração',
  'startup.cancelled': 'Configuração cancelada.',
  'startup.resumeLater': 'Para continuar depois:',

  // Main menu
  'menu.prompt': 'O que você gostaria de fazer?',
  'menu.quick': 'Configuração Rápida',
  'menu.quickDesc': 'Implante o Authrim com configuração mínima',
  'menu.custom': 'Configuração Personalizada',
  'menu.customDesc': 'Configure todas as opções passo a passo',

  // Setup titles
  'quick.title': '⚡ Configuração Rápida',
  'custom.title': '🔧 Configuração Personalizada',
  'menu.manage': 'Ver Ambientes Existentes',
  'menu.manageDesc': 'Ver, inspecionar ou excluir ambientes existentes',
  'menu.load': 'Carregar Configuração Existente',
  'menu.loadDesc': 'Retomar configuração do authrim-config.json',
  'menu.exit': 'Sair',
  'menu.exitDesc': 'Sair da configuração',
  'menu.goodbye': 'Até logo!',

  // Update check
  'update.checking': 'Verificando atualizações...',
  'update.available': 'Atualização disponível: {{localVersion}} → {{remoteVersion}}',
  'update.prompt': 'O que você gostaria de fazer?',
  'update.continue': 'Continuar com a versão atual ({{version}})',
  'update.continueDesc': 'Usar o código fonte existente',
  'update.update': 'Atualizar para a última versão ({{version}})',
  'update.updateDesc': 'Baixar e substituir pela nova versão',
  'update.cancel': 'Cancelar',
  'update.cancelled': 'Cancelado.',
  'update.current': 'Usando código fonte do Authrim (v{{version}})',

  // Source download
  'source.downloading': 'Baixando código fonte...',
  'source.downloaded': 'Código fonte baixado ({{version}})',
  'source.extracting': 'Extraindo código fonte...',
  'source.installing': 'Instalando dependências (isso pode levar alguns minutos)...',
  'source.installed': 'Dependências instaladas',
  'source.installFailed': 'Falha ao instalar dependências',
  'source.installManually': 'Você pode tentar instalar manualmente:',
  'source.notInSourceDir': 'Código fonte do Authrim não encontrado',
  'source.downloadPrompt': 'Baixar código fonte em {{path}}?',
  'source.downloadOption': 'Baixar código fonte',
  'source.downloadOptionDesc': 'Baixar última versão',
  'source.exitOption': 'Sair',
  'source.exitOptionDesc': 'Sair da configuração',
  'source.cloneManually': 'Para clonar manualmente:',
  'source.directoryExists':
    'O diretório {{path}} existe mas não é um código fonte válido do Authrim',
  'source.replaceOption': 'Substituir por novo download',
  'source.replaceOptionDesc': 'Remover {{path}} e baixar a última versão',
  'source.differentOption': 'Usar diretório diferente',
  'source.differentOptionDesc': 'Especificar outro local',
  'source.enterPath': 'Digite o caminho do diretório:',
  'source.updateFailed': 'Falha na atualização',
  'source.downloadFailed': 'Falha no download',
  'source.verificationWarnings': 'Avisos de verificação da estrutura do código:',

  // WSL Environment
  'wsl.detected': 'Ambiente WSL detectado',
  'wsl.cliOnly': 'Web UI não disponível no WSL. Usando modo CLI.',
  'wsl.explanation': 'Para acessar a Web UI pelo navegador do Windows, o servidor precisa',
  'wsl.explanationCont': 'vincular-se a 0.0.0.0 em vez de localhost.',
  'wsl.securityNote': 'Nota de segurança:',
  'wsl.securityWarning': 'Isso tornará o servidor acessível de outros dispositivos na sua rede.',
  'wsl.trustedNetworkOnly': 'Use apenas em redes confiáveis.',
  'wsl.bindPrompt': 'Vincular a 0.0.0.0 para acesso do Windows? (y/N):',
  'wsl.bindingToAll': 'Vinculando a 0.0.0.0',
  'wsl.usingLocalhost': 'Usando localhost (apenas interno do WSL)',

  // Prerequisites
  'prereq.checking': 'Verificando status do wrangler...',
  'prereq.wranglerNotInstalled': 'wrangler não está instalado',
  'prereq.wranglerInstallHint': 'Execute o seguinte comando para instalar:',
  'prereq.notLoggedIn': 'Não conectado ao Cloudflare',
  'prereq.loginHint': 'Execute o seguinte comando para autenticar:',
  'prereq.loggedInAs': 'Conectado ao Cloudflare ({{email}})',
  'prereq.authenticated': 'Conectado ao Cloudflare',
  'prereq.checkFailed': 'Falha ao verificar o wrangler',
  'prereq.accountId': 'ID da Conta: {{accountId}}',

  // Environment
  'env.prompt': 'Digite o nome do ambiente',
  'env.prod': 'Produção',
  'env.prodDesc': 'Para uso em produção',
  'env.staging': 'Staging',
  'env.stagingDesc': 'Para testes antes da produção',
  'env.dev': 'Desenvolvimento',
  'env.devDesc': 'Para desenvolvimento local',
  'env.custom': 'Personalizado',
  'env.customDesc': 'Digite um nome de ambiente personalizado',
  'env.customPrompt': 'Digite nome de ambiente personalizado',
  'env.customValidation':
    'Apenas letras minúsculas, números e hífens são permitidos (ex: prod, main, tokyo, acme-dev)',
  'env.detected': 'Ambientes Detectados:',
  'env.selectExisting': 'Selecionar ambiente existente',
  'env.createNew': 'Criar novo ambiente',
  'env.createNewDesc': 'Configurar um novo ambiente',
  'env.checking': 'Verificando ambientes existentes...',
  'env.alreadyExists': 'O ambiente "{{env}}" já existe',
  'env.existingResources': 'Recursos existentes:',
  'env.workers': 'Workers: {{count}}',
  'env.d1Databases': 'Bancos de dados D1: {{count}}',
  'env.kvNamespaces': 'Namespaces KV: {{count}}',
  'env.chooseAnother':
    'Por favor, escolha outro nome ou use "{{command}} manage" para excluí-lo primeiro.',
  'env.available': 'Nome do ambiente disponível',
  'env.checkFailed': 'Não foi possível verificar ambientes existentes (continuando mesmo assim)',
  'env.noEnvFound': 'Nenhum ambiente Authrim encontrado.',

  // Region
  'region.prompt': 'Selecione a região',
  'region.auto': 'Automático (mais próximo)',
  'region.autoDesc': 'Deixar o Cloudflare escolher a região mais próxima',
  'region.wnam': 'América do Norte (Oeste)',
  'region.wnamDesc': 'Oeste da América do Norte',
  'region.enam': 'América do Norte (Leste)',
  'region.enamDesc': 'Leste da América do Norte',
  'region.weur': 'Europa (Oeste)',
  'region.weurDesc': 'Europa Ocidental',
  'region.eeur': 'Europa (Leste)',
  'region.eeurDesc': 'Europa Oriental',
  'region.apac': 'Ásia Pacífico',
  'region.apacDesc': 'Região Ásia Pacífico',
  'region.oceania': 'Oceania',
  'region.oceaniaDesc': 'Austrália e Ilhas do Pacífico',
  'region.euJurisdiction': 'Jurisdição UE (conformidade GDPR)',
  'region.euJurisdictionDesc': 'Dados armazenados na UE',

  // UI deployment
  'ui.prompt': 'Método de implantação da UI',
  'ui.pagesOption': 'Cloudflare Workers',
  'ui.pagesDesc': 'Implantar no Cloudflare Workers (recomendado)',
  'ui.customOption': 'Domínio personalizado',
  'ui.customDesc': 'Usar sua própria hospedagem',
  'ui.skipOption': 'Pular',
  'ui.skipDesc': 'Pular implantação da UI',
  'ui.customPrompt': 'Digite URL personalizada da UI',

  // Domain
  'domain.prompt': 'Configurar domínio personalizado?',
  'domain.workersDevOption': 'Usar domínio workers.dev',
  'domain.workersDevDesc': 'Usar domínio padrão do Cloudflare',
  'domain.customOption': 'Configurar domínio personalizado',
  'domain.customDesc': 'Usar seu próprio domínio',
  'domain.customPrompt': 'Digite domínio personalizado (ex: auth.exemplo.com)',
  'domain.customValidation': 'Por favor, digite um domínio válido (ex: auth.exemplo.com)',
  'domain.checkZoneButton': 'Verificar zona',
  'domain.checkingZone': 'Verificando zona do Cloudflare para {{domain}}...',
  'domain.zoneFound': "Zona '{{zone}}' encontrada (status: {{status}})",
  'domain.zoneNotFound': "Zona '{{zone}}' não encontrada na sua conta Cloudflare",
  'domain.zoneNotFoundHint':
    'O roteamento de domínio personalizado requer que a zona seja adicionada ao Cloudflare primeiro.',
  'domain.zoneCheckFailed': 'Não foi possível verificar a zona',
  'domain.zoneCheckSkipped': 'Verificação de zona ignorada, continuando com a configuração...',
  'domain.continueWithoutZone': 'Continuar sem verificação de zona?',
  'domain.configureBinding': 'Configurar vinculação de domínio personalizado para Workers',
  'domain.configureBindingDesc':
    'Atribui o domínio base diretamente ao Worker router para que a Cloudflare gerencie DNS e certificado TLS. Os subdomínios de tenant continuam usando roteamento curinga.',
  'domain.customHostnamesDesc':
    'Automatize os domínios personalizados dos tenants com Cloudflare Custom Hostnames.',
  'domain.customHostnamesPrivacy':
    'O token é mantido apenas em um arquivo secreto local e enviado como segredo do Worker; não é salvo no D1, KV ou na configuração.',
  'domain.customHostnamesPrompt': 'Ativar a automação do Cloudflare Custom Hostnames?',
  'domain.action.retryCheck': 'Verificar novamente',
  'domain.action.reloadPage': 'Recarregar página',
  'domain.action.openCloudflareDashboard': 'Abrir painel do Cloudflare',
  'domain.prereq.reviewTitle': 'A verificação de domínio personalizado precisa de revisão',
  'domain.prereq.reviewBody':
    'Se você pretende usar um domínio personalizado, tente novamente após recarregar a página ou atualizar o login do Cloudflare.',
  'domain.diagnostic.zone_found.title': 'A zona do Cloudflare está pronta',
  'domain.diagnostic.zone_found.body':
    'A zona "{{zone}}" está disponível na sua conta do Cloudflare.',
  'domain.diagnostic.zone_found.next':
    'Você pode continuar com a configuração do binding de domínio personalizado.',
  'domain.diagnostic.not_logged_in.title': 'É necessário fazer login no Cloudflare',
  'domain.diagnostic.not_logged_in.body':
    'O Authrim não conseguiu confirmar um login no Cloudflare para esta verificação de zona.',
  'domain.diagnostic.not_logged_in.next':
    '1. Execute `{{command}}` no terminal.\n2. Recarregue esta página.\n3. Verifique a zona novamente.',
  'domain.diagnostic.token_unavailable.title': 'Não foi possível carregar o token do Cloudflare',
  'domain.diagnostic.token_unavailable.body':
    'O login do Wrangler parece existir, mas o token da API necessário para acessar a zona ainda não está disponível.',
  'domain.diagnostic.token_unavailable.next':
    '1. Recarregue esta página e verifique novamente.\n2. Se continuar falhando, execute `{{command}}` outra vez.\n3. Depois, repita a verificação da zona.',
  'domain.diagnostic.zone_read_forbidden.title': 'O acesso à lista de zonas está limitado',
  'domain.diagnostic.zone_read_forbidden.body':
    'O token atual do Cloudflare não consegue ler a lista de zonas. Zonas existentes ainda podem funcionar, mas a verificação automática e a ajuda de DNS ficarão limitadas.',
  'domain.diagnostic.zone_read_forbidden.next':
    '1. Verifique novamente primeiro.\n2. Se continuar falhando, execute `{{command}}` outra vez.\n3. Confirme que o token possui permissão Zone:Read.\n4. Se a zona já existir, você pode continuar manualmente.',
  'domain.diagnostic.zone_not_found.title': 'A zona não foi encontrada nesta conta',
  'domain.diagnostic.zone_not_found.body':
    'O Cloudflare respondeu, mas a zona "{{zone}}" não está visível na conta atual.',
  'domain.diagnostic.zone_not_found.next':
    '1. Confirme que a zona exista na conta do Cloudflare em uso.\n2. Se necessário, troque de conta ou abra o painel do Cloudflare.\n3. Depois, verifique a zona novamente.',
  'domain.diagnostic.api_error.title': 'A verificação da API do Cloudflare falhou',
  'domain.diagnostic.api_error.body':
    'O Cloudflare retornou uma resposta inesperada ao verificar esta zona.',
  'domain.diagnostic.api_error.next':
    'Tente verificar novamente primeiro. Se continuar falhando, recarregue esta página e tente outra vez.',
  'domain.diagnostic.network_error.title': 'A verificação de rede com o Cloudflare falhou',
  'domain.diagnostic.network_error.body':
    'A verificação da zona não pôde ser concluída porque o Cloudflare ou a rede não responderam como esperado.',
  'domain.diagnostic.network_error.next':
    'Tente verificar novamente primeiro. Se continuar falhando, recarregue esta página e tente outra vez.',
  'domain.issuerUrl': 'URL do Emissor: {{url}}',
  'domain.apiDomain': 'Domínio API / Emissor (ex: auth.exemplo.com)',
  'domain.loginUiDomain': 'Domínio UI de Login (Enter para pular)',
  'domain.adminUiDomain': 'Domínio UI de Admin (Enter para pular)',
  'domain.baseDomainDepthError':
    'Base Domain deve ser o domínio pai usado pelas URLs dos locatários. "{{hostname}}" possui rótulos demais antes do domínio registrado.',
  'domain.uiDomainDepthError':
    'O domínio de {{label}} "{{hostname}}" é profundo demais para o modelo de domínio de locatário padrão.',
  'domain.suggestedHost': 'Host sugerido: {{hostname}}',
  'domain.uiRequiresOwnRoute':
    'O domínio personalizado de {{label}} requer sua própria rota de Worker.',
  'domain.enterDomains':
    'Digite domínios personalizados (deixe vazio para usar padrões do Cloudflare)',
  'domain.singleTenantNote': 'No modo single-tenant, URL do Emissor = domínio API',
  'domain.usingWorkersDev': '(usando domínio workers.dev do Cloudflare)',
  'web.form.multiTenantEnable': 'Ativar modo multi-tenant',
  'web.form.multiTenantHint': 'Criar subdomínios de tenant sob seu domínio personalizado',
  'web.form.multiTenantExamples': 'Exemplos de URL de tenant',
  'web.form.multiTenantExampleDefaultOmitted': 'Tenant padrão com nome omitido: {{url}}',
  'web.form.multiTenantExampleDefaultIncluded': 'Tenant padrão com nome explícito: {{url}}',
  'web.form.multiTenantExampleOther': 'Tenant não padrão: {{url}}',

  // Database
  'db.title': 'Configuração do Banco de Dados',
  'db.regionWarning': 'A região do banco de dados não pode ser alterada após a criação.',
  'db.coreDescription': 'BD da plataforma: Armazena metadados e auditoria sem PII',
  'db.coreRegion': 'Região do Banco de Dados Core',
  'db.piiDescription': 'BD PII da plataforma: Armazena auditoria PII e dados anonimizados',
  'db.piiNote': 'Considere seus requisitos de proteção de dados.',
  'db.piiRegion': 'Região do Banco de Dados PII',
  'db.creating': 'Criando banco de dados...',
  'db.created': 'Banco de dados criado: {{name}}',
  'db.existing': 'Usando banco de dados existente: {{name}}',
  'db.error': 'Falha ao criar banco de dados',
  'db.locationHints': 'Dicas de Localização',
  'db.jurisdictionCompliance': 'Jurisdição (Conformidade)',

  // KV
  'kv.creating': 'Criando namespace KV...',
  'kv.created': 'Namespace KV criado: {{name}}',
  'kv.existing': 'Usando namespace KV existente: {{name}}',
  'kv.error': 'Falha ao criar namespace KV',

  // Queue
  'queue.creating': 'Criando fila...',
  'queue.created': 'Fila criada: {{name}}',
  'queue.existing': 'Usando fila existente: {{name}}',
  'queue.error': 'Falha ao criar fila',

  // R2
  'r2.creating': 'Criando bucket R2...',
  'r2.created': 'Bucket R2 criado: {{name}}',
  'r2.existing': 'Usando bucket R2 existente: {{name}}',
  'r2.error': 'Falha ao criar bucket R2',

  // Keys
  'keys.generating': 'Gerando chaves criptográficas...',
  'keys.generated': 'Chaves geradas ({{path}})',
  'keys.existing': 'Chaves já existem para o ambiente "{{env}}"',
  'keys.existingWarning': 'Chaves existentes serão sobrescritas.',
  'keys.replaced':
    'As chaves existentes foram substituídas após confirmar que o ambiente estava disponível.',
  'keys.error': 'Falha ao gerar chaves',
  'keys.regeneratePrompt': 'Regenerar chaves?',
  'keys.regenerateWarning': 'Isso invalidará todos os tokens existentes!',

  // Config
  'config.saving': 'Salvando configuração...',
  'config.saved': 'Configuração salva em {{path}}',
  'config.error': 'Falha ao salvar configuração',
  'config.path': 'Caminho da configuração',
  'config.summary': 'Resumo da Configuração',
  'config.infrastructure': 'Infraestrutura:',
  'config.environment': 'Ambiente:',
  'config.workerPrefix': 'Prefixo do Worker:',
  'config.profile': 'Perfil:',
  'config.tenantIssuer': 'Tenant e Emissor:',
  'config.mode': 'Modo:',
  'config.multiTenant': 'Multi-tenant',
  'config.singleTenant': 'Single-tenant',
  'config.baseDomain': 'Domínio Base:',
  'config.issuerFormat': 'Formato do Emissor:',
  'config.issuerUrl': 'URL do Emissor:',
  'config.defaultTenant': 'Tenant Padrão:',
  'config.displayName': 'Nome de Exibição:',
  'config.publicUrls': 'URLs Públicas:',
  'config.apiRouter': 'Roteador API:',
  'config.loginUi': 'UI de Login:',
  'config.adminUi': 'UI de Admin:',
  'config.components': 'Componentes:',
  'config.featureFlags': 'Flags de Recursos:',
  'config.emailSettings': 'Email:',
  'config.oidcSettings': 'Configurações OIDC:',
  'config.accessTtl': 'TTL do Access Token:',
  'config.refreshTtl': 'TTL do Refresh Token:',
  'config.authCodeTtl': 'TTL do Auth Code:',
  'config.pkceRequired': 'PKCE Obrigatório:',
  'config.sharding': 'Sharding:',
  'config.authCodeShards': 'Auth Code:',
  'config.refreshTokenShards': 'Refresh Token:',
  'config.database': 'Banco de Dados:',
  'config.coreDb': 'BD Core:',
  'config.piiDb': 'BD PII:',
  'config.enabled': 'Habilitado',
  'config.disabled': 'Desabilitado',
  'config.standard': '(padrão)',
  'config.notConfigured': 'Não configurado (configurar depois)',
  'config.yes': 'Sim',
  'config.no': 'Não',
  'config.shards': 'shards',
  'config.sec': 'seg',
  'config.automatic': 'Automático',
  'config.d1Routing': 'Roteamento D1:',
  'config.placement': 'Posicionamento:',
  'config.provisioning': 'Provisionamento:',
  'config.uiEnvNoApi': 'O ui.env será criado depois que uma URL de API for configurada.',
  'config.wranglerConfigsSaved': '{{count}} configurações mestre do wrangler.toml salvas',
  'config.wranglerConfigsPartial': 'Algumas configurações do wrangler não puderam ser salvas',
  'config.wranglerConfigsSyncing': 'Sincronizando configurações do wrangler com os pacotes...',
  'config.wranglerConfigsSynced':
    'Configurações do wrangler sincronizadas com {{count}} componentes',
  'config.wranglerConfigsSyncFailed': 'Falha ao sincronizar as configurações do wrangler',

  // Deploy
  'deploy.prompt': 'Iniciar configuração com esta configuração?',
  'deploy.starting': 'Executando Configuração...',
  'deploy.building': 'Compilando pacotes...',
  'deploy.deploying': 'Implantando no Cloudflare...',
  'deploy.success': 'Configuração concluída!',
  'deploy.error': 'Falha na implantação',
  'deploy.skipped': 'Implantação pulada',
  'deploy.component': 'Implantando {{component}}...',
  'deploy.uploadingSecrets': 'Enviando segredos...',
  'deploy.secretsUploaded': 'Segredos enviados',
  'deploy.runningMigrations': 'Executando migrações do banco de dados...',
  'deploy.migrationsComplete': 'Migrações concluídas',
  'deploy.deployingWorker': 'Implantando worker {{name}}...',
  'deploy.workerDeployed': 'Worker implantado: {{name}}',
  'deploy.deployingUI': 'Implantando UI...',
  'deploy.uiDeployed': 'UI implantada',
  'deploy.creatingResources': 'Criando recursos do Cloudflare...',
  'deploy.resourcesFailed': 'Falha ao criar recursos',
  'deploy.continueWithout':
    'Continuar sem provisionamento? (você precisará criar recursos manualmente)',
  'deploy.emailSecretsSaved': 'Segredos de email salvos em {{path}}',
  'deploy.confirmStart': 'Iniciar implantação?',
  'deploy.confirmDryRun': 'Executar implantação em modo de teste?',
  'deploy.cancelled': 'Implantação cancelada.',
  'deploy.wranglerChanged': 'Como você quer lidar com essas alterações?',
  'deploy.wranglerKeep': '📝 Manter alterações manuais (implantar como está)',
  'deploy.wranglerBackup': '💾 Fazer backup e sobrescrever com master',
  'deploy.wranglerOverwrite': '⚠️ Sobrescrever com master (perder alterações)',
  'deploy.initialProvisioningFailed':
    'O provisionamento do Cloudflare não foi concluído. Nenhum bloqueio de ambiente foi criado; execute init novamente para retomar com segurança.',

  // Email provider
  'email.title': 'Provedor de Email',
  'email.description': 'Configure o envio de email para links mágicos e códigos de verificação.',
  'email.prompt': 'Configurar provedor de email agora?',
  'email.resendOption': 'Resend',
  'email.resendDesc': 'API de email moderna para desenvolvedores',
  'email.sesOption': 'AWS SES',
  'email.sesDesc': 'Amazon Simple Email Service',
  'email.smtpOption': 'SMTP',
  'email.smtpDesc': 'Servidor SMTP genérico',
  'email.skipOption': 'Nenhum (configurar depois)',
  'email.skipDesc': 'Pular configuração de email',
  'email.apiKeyPrompt': 'Chave API do Resend',
  'email.apiKeyHint': 'Obtenha sua chave API em: https://resend.com/api-keys',
  'email.domainHint': 'Configure o domínio em: https://resend.com/domains',
  'email.apiKeyRequired': 'Chave API é obrigatória',
  'email.apiKeyWarning': 'Aviso: Chaves API do Resend geralmente começam com "re_"',
  'email.fromAddressPrompt': 'Endereço de email do remetente',
  'email.fromAddressValidation': 'Por favor, digite um endereço de email válido',
  'email.fromNamePrompt': 'Nome de exibição do remetente (opcional)',
  'email.domainVerificationRequired':
    'Verificação de domínio necessária para enviar do seu próprio domínio.',
  'email.seeDocumentation': 'Veja: https://resend.com/docs/dashboard/domains/introduction',
  'email.provider': 'Provedor:',
  'email.fromAddress': 'Endereço do Remetente:',
  'email.fromName': 'Nome do Remetente:',

  // SMS provider
  'sms.prompt': 'Configurar provedor de SMS?',
  'sms.twilioOption': 'Twilio',
  'sms.twilioDesc': 'SMS via Twilio',
  'sms.skipOption': 'Nenhum (configurar depois)',
  'sms.skipDesc': 'Pular configuração de SMS',
  'sms.accountSidPrompt': 'Account SID do Twilio',
  'sms.authTokenPrompt': 'Auth Token do Twilio',
  'sms.fromNumberPrompt': 'Número de telefone do remetente',

  // Social providers
  'social.prompt': 'Configurar provedores de login social?',
  'social.googleOption': 'Google',
  'social.googleDesc': 'Entrar com Google',
  'social.githubOption': 'GitHub',
  'social.githubDesc': 'Entrar com GitHub',
  'social.appleOption': 'Apple',
  'social.appleDesc': 'Entrar com Apple',
  'social.microsoftOption': 'Microsoft',
  'social.microsoftDesc': 'Entrar com Microsoft',
  'social.skipOption': 'Nenhum (configurar depois)',
  'social.skipDesc': 'Pular configuração de login social',
  'social.clientIdPrompt': 'Client ID',
  'social.clientSecretPrompt': 'Client Secret',

  // Cloudflare API Token
  'cf.apiTokenPrompt': 'Digite o Token API do Cloudflare',
  'cf.apiTokenValidation': 'Por favor, digite um Token API válido',
  'cf.apiTokenCreationMethod': 'Como você deseja criar o token de API?',
  'cf.apiTokenCreateFromLink': 'Criar por um link pré-configurado (recomendado)',
  'cf.apiTokenCreateFromLinkDesc':
    'Abrir o Cloudflare com a permissão e a zona necessárias já selecionadas',
  'cf.apiTokenCreateManually': 'Criar manualmente',
  'cf.apiTokenCreateManuallyDesc':
    'Revisar a permissão necessária e configurar o token por conta própria',
  'cf.apiTokenTemplateUrl': 'URL de criação do token Cloudflare:',
  'cf.apiTokenTemplateOpenPrompt': 'Pressione Enter para abrir o Cloudflare no navegador',
  'cf.apiTokenTemplateOpened': 'Página de criação do token Cloudflare aberta',
  'cf.apiTokenTemplateOpenFailed':
    'Não foi possível abrir o navegador. Abra a URL abaixo manualmente.',
  'cf.apiTokenManualTitle': 'Crie um token de API de usuário com as configurações a seguir:',
  'cf.apiTokenManualType': 'Use um API Token, não a Global API Key.',
  'cf.apiTokenManualPermission': 'Permissão: Zone > SSL and Certificates > Edit',
  'cf.apiTokenManualResource': 'Recurso da zona: Include > Specific zone > {{zone}}',
  'cf.apiTokenManualLeastPrivilege': 'Não adicione permissões ou zonas não relacionadas.',
  'cf.apiTokenSecretOnce':
    'O segredo do token é exibido apenas uma vez. Copie-o antes de sair do Cloudflare.',
  'cf.apiTokenSelectedZone': 'a zona usada por este ambiente',

  // Tenant configuration
  'tenant.title': 'Modo de Tenant',
  'tenant.multiTenantPrompt':
    'Habilitar modo multi-tenant? (isolamento de tenant baseado em subdomínio)',
  'tenant.multiTenantTitle': 'Configuração de URL Multi-tenant',
  'tenant.multiTenantNote1': 'No modo multi-tenant:',
  'tenant.multiTenantNote2': 'Cada tenant tem um subdomínio: https://{tenant}.{domínio-base}',
  'tenant.multiTenantNote3': 'O domínio base aponta para o Worker roteador',
  'tenant.multiTenantNote4': 'A URL do emissor é construída dinamicamente do header Host',
  'tenant.baseDomainPrompt': 'Domínio base (ex: authrim.com)',
  'tenant.baseDomainRequired': 'Domínio base é obrigatório para modo multi-tenant',
  'tenant.baseDomainValidation': 'Por favor, digite um domínio válido (ex: authrim.com)',
  'tenant.issuerFormat': 'Formato da URL do emissor: https://{tenant}.{{domain}}',
  'tenant.issuerExample': 'Exemplo: https://acme.{{domain}}',
  'tenant.defaultTenantPrompt': 'Nome do tenant padrão (identificador)',
  'tenant.defaultTenantValidation': 'Apenas letras minúsculas, números e hífens são permitidos',
  'tenant.displayNamePrompt': 'Nome de exibição do tenant padrão',
  'tenant.domainSetupHint': 'Deixe vazio para usar workers.dev no modo de tenant único.',
  'tenant.customDomainExamples': 'Com um domínio personalizado:',
  'tenant.nakedDomainExample': 'https://example.com (issuer sem subdomínio do tenant)',
  'tenant.subdomainExample': 'https://acme.example.com (issuer com subdomínio do tenant)',
  'tenant.idRules':
    'O ID do tenant deve ter de 1 a 63 caracteres, começar com letra minúscula e conter apenas minúsculas, números e hífens.',
  'tenant.randomIdHint':
    'Um ID aleatório evita expor nomes de clientes ou empresas na URL do issuer.',
  'tenant.randomIdPrompt': 'Gerar um ID de tenant aleatório? ({{id}})',
  'tenant.initialDisplayName': 'Tenant inicial',
  'tenant.nakedDomainPrompt': 'Usar o domínio base como issuer do tenant principal?',
  'tenant.primaryTenantPrompt':
    'ID do tenant principal para o domínio base (vazio para usar o tenant inicial)',
  'tenant.singleTenantTitle': 'Configuração de URL Single-tenant',
  'tenant.singleTenantNote1': 'No modo single-tenant:',
  'tenant.singleTenantNote2':
    'URL do emissor = domínio personalizado da API (ou workers.dev como fallback)',
  'tenant.singleTenantNote3': 'Todos os clientes compartilham o mesmo emissor',
  'tenant.organizationName': 'Nome da organização (nome de exibição)',
  'tenant.uiDomainTitle': 'Configuração de Domínio de UI',
  'tenant.customUiDomainPrompt': 'Configurar domínios personalizados de UI?',
  'tenant.loginUiDomain': 'Domínio de UI de login (ex: login.exemplo.com)',
  'tenant.adminUiDomain': 'Domínio de UI de admin (ex: admin.exemplo.com)',

  // User ID format
  'userId.title': 'Formato de ID de Usuário',
  'userId.prompt': 'Selecione o formato de ID de usuário',
  'userId.nanoid': 'NanoID (recomendado)',
  'userId.nanoidDesc': 'IDs de 21 caracteres seguros para URL, compactos e seguros',
  'userId.uuid': 'UUID v4',
  'userId.uuidDesc': 'UUIDs padrão de 36 caracteres com hífens',
  'userId.note': 'Nota: Esta configuração não pode ser alterada após a criação de usuários.',
  'userId.selected': 'Formato de ID de usuário: {{format}}',

  // Standard components
  'components.title': 'Componentes padrão',
  'components.note':
    'SAML, Device Flow/CIBA, VC, Login Social e Motor de Políticas são instalados por padrão.',
  'components.samlPrompt': 'Habilitar suporte SAML?',
  'components.vcPrompt': 'Habilitar Credenciais Verificáveis?',
  'components.saml': 'SAML:',
  'components.vc': 'VC:',
  'components.socialLogin': 'Login Social:',
  'components.policyEngine': 'Motor de Políticas:',

  // Feature flags
  'features.title': 'Flags de Recursos',
  'features.queuePrompt': 'Habilitar Cloudflare Queues? (para logs de auditoria)',
  'features.r2Prompt': 'Ativar o armazenamento de objetos Cloudflare R2?',
  'features.queue': 'Fila:',
  'features.r2': 'R2:',

  // OIDC settings
  'oidc.configurePrompt': 'Configurar ajustes OIDC? (TTL de tokens, etc.)',
  'oidc.title': 'Configurações OIDC',
  'oidc.accessTokenTtl': 'TTL do Access Token (seg)',
  'oidc.refreshTokenTtl': 'TTL do Refresh Token (seg)',
  'oidc.authCodeTtl': 'TTL do Authorization Code (seg)',
  'oidc.pkceRequired': 'Exigir PKCE?',
  'oidc.positiveInteger': 'Por favor, digite um número inteiro positivo',

  // Sharding settings
  'sharding.configurePrompt': 'Configurar sharding? (para ambientes de alta carga)',
  'sharding.title': 'Configurações de Sharding',
  'sharding.note': 'Nota: Recomenda-se potência de 2 para número de shards (4, 8, 16, 32, 64, 128)',
  'sharding.authCodeShards': 'Número de shards do Auth Code',
  'sharding.refreshTokenShards': 'Número de shards do Refresh Token',

  // Infrastructure
  'infra.title': 'Infraestrutura (Gerada Automaticamente)',
  'infra.workersNote': 'Os seguintes Workers serão implantados:',
  'infra.router': 'Roteador:',
  'infra.auth': 'Auth:',
  'infra.token': 'Token:',
  'infra.management': 'Gerenciamento:',
  'infra.otherWorkers': '... e outros workers de suporte',
  'infra.defaultEndpoints': 'Endpoints padrão (sem domínio personalizado):',
  'infra.api': 'API:',
  'infra.ui': 'UI:',
  'infra.workersToDeploy': 'Workers a implantar: {{workers}}',
  'infra.defaultApi': 'API padrão: {{url}}',

  // Completion
  'complete.title': 'Configuração Concluída!',
  'complete.summary': 'Seu Provedor OIDC Authrim foi implantado.',
  'complete.issuerUrl': 'URL do Emissor: {{url}}',
  'complete.adminUrl': 'Painel de Admin: {{url}}',
  'complete.uiUrl': 'UI de Login: {{url}}',
  'complete.nextSteps': 'Próximos Passos:',
  'complete.nextStep1': '1. Verifique a implantação visitando a URL do emissor',
  'complete.nextStep2': '2. Configure clientes OAuth no Painel de Admin',
  'complete.nextStep3': '3. Configure domínios personalizados se necessário',
  'complete.warning': 'Lembre-se de manter suas chaves seguras e com backup!',
  'complete.success': 'Configuração concluída com sucesso!',
  'complete.urls': 'URLs:',
  'complete.configLocation': 'Configuração:',
  'complete.keysLocation': 'Chaves:',
  'complete.createdResources': 'Recursos criados:',
  'complete.generatedFiles': 'Arquivos gerados:',
  'complete.automaticStep1': '1. Aplique os esquemas e implante a versão completa:',
  'complete.automaticStep2':
    '2. Quando solicitado, crie e informe um token de bootstrap do Cloudflare de uso único.',
  'complete.automaticStep2Detail':
    'O Setup registra tokens filhos separados diretamente no Control e revoga o token de bootstrap.',
  'complete.manualStep1': '1. Aplique os esquemas e implante com o login OAuth atual do Wrangler:',
  'complete.manualStep2':
    '2. Use o Setup para executar operações de provisionamento pendentes solicitadas pelo Admin.',
  'complete.manualStep2Detail':
    'O provisionamento automático está desativado; nenhum token da API do Cloudflare é armazenado no Control.',

  // Resource provisioning
  'resource.provisioning': 'Provisionando {{resource}}...',
  'resource.provisioned': '{{resource}} provisionado com sucesso',
  'resource.failed': 'Falha ao provisionar {{resource}}',
  'resource.skipped': '{{resource}} pulado',

  // Manage environments
  'manage.title': 'Ambientes Existentes',
  'manage.loading': 'Carregando...',
  'manage.detecting': 'Detectando ambientes...',
  'manage.detected': 'Ambientes Detectados:',
  'manage.noEnvs': 'Nenhum ambiente Authrim encontrado.',
  'manage.selectAction': 'Selecione uma ação',
  'manage.viewDetails': 'Ver Detalhes',
  'manage.viewDetailsDesc': 'Mostrar informações detalhadas dos recursos',
  'manage.deleteEnv': 'Excluir Ambiente',
  'manage.deleteEnvDesc': 'Remover ambiente e recursos',
  'manage.backToMenu': 'Voltar ao Menu Principal',
  'manage.backToMenuDesc': 'Retornar ao menu principal',
  'manage.selectEnv': 'Selecione o ambiente',
  'manage.back': 'Voltar',
  'manage.continueManaging': 'Continuar gerenciando ambientes?',

  // Load config
  'loadConfig.title': 'Carregar Configuração Existente',
  'loadConfig.found': 'Encontrada(s) {{count}} configuração(ões):',
  'loadConfig.new': '(novo)',
  'loadConfig.legacy': '(legado)',
  'loadConfig.legacyDetected': 'Estrutura Legada Detectada',
  'loadConfig.legacyFiles': 'Arquivos legados:',
  'loadConfig.newBenefits': 'Benefícios da nova estrutura:',
  'loadConfig.benefit1': 'Portabilidade do ambiente (zip .authrim/prod/)',
  'loadConfig.benefit2': 'Rastreamento de versão por ambiente',
  'loadConfig.benefit3': 'Estrutura de projeto mais limpa',
  'loadConfig.migratePrompt': 'Você gostaria de migrar para a nova estrutura?',
  'loadConfig.migrateOption': 'Migrar para nova estrutura (.authrim/{env}/)',
  'loadConfig.continueOption': 'Continuar com estrutura legada',
  'loadConfig.migrationComplete': 'Migração concluída com sucesso!',
  'loadConfig.validationPassed': 'Validação aprovada',
  'loadConfig.validationIssues': 'Problemas de validação:',
  'loadConfig.newLocation': 'Nova localização da configuração:',
  'loadConfig.migrationFailed': 'Migração falhou:',
  'loadConfig.continuingLegacy': 'Continuando com estrutura legada...',
  'loadConfig.loadThis': 'Carregar esta configuração',
  'loadConfig.specifyOther': 'Especificar arquivo diferente',
  'loadConfig.noConfigFound': 'Nenhuma configuração encontrada no diretório atual.',
  'loadConfig.tip': 'Dica: Você pode especificar um arquivo de configuração com:',
  'loadConfig.specifyPath': 'Especificar caminho do arquivo',
  'loadConfig.enterPath': 'Digite o caminho do arquivo de configuração',
  'loadConfig.pathRequired': 'Por favor, digite um caminho',
  'loadConfig.fileNotFound': 'Arquivo não encontrado: {{path}}',
  'loadConfig.selectConfig': 'Selecione a configuração para carregar',

  // Common
  'common.yes': 'Sim',
  'common.no': 'Não',
  'common.example': 'Exemplo',
  'common.comingSoon': 'em breve',
  'common.continue': 'Continuar',
  'common.cancel': 'Cancelar',
  'common.skip': 'Pular',
  'common.back': 'Voltar',
  'common.confirm': 'Confirmar',
  'common.error': 'Erro',
  'common.warning': 'Aviso',
  'common.success': 'Sucesso',
  'common.info': 'Info',
  'common.loading': 'Carregando...',
  'common.saving': 'Salvando...',
  'common.processing': 'Processando...',
  'common.done': 'Concluído',
  'common.required': 'Obrigatório',
  'common.optional': 'Opcional',

  // Errors
  'error.generic': 'Ocorreu um erro',
  'error.network': 'Erro de rede',
  'error.timeout': 'Tempo esgotado',
  'error.invalidInput': 'Entrada inválida',
  'error.fileNotFound': 'Arquivo não encontrado',
  'error.permissionDenied': 'Permissão negada',
  'error.configNotFound': 'Configuração não encontrada',
  'error.configInvalid': 'Configuração inválida',
  'error.deployFailed': 'Implantação falhou',
  'error.resourceCreationFailed': 'Falha ao criar recurso',

  // Validation
  'validation.required': 'Este campo é obrigatório',
  'validation.invalidFormat': 'Formato inválido',
  'validation.tooShort': 'Muito curto',
  'validation.tooLong': 'Muito longo',
  'validation.invalidDomain': 'Domínio inválido',
  'validation.invalidEmail': 'Endereço de email inválido',
  'validation.invalidUrl': 'URL inválida',

  // Delete command
  'delete.title': 'Excluir Ambiente',
  'delete.prompt': 'Selecione recursos para excluir',
  'delete.confirm': 'Tem certeza de que deseja excluir "{{env}}"?',
  'delete.confirmPermanent':
    '⚠️ Isso excluirá permanentemente todos os recursos de "{{env}}". Continuar?',
  'delete.deleting': 'Excluindo {{resource}}...',
  'delete.deleted': '{{resource}} excluído',
  'delete.error': 'Falha ao excluir {{resource}}',
  'delete.cancelled': 'Exclusão cancelada',
  'delete.noEnvFound': 'Nenhum ambiente encontrado',
  'delete.selectEnv': 'Selecione o ambiente para excluir',
  'delete.workers': 'Workers',
  'delete.databases': 'Bancos de dados D1',
  'delete.kvNamespaces': 'Namespaces KV',
  'delete.queues': 'Filas',
  'delete.r2Buckets': 'Buckets R2',
  'delete.pages': 'Projetos do Pages',
  'delete.partialSuccess':
    'Os recursos selecionados foram excluídos e o restante do estado do ambiente foi preservado',
  'delete.inventoryUnavailable':
    'A exclusão não foi iniciada porque não foi possível verificar o inventário de recursos da Cloudflare',

  // Info command
  'info.title': 'Informações do Ambiente',
  'info.loading': 'Carregando informações do ambiente...',
  'info.noResources': 'Nenhum recurso encontrado',
  'info.environment': 'Ambiente',
  'info.issuer': 'Emissor',
  'info.workers': 'Workers',
  'info.databases': 'Bancos de dados',
  'info.kvNamespaces': 'Namespaces KV',
  'info.queues': 'Filas',
  'info.r2Buckets': 'Buckets R2',
  'info.status': 'Status',
  'info.deployed': 'Implantado',
  'info.notDeployed': 'Não implantado',

  // Config command
  'configCmd.title': 'Configuração',
  'configCmd.showing': 'Mostrando configuração',
  'configCmd.validating': 'Validando configuração...',
  'configCmd.valid': 'A configuração é válida',
  'configCmd.invalid': 'A configuração é inválida',
  'configCmd.notFound': 'Configuração não encontrada',
  'configCmd.error': 'Erro ao ler configuração',

  // Migrate command
  'migrate.title': 'Migrar para Nova Estrutura',
  'migrate.checking': 'Verificando status da migração...',
  'migrate.noLegacyFound': 'Nenhuma estrutura legada encontrada',
  'migrate.legacyFound': 'Estrutura legada detectada',
  'migrate.prompt': 'Migrar para nova estrutura?',
  'migrate.migrating': 'Migrando...',
  'migrate.success': 'Migração bem-sucedida',
  'migrate.cancelled': 'Migração cancelada.',
  'migrate.error': 'Migração falhou',
  'migrate.dryRun': 'Execução de teste - nenhuma alteração feita',
  'migrate.backup': 'Criando backup...',
  'migrate.backupCreated': 'Backup criado em {{path}}',

  // Security configuration
  'security.title': 'Configurações de Segurança',
  'security.description':
    'Configure as configurações de proteção de dados. Estas não podem ser alteradas após o armazenamento inicial dos dados.',
  'security.piiEncryption': 'Criptografia de PII',
  'security.piiEncryptionEnabled': 'Criptografia a nível de aplicação (Recomendado)',
  'security.piiEncryptionEnabledDesc':
    'Criptografar dados PII a nível de aplicação (recomendado para D1)',
  'security.piiEncryptionDisabled': 'Apenas criptografia a nível de banco de dados',
  'security.piiEncryptionDisabledDesc': 'Usar criptografia do BD gerenciado (para Aurora, etc.)',
  'security.domainHash': 'Hash de Domínio de Email',
  'security.domainHashEnabled': 'Ativar hash de domínio (Recomendado)',
  'security.domainHashEnabledDesc':
    'Aplicar hash em domínios de email para privacidade em análises',
  'security.domainHashDisabled': 'Armazenar domínios em texto simples',
  'security.domainHashDisabledDesc': 'Armazenar domínios de email sem hash',
  'security.warning':
    '⚠️ Estas configurações não podem ser alteradas após o armazenamento dos dados',

  // Manage command
  'manage.commandTitle': 'Gerenciador de Ambientes Authrim',

  // Web UI specific
  'web.title': 'Configuração do Authrim',
  'web.subtitle': 'Provedor OIDC no Cloudflare Workers',
  'web.loading': 'Carregando...',
  'web.error': 'Ocorreu um erro',
  'web.retry': 'Tentar novamente',
  'web.languageSelector': 'Idioma',
  'web.darkMode': 'Escuro',
  'web.lightMode': 'Claro',
  'web.systemMode': 'Sistema',

  // Web UI cloud platform selection
  'web.platform.title': 'Escolha uma plataforma de nuvem',
  'web.platform.description': 'Escolha a nuvem em que deseja configurar o Authrim.',
  'web.platform.cloudflareAction': 'Configurar na Cloudflare',
  'web.platform.cloudflareDescription': 'Configure o Authrim no Cloudflare Workers.',
  'web.platform.awsAction': 'Configurar na AWS',
  'web.platform.development': 'Em desenvolvimento',
  'web.platform.awsScope': 'Atualmente compatível apenas com SAML DR',
  'web.platform.choose': 'Selecionar',
  'web.platform.back': 'Voltar à seleção de nuvem',
  'web.platform.awsTitle': 'Preparar SAML DR na AWS',
  'web.platform.awsDescription':
    'Prepare um ambiente de recuperação do IdP SAML para uma indisponibilidade da Cloudflare.',
  'web.platform.awsGuide':
    'Os comandos de configuração da AWS permitem verificar os pré-requisitos e planejar a implantação. A configuração pelo navegador está em desenvolvimento.',
  'web.platform.awsPrerequisites':
    'Prepare uma conta AWS, uma região e um perfil para entrar com a função dedicada.',
  'web.platform.awsCommand': 'Comando de verificação de pré-requisitos',
  'web.platform.awsCommandNote':
    'Substitua o ID da conta e o nome do perfil pelos da sua configuração AWS.',
  'web.platform.targetPending': 'Não selecionado',
  'web.platform.chooseCloudflare': 'Continuar para a configuração da Cloudflare',

  // Web UI Prerequisites
  'web.prereq.title': 'Preparar',
  'web.prereq.checking': 'Verificando...',
  'web.prereq.checkingRequirements': 'Verificando requisitos do sistema...',
  'web.prereq.ready': 'Pronto',
  'web.prereq.wranglerInstalled': 'Wrangler instalado',
  'web.prereq.workersPlanPaid': 'Plano pago do Workers: sim',
  'web.prereq.workersPlanFree': 'Plano pago do Workers: não (plano gratuito)',
  'web.prereq.loggedInAs': 'Conectado como {{email}}',

  // Web UI Top Menu
  'web.menu.title': 'Começar',
  'web.menu.subtitle': 'Escolha uma opção para continuar:',
  'web.menu.newSetup': 'Nova Configuração',
  'web.menu.newSetupDesc': 'Criar uma nova implantação do Authrim do zero',
  'web.menu.loadConfig': 'Carregar Config',
  'web.menu.loadConfigDesc': 'Retomar ou reimplantar usando configuração existente',
  'web.menu.manageEnv': 'Gerenciar Ambientes',
  'web.menu.manageEnvDesc': 'Ver, inspecionar ou excluir ambientes existentes',

  // Web UI Setup Mode
  'web.mode.title': 'Modo de Configuração',
  'web.mode.subtitle': 'Escolha como você quer configurar o Authrim:',
  'web.mode.quick': 'Configuração Rápida',
  'web.mode.quickDesc': 'Comece em ~5 minutos',
  'web.mode.quickEnv': 'Seleção de ambiente',
  'web.mode.quickDomain': 'Domínio personalizado opcional',
  'web.mode.quickDefault': 'Componentes padrão',
  'web.mode.recommended': 'Recomendado',
  'web.mode.custom': 'Configuração Personalizada',
  'web.mode.customDesc': 'Controle total sobre a configuração',
  'web.mode.customComp': 'Seleção de componentes',
  'web.mode.customUrl': 'Configuração de URL',
  'web.mode.customAdvanced': 'Configurações avançadas',

  // Web UI Load Config
  'web.loadConfig.title': 'Carregar Configuração',
  'web.loadConfig.subtitle': 'Selecione seu arquivo authrim-config.json:',
  'web.loadConfig.chooseFile': 'Escolher Arquivo',
  'web.loadConfig.preview': 'Prévia da Configuração',
  'web.loadConfig.validationFailed': 'Validação da Configuração Falhou',
  'web.loadConfig.valid': 'A configuração é válida',
  'web.loadConfig.loadContinue': 'Carregar e Continuar',

  // Web UI Configuration
  'web.config.title': 'Configuração',
  'web.config.components': 'Componentes',
  'web.config.apiRequired': 'API (obrigatório)',
  'web.config.apiDesc':
    'Endpoints do Provedor OIDC: authorize, token, userinfo, discovery, APIs de gerenciamento.',
  'web.config.saml': 'SAML IdP',
  'web.config.deviceFlow': 'Device Flow / CIBA',
  'web.config.vcSdJwt': 'VC SD-JWT',
  'web.config.loginUi': 'UI de Login',
  'web.config.loginUiDesc': 'UI de autenticação pré-construída implantada no Cloudflare Workers.',
  'web.config.adminUi': 'UI de Admin',
  'web.config.adminUiDesc': 'Painel de gerenciamento para usuários, clientes e configurações.',

  // Web UI URLs
  'web.url.title': 'Configuração de URL',
  'web.url.apiDomain': 'Domínio API',
  'web.url.apiDomainHint': 'Deixe vazio para usar subdomínio workers.dev',
  'web.url.loginDomain': 'Domínio UI de Login',
  'web.url.loginDomainHint': 'Deixe vazio para usar subdomínio workers.dev',
  'web.url.adminDomain': 'Domínio UI de Admin',
  'web.url.adminDomainHint': 'Deixe vazio para usar subdomínio workers.dev',

  // Web UI Database
  'web.db.title': 'Configuração do Banco de Dados',
  'web.db.coreTitle': 'Banco de Dados Core',
  'web.db.coreSubtitle': '(Não-PII)',
  'web.db.coreDesc':
    'Armazena clientes, códigos de autorização, tokens, sessões. Pode ser replicado globalmente.',
  'web.db.piiTitle': 'Banco de Dados PII',
  'web.db.piiSubtitle': '(Informações Pessoais Identificáveis)',
  'web.db.piiDesc':
    'Armazena perfis de usuário, credenciais, PII. Deve estar em uma única jurisdição para conformidade.',
  'web.db.name': 'Nome',
  'web.db.region': 'Região',
  'web.db.regionAuto': 'Automático (mais próximo)',
  'web.db.controlPlaneTitle': 'D1 Control Plane',
  'web.db.controlPlaneDesc':
    'Inicializa o plano de controle e os shards iniciais; a capacidade posterior é criada automaticamente.',
  'web.db.controlPlaneWorkerDesc':
    'Este recurso permite ao Authrim gerenciar os bancos de dados dos tenants. Os recursos de gerenciamento necessários são criados durante o setup.',
  'web.db.controlPlaneTenantPlacement':
    'O tenant inicial começa com seu próprio local de armazenamento. Ao adicionar tenants, você pode escolher um local para cada um.',
  'web.db.controlPlaneResolverNote':
    'O Authrim gerencia automaticamente a criação dos bancos e o roteamento das conexões.',
  'web.db.automaticProvisioningTitle': 'Criação automática de bancos dos tenants',
  'web.db.automaticProvisioningOn': 'Ativado (criar automaticamente)',
  'web.db.automaticProvisioningOnDesc':
    'Quando os tenants ou os dados aumentarem, o Authrim criará automaticamente os bancos necessários.',
  'web.db.automaticProvisioningTokenNote':
    'Um Control Worker dedicado armazena e usa o token de API do Cloudflare com permissões limitadas necessário para criar os bancos dos tenants.',
  'web.db.automaticProvisioningOff': 'Desativado (criar pelo Setup)',
  'web.db.automaticProvisioningOffDesc':
    'Os bancos não serão criados automaticamente. Crie-os pela ferramenta Setup quando necessário.',
  'web.db.automaticProvisioningNote':
    'A separação de dados por tenant continua ativa quando desativado.',
  'web.deploy.controlCredentialsTitle': 'Conexão com o Cloudflare',
  'web.deploy.bootstrapTokenTitle': 'Token temporário do Cloudflare para configuração automática',
  'web.deploy.cloudflareLoginNote':
    'O login do Dashboard Cloudflare é separado do Wrangler OAuth e pode solicitar novo login.',
  'web.deploy.createBootstrapToken': 'Criar token Cloudflare de uso único',
  'web.deploy.bootstrapTokenLabel': 'Token temporário do Cloudflare',
  'web.deploy.bootstrapTokenPlaceholder': 'Digite o token temporário do Cloudflare',
  'web.deploy.bootstrapTokenHelp':
    'Este token é usado uma vez e revogado após o registro dos tokens necessários.',
  'web.deploy.bootstrapTokenDescription':
    'Este token temporário permite que o Authrim crie automaticamente os bancos de dados dos tenants. Ele precisa de permissão para criar e editar tokens de API: Account API Tokens: Write/Edit para um token da conta ou API Tokens: Write/Edit para um token de usuário. O Setup o usa para criar, conforme necessário, tokens de API com escopo limitado para D1, Workers, KV e R2, registrá-los no Control Worker e revogar depois o token temporário.',
  'web.deploy.manualDnsSectionTitle': 'Configurações de DNS',
  'web.deploy.bootstrapTokenCreateStatus':
    'Defina End Date como {{endDate}} (UTC) no Dashboard Cloudflare, crie o token temporário e digite-o abaixo.',
  'web.deploy.bootstrapPopupBlocked':
    'O navegador bloqueou a nova aba. Permita pop-ups e selecione o botão novamente.',
  'web.deploy.bootstrapTokenRequired':
    'Crie e digite o token temporário do Cloudflare antes do deploy.',
  'web.deploy.cfBootstrapNote':
    'O Setup emite este token de uso único por meio do seu login do cf e o revoga ao terminar.',
  'web.deploy.cfBootstrapFailed':
    'O Setup não conseguiu emitir o token de uso único por meio do cf. Crie-o no painel da Cloudflare e cole-o aqui.',
  'web.envDetail.automaticProvisioningTitle': 'Provisionamento automático',
  'web.envDetail.automaticProvisioningChecking': 'Verificando...',
  'web.envDetail.automaticProvisioningUnavailable': 'Indisponível',
  'web.envDetail.createOneTimeCloudflareToken': 'Criar token Cloudflare de uso único',
  'web.envDetail.oneTimeBootstrapTokenPlaceholder': 'Token bootstrap de uso único',
  'web.envDetail.enableAutomaticProvisioning': 'Ativar',
  'web.envDetail.enterOneTimeTokenThenEnable':
    'Defina End Date como {{endDate}} (UTC), crie e digite o token de uso único e selecione Ativar.',
  'web.envDetail.bootstrapPopupBlocked': 'O navegador bloqueou a aba do Dashboard Cloudflare.',
  'web.envDetail.enterOneTimeTokenFirst': 'Digite primeiro o token Cloudflare de uso único.',
  'web.envDetail.preparingControlAuthority':
    'Preparando a autoridade de provisionamento do Control...',
  'web.envDetail.deployingControlWorker': 'Implantando a configuração do Control Worker...',
  'web.envDetail.registeringScopedCredentials': 'Registrando credenciais com escopo...',
  'web.envDetail.automaticProvisioningOn': 'Ativado',
  'web.envDetail.automaticProvisioningOff': 'Desativado',
  'web.envDetail.automaticProvisioningCredentialsRegistered':
    'As credenciais com escopo do Control Worker estão registradas.',
  'web.envDetail.automaticProvisioningBlocked': 'O provisionamento automático está bloqueado.',
  'web.envDetail.automaticProvisioningMissing': '(ausente: {{missing}})',
  'web.envDetail.automaticProvisioningRepairHint':
    'Digite um novo token de uso único para corrigir.',
  'web.envDetail.bootstrapRetainedForRetry':
    'A Cloudflare retornou um erro temporário. O token de bootstrap continua ativo; insira o mesmo token novamente e selecione Ativar para retomar.',
  'web.envDetail.bootstrapNotSubmittedForRetry':
    'O Setup parou antes de enviar o token de bootstrap. Ele permanece no campo e pode ser usado novamente.',
  'web.envDetail.revokeTokensBeforeRetry':
    'Revogue os tokens bootstrap e filhos do Authrim indicados no Dashboard Cloudflare antes de tentar novamente.',
  'web.envDetail.bootstrapRevokedPendingReset':
    'O token bootstrap foi revogado, mas o estado pendente não pôde ser redefinido.',
  'web.envDetail.bootstrapRevokedDisabled':
    'O token bootstrap foi revogado e o provisionamento automático voltou a ser desativado.',

  // Web UI Email
  'web.email.title': 'Provedor de Email',
  'web.email.subtitle':
    'Selecione serviço de email para redefinição de senha e emails de verificação:',
  'web.email.none': 'Nenhum',
  'web.email.noneDesc': 'Recursos de email desabilitados',
  'web.email.resend': 'Resend',
  'web.email.resendDesc': 'API de email para desenvolvedores',
  'web.email.sendgrid': 'SendGrid',
  'web.email.sendgridDesc': 'Entrega de email escalável',
  'web.email.ses': 'Amazon SES',
  'web.email.sesDesc': 'AWS Simple Email Service',
  'web.email.resendConfig': 'Configuração do Resend',
  'web.email.apiKey': 'Chave API',
  'web.email.apiKeyPlaceholder': 're_xxxxxxxx',
  'web.email.fromAddress': 'Endereço do Remetente',
  'web.email.fromAddressPlaceholder': 'noreply@seudominio.com',

  // Web UI Provision
  'web.provision.title': 'Criar Recursos do Cloudflare',
  'web.provision.ready': 'Pronto para provisionar',
  'web.provision.desc': 'Os seguintes recursos serão criados na sua conta Cloudflare:',
  'web.provision.createResources': 'Criar Recursos',
  'web.provision.saveConfig': 'Salvar Config',
  'web.provision.continueDeploy': 'Continuar para Implantar →',

  // Web UI Deploy
  'web.deploy.title': 'Implantar',
  'web.deploy.desc': 'Implantar workers e UI no Cloudflare:',
  'web.deploy.startDeploy': 'Iniciar Implantação',
  'web.deploy.deploying': 'Implantando...',

  // Web UI Complete
  'web.complete.title': 'Configuração Concluída!',
  'web.complete.desc': 'Sua implantação do Authrim está pronta.',
  'web.complete.issuerUrl': 'URL do Emissor',
  'web.complete.loginUrl': 'URL de Login',
  'web.complete.adminUrl': 'URL de Admin',
  'web.complete.saveConfig': 'Salvar Configuração',
  'web.complete.backToMain': 'Voltar ao Início',
  'web.config.saveToFileTitle': 'Salvar configuração em arquivo',
  'web.complete.backToMainTitle': 'Voltar à tela principal',
  'web.complete.canClose':
    'A configuração está completa. Você pode fechar esta janela com segurança.',
  'web.complete.adminAccountTitle': 'Configuração da conta de administrador',
  'web.complete.adminAccountImportant': 'IMPORTANTE',
  'web.complete.adminAccountDesc':
    'Registre sua primeira conta de administrador com autenticação Passkey:',
  'web.complete.copy': '📋 Copiar',
  'web.complete.copied': '✓ Copiado',
  'web.complete.openSetup': '🔑 Abrir configuração',
  'web.complete.urlWarning':
    'Este URL só pode ser usado <strong>uma vez</strong> e expira em <strong>{{date}}</strong>.',
  'web.complete.adminSetupUnavailable':
    'URL de configuração não disponível. Você pode configurar o acesso de administrador na UI de Administração mais tarde.',
  'web.complete.customDomainNote':
    'ℹ️ Domínio personalizado: a propagação DNS pode levar de minutos a horas. Se a URL acima ainda não estiver acessível, aguarde e tente novamente.',

  // Web UI Environment Management
  'web.env.title': 'Ambientes',
  'web.env.loading': 'Carregando ambientes...',
  'web.env.noEnvFound': 'Nenhum ambiente encontrado',
  'web.env.refresh': 'Atualizar',
  'web.env.adminSetup': 'Configuração Inicial do Admin',
  'web.env.adminSetupDesc': 'Clique para criar conta de admin para',
  'web.env.openSetup': 'Abrir Configuração',
  'web.env.copyUrl': 'Copiar',
  'web.env.deleteTitle': 'Excluir Ambiente',
  'web.env.deleteWarning': 'Os seguintes recursos selecionados serão excluídos:',
  'web.env.confirmDelete': 'Excluir Selecionados',
  'web.env.cancel': 'Cancelar',

  // Web UI Common buttons
  'web.btn.back': 'Voltar',
  'web.btn.continue': 'Continuar',
  'web.btn.cancel': 'Cancelar',
  'web.btn.save': 'Salvar',
  'web.btn.skip': 'Pular',

  // Web UI Save Modal
  'web.modal.saveTitle': 'Salvar Configuração?',
  'web.modal.saveDesc': 'Salve a configuração no seu computador local para uso futuro.',
  'web.modal.skipSave': 'Pular',
  'web.modal.saveConfig': 'Salvar Configuração',

  // Web UI steps
  'web.step.environment': 'Ambiente',
  'web.step.region': 'Região',
  'web.step.domain': 'Domínio',
  'web.step.email': 'Email',
  'web.step.sms': 'SMS',
  'web.step.social': 'Social',
  'web.step.advanced': 'Avançado',
  'web.step.review': 'Revisar',
  'web.step.deploy': 'Implantar',

  // Web UI forms
  'web.form.submit': 'Enviar',
  'web.form.next': 'Próximo',
  'web.form.previous': 'Anterior',
  'web.form.reset': 'Redefinir',
  'web.form.validation': 'Por favor, corrija os erros acima',

  // Web UI progress
  'web.progress.preparing': 'Preparando implantação...',
  'web.progress.creatingResources': 'Criando recursos do Cloudflare...',
  'web.progress.generatingKeys': 'Gerando chaves criptográficas...',
  'web.progress.configuringWorkers': 'Configurando workers...',
  'web.progress.deployingWorkers': 'Implantando workers...',
  'web.progress.deployingUI': 'Implantando UI...',
  'web.progress.runningMigrations': 'Executando migrações do banco de dados...',
  'web.progress.complete': 'Implantação concluída!',
  'web.progress.failed': 'Implantação falhou',

  // Web UI Form Labels
  'web.form.envName': 'Nome do Ambiente',
  'web.form.envNamePlaceholder': 'ex: prod, main, tokyo, acme-dev',
  'web.form.envNameHint': 'Apenas letras minúsculas, números e hífens',
  'web.form.envNameError':
    'Apenas letras minúsculas, números e hífens são permitidos (deve começar com uma letra)',
  'web.form.baseDomain': 'Domínio Base (Domínio API)',
  'web.form.baseDomainPlaceholder': 'oidc.exemplo.com',
  'web.form.baseDomainHint':
    'Domínio personalizado para Authrim. Deixe vazio para usar workers.dev',
  'web.form.nakedDomain': 'Excluir nome do tenant da URL',
  'web.form.nakedDomainHint': 'Usar https://exemplo.com em vez de https://{tenant}.exemplo.com',
  'web.form.nakedDomainWarning':
    'Subdomínios de tenant requerem domínio personalizado. Workers.dev não suporta subdomínios curinga.',
  'web.form.tenantId': 'ID do Tenant Padrão',
  'web.form.tenantIdPlaceholder': 'default',
  'web.form.tenantIdHint': 'Identificador do primeiro tenant (minúsculas, sem espaços)',
  'web.form.tenantIdWorkerNote':
    '(ID do Tenant é usado internamente. Subdomínio URL requer domínio personalizado.)',
  'web.form.tenantDisplay': 'Nome de Exibição do Tenant',
  'web.form.tenantDisplayPlaceholder': 'Minha Empresa',
  'web.form.tenantDisplayHint': 'Nome mostrado na página de login e tela de consentimento',
  'web.form.userIdFormat': 'Formato de ID de Usuário',
  'web.form.userIdNanoid': 'NanoID (recomendado)',
  'web.form.userIdUuid': 'UUID v4',
  'web.form.userIdExample': 'Exemplo:',
  'web.form.userIdFormatHint': 'Não pode ser alterado após a criação de usuários.',
  'web.form.loginDomainPlaceholder': 'login.exemplo.com',
  'web.form.adminDomainPlaceholder': 'admin.exemplo.com',

  // Web UI Section Headers
  'web.section.apiDomain': 'Domínio API / Emissor',
  'web.section.uiDomains': 'Domínios UI (Opcional)',
  'web.section.uiDomainsHint':
    'Domínios personalizados para UIs de Login/Admin. Cada um pode ser configurado independentemente. Deixe vazio para usar padrão do Cloudflare Workers.',
  'web.section.corsHint':
    'CORS: Requisições cross-origin de UI de Login/Admin para API são permitidas automaticamente.',
  'web.section.configPreview': 'Prévia da Configuração',
  'web.section.resourceNames': 'Nomes dos Recursos',

  // Web UI Preview Labels
  'web.preview.components': 'Componentes:',
  'web.preview.workers': 'Workers:',
  'web.preview.issuerUrl': 'URL do Emissor:',
  'web.preview.loginUi': 'UI de Login:',
  'web.preview.adminUi': 'UI de Admin:',
  'web.preview.pagesUrl': 'Origem da UI de Login:',
  'web.preview.tenantDiscover': 'Seleção de Tenant (Entrada Comum):',
  'web.preview.adminAccess': 'Acesso à UI de Admin:',
  'web.preview.firstTenant': '{{name}} (Tenant Principal)',
  'web.preview.otherTenants': 'Outros Tenants',
  'web.preview.allTenantsShared': '(compartilhado por todos os tenants)',
  'web.preview.loginUiOriginNote': '(origem de deploy; o login do tenant usa /login do issuer)',
  'web.preview.viaApiProxy': '(proxied pelo mesmo domínio da API)',
  'web.preview.conflictWarningTitle': '⚠️ Problema de configuração',
  'web.preview.conflictWarningMsg':
    'O domínio personalizado de {{conflictUI}} é o mesmo que o da API ({{baseDomain}}). Como "Remover tenant da URL" está desabilitado, requisições à API em {{baseDomain}} (/authorize, /api/auth/*, etc.) retornarão 404 e o fluxo de login falhará.',
  'web.preview.conflictActionMsg':
    'Solução: Habilite "Remover tenant da URL" e defina o primeiro tenant ({{tenantName}}) como principal. Ou altere o domínio de {{conflictUI}} para um domínio diferente da API (ex. login.{{baseDomain}}).',

  // Web UI Component Labels
  'web.comp.loginUi': 'UI de Login',
  'web.comp.loginUiDesc':
    'Páginas de login, registro, consentimento e gerenciamento de conta para usuários.',
  'web.comp.adminUi': 'UI de Admin',
  'web.comp.adminUiDesc':
    'Painel de admin para gerenciar tenants, clientes, usuários e configurações do sistema.',
  'web.comp.adminUiVariant': 'Pacote da interface de administração',
  'web.comp.adminUiLegacy': 'Interface de administração atual',
  'web.comp.adminUiLegacyDesc': 'A interface de administração usada hoje, com todos os recursos.',
  'web.comp.adminUiConsole': 'Console de administração (prévia)',
  'web.comp.adminUiConsoleDesc':
    'O console de administração redesenhado. Os recursos são adicionados um a um; itens ainda não reconstruídos mostram um espaço reservado. Mesma URL e mesmas chaves de acesso de administrador da interface atual.',

  // Web UI Domain Row Labels
  'web.domain.loginUi': 'UI de Login',
  'web.domain.adminUi': 'UI de Admin',

  // Web UI Database Section
  'web.db.introDesc':
    'Authrim usa dois bancos de dados D1 separados para isolar dados pessoais dos dados da aplicação.',
  'web.db.regionNote': 'Nota: A região do banco de dados não pode ser alterada após a criação.',
  'web.db.coreNonPii': 'Não-PII',
  'web.db.coreDataDesc': 'Armazena dados de aplicação não pessoais incluindo:',
  'web.db.coreData1': 'Clientes OAuth e suas configurações',
  'web.db.coreData2': 'Códigos de autorização e access tokens',
  'web.db.coreData3': 'Sessões de usuário e estado de login',
  'web.db.coreData4': 'Configurações de tenant',
  'web.db.coreData5': 'Logs de auditoria e eventos de segurança',
  'web.db.coreHint':
    'Este banco de dados lida com todos os fluxos de autenticação e deve ser colocado perto da sua base de usuários principal.',
  'web.db.piiLabel': 'Informações Pessoais Identificáveis',
  'web.db.piiDataDesc': 'Armazena dados pessoais do usuário incluindo:',
  'web.db.piiData1': 'Perfis de usuário (nome, email, telefone)',
  'web.db.piiData2': 'Credenciais Passkey/WebAuthn',
  'web.db.piiData3': 'Preferências e configurações do usuário',
  'web.db.piiData4': 'Quaisquer atributos personalizados do usuário',
  'web.db.piiHint':
    'Este banco de dados contém dados pessoais. Considere colocá-lo em uma região que cumpra seus requisitos de proteção de dados.',
  'web.db.locationHints': 'Dicas de Localização',
  'web.db.jurisdiction': 'Jurisdição (Conformidade)',
  'web.db.autoNearest': 'Automático (mais próximo de você)',
  'web.db.northAmericaWest': 'América do Norte (Oeste)',
  'web.db.northAmericaEast': 'América do Norte (Leste)',
  'web.db.europeWest': 'Europa (Oeste)',
  'web.db.europeEast': 'Europa (Leste)',
  'web.db.asiaPacific': 'Ásia Pacífico',
  'web.db.oceania': 'Oceania',
  'web.db.euJurisdiction': 'Jurisdição UE (conformidade GDPR)',

  // Web UI Email Section
  'web.email.introDesc':
    'Usado para enviar OTP por email e verificação de endereço de email. Você pode configurar isso depois se preferir.',
  'web.email.configureLater': 'Configurar depois',
  'web.email.configureLaterHint': 'Pular por agora e configurar depois.',
  'web.email.configureCloudflare': 'Configurar Cloudflare Email Service',
  'web.email.configureCloudflareHint':
    'Usa o binding nativo do Workers Email Service. Requer um plano Workers Paid e Cloudflare DNS.',
  'web.email.configureResend': 'Configurar Resend',
  'web.email.configureResendHint':
    'Configurar envio de email com Resend (recomendado para produção).',
  'web.email.cloudflareSetup': 'Cloudflare Email Service',
  'web.email.cloudflareRequirements': 'Requisitos',
  'web.email.cloudflareRequirementPaid': 'É necessário um plano Workers Paid',
  'web.email.cloudflareRequirementDns': 'Cloudflare DNS / onboarding de domínio é necessário',
  'web.email.cloudflareRequirementManual':
    'O Setup registra o domínio de envio quando a zona dele está nesta conta da Cloudflare; caso contrário, mostra o que fazer',
  'web.email.resendSetup': 'Configuração do Resend',
  'web.email.beforeBegin': 'Antes de começar:',
  'web.email.step1': 'Crie uma conta no Resend em',
  'web.email.step2': 'Adicione e verifique seu domínio em',
  'web.email.step3': 'Crie uma chave API em',
  'web.email.resendApiKey': 'Chave API do Resend',
  'web.email.resendApiKeyHint': 'Sua chave API começa com "re_"',
  'web.email.resendApiKeyMissing': 'Por favor, informe sua chave API do Resend',
  'web.email.resendApiKeyConfirmInvalid':
    'A chave API não começa com "re_". Talvez ela não seja uma chave API válida do Resend. Deseja continuar mesmo assim?',
  'web.email.fromEmailAddress': 'Endereço de Email do Remetente',
  'web.email.cloudflareFromHint': 'Deve ser de um domínio integrado ao Cloudflare Email Service',
  'web.email.fromEmailHint': 'Deve ser de um domínio verificado na sua conta Resend',
  'web.email.fromEmailMissing': 'Por favor, informe um endereço de email do remetente',
  'web.email.fromEmailInvalid': 'Por favor, informe um endereço de email válido',
  'web.email.fromDisplayName': 'Nome de Exibição do Remetente (opcional)',
  'web.email.fromDisplayHint': 'Exibido como o nome do remetente em clientes de email',
  'web.email.saveConfigFailed': 'Falha ao salvar a configuração de email',
  'web.email.domainVerificationTitle': 'Verificação de Domínio Necessária',
  'web.email.domainVerificationDesc':
    'Antes do seu domínio ser verificado, emails só podem ser enviados de onboarding@resend.dev (para testes).',
  'web.email.learnMore': 'Saiba mais sobre verificação de domínio →',

  // Web UI Provision Section
  'web.provision.resourcePreview': 'Nomes dos Recursos:',
  'web.provision.d1Databases': 'Bancos de dados D1:',
  'web.provision.kvNamespaces': 'Namespaces KV:',
  'web.provision.cryptoKeys': 'Chaves Criptográficas:',
  'web.provision.initializing': 'Inicializando...',
  'web.provision.showLog': 'Mostrar log detalhado',
  'web.provision.hideLog': 'Ocultar log detalhado',
  'web.provision.keysSavedTo': 'Chaves salvas em:',
  'web.provision.keepSafe': 'Mantenha este diretório seguro e adicione ao .gitignore',

  // Web UI Deploy Section
  'web.deploy.readyText': 'Pronto para implantar workers do Authrim no Cloudflare.',

  // Web UI Environment List
  'web.env.detectedDesc': 'Ambientes Authrim detectados na sua conta Cloudflare:',
  'web.env.noEnvsDetected': 'Nenhum ambiente Authrim detectado nesta conta Cloudflare.',
  'web.env.backToList': '← Voltar à Lista',
  'web.env.deleteEnv': 'Excluir Ambiente...',

  // Web UI Environment Detail
  'web.envDetail.title': 'Detalhes do Ambiente',
  'web.envDetail.initialDeployRecoveryTitle': 'A implantação inicial está incompleta',
  'web.envDetail.initialDeployRecoveryDesc':
    'A implantação anterior parou antes da verificação. Ao retomar, os recursos criados serão reutilizados.',
  'web.envDetail.initialDeployRecoveryAction': 'Retomar implantação inicial',
  'web.envDetail.initialDeployRecoveryVerified':
    'Estado da Cloudflare verificado. Concluído: {{completed}}. A retomada começará em {{stage}}.',
  'web.envDetail.initialDeployRecoveryStageMigrations':
    'verificação das migrações do banco de dados',
  'web.envDetail.initialDeployRecoveryStageControlPlane': 'preparação da implantação inicial',
  'web.envDetail.initialDeployRecoveryStageWorkers': 'implantação dos Workers',
  'web.envDetail.initialDeployRecoveryStageVerification': 'verificação pós-implantação',
  'web.envDetail.initialDeployRecoveryResources': 'provisionamento de recursos',
  'web.envDetail.initialDeployRecoverySchema': 'migrações do banco de dados',
  'web.envDetail.initialDeployRecoveryWorkers': 'implantação dos Workers',
  'web.envDetail.initialDeployRecoveryRecreate':
    'O checkpoint salvo não corresponde ao estado na Cloudflare. A retomada foi desativada. Exclua este ambiente incompleto e crie-o novamente.',
  'web.envDetail.initialDeployRecoveryManifestChanged':
    'A definição draft das migrações mudou após o início da implantação inicial. O estado salvo da implantação pode não corresponder mais aos bancos de dados; por isso, a retomada foi desativada. Exclua este ambiente incompleto e crie-o novamente.',
  'web.envDetail.initialDeployRecoveryBlocked':
    'Não foi possível verificar o estado atual; por isso, a retomada foi desativada. Verifique a conexão com a Cloudflare e confira o ambiente novamente. Se a verificação continuar falhando, exclua o ambiente incompleto e crie-o novamente.',
  'web.envDetail.initialDeployRecoveryTokenRequired':
    ' As credenciais de implantação precisam ser atualizadas; será solicitado um novo token de uso único da Cloudflare.',
  'web.envDetail.adminNotConfigured': 'Conta de Admin Não Configurada',
  'web.envDetail.adminNotConfiguredDesc':
    'O administrador inicial não foi configurado para este ambiente.',
  'web.envDetail.startPasskey': 'Iniciar Configuração de Conta Admin com Passkey',
  'web.envDetail.setupUrlGenerated': 'URL de Configuração Gerada:',
  'web.envDetail.copyBtn': 'Copiar',
  'web.envDetail.openSetup': 'Abrir Configuração',
  'web.envDetail.urlValidFor':
    'Esta URL é válida por 1 hora. Abra-a em um navegador para registrar a primeira conta de admin.',
  'web.envDetail.workers': 'Workers',
  'web.envDetail.d1Databases': 'Bancos de dados D1',
  'web.envDetail.kvNamespaces': 'Namespaces KV',
  'web.envDetail.queues': 'Filas',
  'web.envDetail.r2Buckets': 'Buckets R2',
  'web.envDetail.pagesProjects': 'Legacy Pages Projects',
  'web.envDetail.emailSettings': 'Configurações de email',
  'web.envDetail.emailDesc': 'Ative o Cloudflare Email Service depois para este ambiente.',
  'web.envDetail.emailCurrentProvider': 'Provedor atual',
  'web.envDetail.emailCurrentStatus': 'Status',
  'web.envDetail.emailCurrentFrom': 'Endereço From',
  'web.envDetail.emailConfigured': 'Configurado',
  'web.envDetail.emailNotConfigured': 'Não configurado',
  'web.envDetail.emailProviderNone': 'Não configurado',
  'web.envDetail.emailCloudflareRequirements': 'Requisitos',
  'web.envDetail.emailCloudflareRequirementPaid': 'Workers Paid Plan é necessário',
  'web.envDetail.emailCloudflareRequirementDns':
    'DNS da Cloudflare e onboarding do domínio são necessários',
  'web.envDetail.emailCloudflareRequirementManual':
    'O Setup registra o domínio de envio quando a zona dele está nesta conta da Cloudflare; caso contrário, mostra o que fazer',
  'emailSendingDomain.ready': '{{domain}} está pronto para enviar com o Cloudflare Email Sending.',
  'emailSendingDomain.dnsUnchecked':
    '{{domain}} está registrado para envio, mas a configuração não conseguiu ler a verificação de DNS da Cloudflare. Verifique o domínio em Email Sending no painel da Cloudflare.',
  'emailSendingDomain.created':
    'O Setup registrou {{domain}} para envio com o Cloudflare Email Sending. A Cloudflare adiciona os registros DNS.',
  'emailSendingDomain.dnsIncomplete':
    '{{domain}} está registrado, mas a Cloudflare informa registros DNS ausentes ({{codes}}). Verifique os registros DNS da zona.',
  'emailSendingDomain.createdDnsIncomplete':
    'O Setup registrou {{domain}} para envio, mas ainda faltam registros DNS ({{codes}}). Verifique os registros DNS da zona.',
  'emailSendingDomain.disabled':
    '{{domain}} está registrado, mas o envio está desativado. Ative em Email Sending no painel da Cloudflare.',
  'emailSendingDomain.notOnboarded':
    '{{domain}} ainda não está registrado para envio. O Setup o registra na implantação.',
  'emailSendingDomain.zoneNotFound':
    '{{domain}} não tem zona nesta conta da Cloudflare, então o Setup não pode registrá-lo. Adicione você mesmo o domínio ao Email Sending no painel da Cloudflare.',
  'emailSendingDomain.zoneNotActive':
    'A zona {{zone}} ainda não está ativa. Conclua a troca dos servidores de nomes e depois adicione {{domain}} ao Email Sending.',
  'emailSendingDomain.forbidden':
    'A credencial da Cloudflare conectada não pode ler zonas nem o Email Sending, então o Setup não consegue verificar {{domain}}. Adicione você mesmo o domínio ao Email Sending no painel da Cloudflare.',
  'emailSendingDomain.notSignedIn':
    'O Setup não está conectado à Cloudflare e não consegue verificar {{domain}}. Entre na conta ou adicione você mesmo o domínio ao Email Sending no painel da Cloudflare.',
  'emailSendingDomain.unavailable':
    'O Setup não conseguiu verificar {{domain}} na Cloudflare. Se necessário, adicione o domínio ao Email Sending no painel da Cloudflare.',
  'emailSendingDomain.unavailableDetail':
    'O Setup não conseguiu verificar {{domain}} na Cloudflare ({{detail}}). Se necessário, adicione o domínio ao Email Sending no painel da Cloudflare.',
  'emailSendingDomain.checking': 'Verificando o domínio de envio...',
  'emailSendingDomain.limits':
    'Cota de envio: {{quota}} por {{unit}}. Modo de destinatários: {{mode}}.',
  'emailSendingDomain.limitsModeOnly': 'Modo de destinatários: {{mode}}.',
  'customDomainCheck.checking': 'Verificando os domínios personalizados...',
  'customDomainCheck.attached':
    '{{hostname}} está vinculado a {{worker}} e o certificado está ativo.',
  'customDomainCheck.attachedCertificatePending':
    '{{hostname}} está vinculado a {{worker}}, mas o certificado ainda não está ativo. Avisos de HTTPS podem aparecer até que a Cloudflare termine de emiti-lo.',
  'customDomainCheck.attachedCertificateMissing':
    '{{hostname}} está vinculado a {{worker}}, mas nenhum certificado de borda o cobre. Verifique SSL/TLS > Certificados de borda da zona no painel da Cloudflare.',
  'customDomainCheck.attachedCertificateUnknown':
    '{{hostname}} está vinculado a {{worker}}. Não foi possível ler o estado do certificado.',
  'customDomainCheck.available':
    '{{hostname}} pode ser vinculado a {{worker}}, e um certificado ativo já o cobre.',
  'customDomainCheck.availableCertificatePending':
    '{{hostname}} pode ser vinculado a {{worker}}. Um certificado que o cobre ainda não está ativo, portanto avisos de HTTPS podem aparecer no início.',
  'customDomainCheck.availableCertificateOnAttach':
    '{{hostname}} pode ser vinculado a {{worker}}. A Cloudflare emite o certificado quando o domínio é vinculado, o que pode levar alguns minutos.',
  'customDomainCheck.availableCertificateUnknown':
    '{{hostname}} pode ser vinculado a {{worker}}. Não foi possível ler o estado do certificado.',
  'customDomainCheck.attachedElsewhere':
    '{{hostname}} está vinculado a outro Worker ({{other}}), portanto a vinculação a {{worker}} provavelmente falhará. Desvincule-o primeiro de {{other}} no painel da Cloudflare ou use outro nome de host.',
  'customDomainCheck.configConflict':
    'A configuração atribui {{hostname}} tanto a {{worker}} quanto a {{other}}. Um nome de host só pode ser o domínio personalizado de um Worker, portanto uma das duas implantações provavelmente falhará. Use nomes de host diferentes.',
  'customDomainCheck.routeConflict':
    'Uma rota de outra implantação ({{other}}: {{pattern}}) corresponde a {{hostname}}, portanto as solicitações a ele chegariam a {{other}} em vez de {{worker}}. A implantação não é iniciada. Use um nome de ambiente ou de host ao qual essa rota não corresponda.',
  'customDomainCheck.routeShadowsDomain':
    'As rotas curinga de {{worker}} sob {{hostname}} também corresponderiam a {{otherHostname}}, o domínio personalizado de outra implantação ({{other}}), e responderiam às suas solicitações. Use um nome de ambiente ou de host que não termine da mesma forma.',
  'customDomainCheck.dnsConflict':
    '{{hostname}} já tem registros DNS ({{types}}) que não são um domínio personalizado de Worker, portanto a vinculação a {{worker}} provavelmente falhará. A configuração não os substitui: remova-os primeiro no painel da Cloudflare ou use outro nome de host.',
  'customDomainCheck.zoneNotFound':
    'Nenhuma zona para {{hostname}} foi encontrada nesta conta da Cloudflare, portanto ele não pode ser vinculado a {{worker}}. Adicione primeiro o domínio a esta conta.',
  'customDomainCheck.zoneNotActive':
    'A zona {{zone}} ainda não está ativa, portanto {{hostname}} não pode servir {{worker}}. Conclua primeiro a troca dos servidores de nomes.',
  'customDomainCheck.forbidden':
    'A credencial da Cloudflare conectada não pode ler a zona, seus registros DNS ou os domínios de Worker, portanto a configuração não pôde verificar {{hostname}}.',
  'customDomainCheck.notSignedIn':
    'A configuração não está conectada à Cloudflare, portanto não pôde verificar {{hostname}}.',
  'customDomainCheck.unavailable':
    'A configuração não pôde verificar {{hostname}} na Cloudflare. A implantação continua.',
  'customDomainCheck.unavailableDetail':
    'A configuração não pôde verificar {{hostname}} na Cloudflare ({{detail}}). A implantação continua.',
  'web.envDetail.emailCloudflareFromHint':
    'Ao usar o Cloudflare Email Service, o endereço deve pertencer a um domínio integrado à Cloudflare.',
  'web.envDetail.emailCloudflareSettingsLink': 'Configurações do Cloudflare Email Routing',
  'web.envDetail.emailResendFromHint':
    'Ao usar o Resend, o domínio deve ser adicionado e verificado no Resend.',
  'web.envDetail.emailResendDomainsLink': 'Domínios do Resend',
  'web.envDetail.emailFromAddress': 'Endereço de email From',
  'web.envDetail.emailFromName': 'Nome exibido do remetente (opcional)',
  'web.envDetail.emailEnableCloudflare': 'Ativar Cloudflare Email Service',
  'web.envDetail.emailDeploying': 'Aplicando...',
  'web.envDetail.emailProgress': 'Progresso da configuração de email:',
  'web.envDetail.emailUpdatedSuccess': 'Cloudflare Email ativado.',
  'web.envDetail.emailUpdateFailed': 'Falha ao ativar Cloudflare Email.',
  'web.envDetail.emailFromMissing': 'Informe um endereço de email From.',
  'web.envDetail.emailFromInvalid': 'Informe um endereço de email válido.',
  'web.envDetail.emailSwitchProviderConfirm':
    'Este ambiente já tem outro provedor de email configurado. Alternar para Cloudflare Email Service?',
  'web.envDetail.emailStarting': 'Iniciando configuração do Cloudflare Email...',
  'web.envDetail.emailSwitchProviderToResendConfirm':
    'Este ambiente já tem outro provedor de email configurado. Alternar para Resend?',
  'web.envDetail.emailResendStarting': 'Salvando configuração de email do Resend...',
  'web.envDetail.emailResendUpdatedSuccess': 'Configuração de email do Resend salva.',

  // Web UI Worker Update Section
  'web.envDetail.workerUpdate': 'Atualizar todos os Workers',
  'web.envDetail.workerName': 'Worker',
  'web.envDetail.deployedVersion': 'Implantado',
  'web.envDetail.localVersion': 'Local',
  'web.envDetail.updateStatus': 'Status',
  'web.envDetail.needsUpdate': 'Atualizar',
  'web.envDetail.upToDate': 'Atual',
  'web.envDetail.notDeployed': 'Não implantado',
  'web.envDetail.updateOnlyChanged': 'Atualizar apenas versões alteradas',
  'web.envDetail.updateIncludeUiWorkers': 'Atualizar Admin UI / Login UI',
  'web.envDetail.updateAllWorkers': 'Atualizar todos os Workers',
  'web.envDetail.refreshVersions': 'Atualizar',
  'web.envDetail.updateProgress': 'Progresso da atualização:',
  'web.envDetail.updatesAvailable': '{{count}} atualização(ões) disponível(is)',
  'web.envDetail.allUpToDate': 'Tudo atualizado',

  'web.envDetail.action': 'Ação',

  // Web UI Update Section
  'web.envDetail.uiUpdate': 'Atualizar UI (Workers)',
  'web.envDetail.uiUpdateDesc':
    'Atualizar Admin UI ou Login UI individualmente. Estes são implantados no Cloudflare Workers.',
  'web.envDetail.updateNow': 'Atualizar',

  // Web UI Delete Section
  'web.delete.title': 'Excluir Ambiente',
  'web.delete.warning': 'Os recursos selecionados serão excluídos deste ambiente.',
  'web.delete.environment': 'Ambiente:',
  'web.delete.selectResources': 'Selecione recursos para excluir:',
  'web.delete.workers': 'Workers',
  'web.delete.d1Databases': 'Bancos de dados D1',
  'web.delete.kvNamespaces': 'Namespaces KV',
  'web.delete.queues': 'Filas',
  'web.delete.r2Buckets': 'Buckets R2',
  'web.delete.pagesProjects': 'Legacy Pages Projects',
  'web.delete.cancelBtn': 'Cancelar',
  'web.delete.confirmBtn': 'Excluir Selecionados',

  // Web UI Save Modal
  'web.modal.saveQuestion':
    'Você gostaria de salvar sua configuração em um arquivo antes de continuar?',
  'web.modal.saveReason':
    'Isso permite retomar a configuração depois ou usar as mesmas configurações para outra implantação.',
  'web.modal.skipBtn': 'Pular',
  'web.modal.saveBtn': 'Salvar Configuração',

  // Web UI Error Messages
  'web.error.wranglerNotInstalled': 'Wrangler não instalado',
  'web.error.pleaseInstall': 'Por favor, instale o wrangler primeiro:',
  'web.error.notLoggedIn': 'Não conectado ao Cloudflare',
  'web.error.runCommand': 'Por favor, execute este comando no seu terminal:',
  'web.error.thenRefresh': 'Depois atualize esta página.',
  'web.error.checkingPrereq': 'Erro ao verificar preparação:',
  'web.error.invalidJson': 'JSON inválido:',
  'web.error.validationFailed': 'Requisição de validação falhou:',

  // Web UI Status Messages
  'web.status.checking': 'Verificando...',
  'web.status.running': 'Executando...',
  'web.status.deploying': 'Implantando...',
  'web.status.complete': 'Concluído',
  'web.status.error': 'Erro',
  'web.status.scanning': 'Escaneando...',
  'web.status.saving': 'Salvando...',
  'web.status.notDeployed': '(Não implantado)',
  'web.status.startingDeploy': 'Iniciando implantação...',
  'web.status.none': 'Nenhum',
  'web.status.loading': 'Carregando...',
  'web.status.failedToLoad': 'Falha ao carregar',
  'web.status.adminNotConfigured': 'Admin Não Configurado',
  'web.status.initializing': 'Inicializando...',
  'web.status.found': '{{count}} encontrado(s)',
  'web.status.serverUnreachable':
    'Não foi possível conectar ao servidor do Setup. Verifique se ele ainda está em execução no terminal, reinicie-o se necessário e tente novamente.',
  'web.status.operationInProgress':
    'Outra operação de configuração já está em andamento. Aguarde a conclusão e tente novamente.',
  'web.status.warning': 'Aviso:',

  // Web UI Button Labels (dynamic)
  'web.btn.reprovision': 'Re-provisionar (Excluir e Criar)',
  'web.btn.createResources': 'Criar Recursos',
  'web.btn.saveConfiguration': 'Salvar Configuração',

  // Quick setup specific
  'quickSetup.title': 'Configuração Rápida',

  // Custom setup specific
  'customSetup.title': 'Configuração Personalizada',
  'customSetup.cancelled': 'Configuração cancelada.',

  // Web UI starting
  'webUi.starting': 'Iniciando Web UI...',

  // Not translated yet: the guided AWS setup texts fall back to English (key parity is tested).
  ...awsGuidedEn,
};

export default pt;

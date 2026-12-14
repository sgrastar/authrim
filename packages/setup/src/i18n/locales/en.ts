/**
 * English Translations for Authrim Setup Tool
 * This is the base translation file.
 */

import type { Translations } from '../types.js';
import { awsGuidedEn } from './aws-guided.js';

const en: Translations = {
  // Language selection
  'language.select': 'Select language / 言語を選択 / 选择语言',
  'language.selected': 'Language: {{language}}',

  // Banner
  'banner.title': 'Authrim Setup',
  'banner.subtitle': 'OIDC Provider on Cloudflare Workers',
  'banner.exitHint': 'Press Ctrl+C at any time to exit',

  // Mode selection
  'mode.prompt': 'Choose setup method',
  'mode.quick': 'Web UI (Recommended)',
  'mode.quickDesc': 'Interactive setup in your browser',
  'mode.advanced': 'CLI Mode',
  'mode.advancedDesc': 'Interactive setup in terminal',

  // Startup menu
  'startup.description': 'Set up Authrim OIDC Provider on Cloudflare Workers.',
  'startup.cancel': 'Cancel',
  'startup.cancelDesc': 'Exit setup',
  'startup.cancelled': 'Setup cancelled.',
  'startup.resumeLater': 'To resume later:',

  // Main menu
  'menu.prompt': 'What would you like to do?',
  'menu.quick': 'Quick Setup',
  'menu.quickDesc': 'Deploy Authrim with minimal configuration',
  'menu.custom': 'Custom Setup',
  'menu.customDesc': 'Configure all options step by step',

  // Setup titles
  'quick.title': '⚡ Quick Setup',
  'custom.title': '🔧 Custom Setup',
  'menu.manage': 'View Existing Environments',
  'menu.manageDesc': 'View, inspect, or delete existing environments',
  'menu.load': 'Load Existing Configuration',
  'menu.loadDesc': 'Resume setup from authrim-config.json',
  'menu.exit': 'Exit',
  'menu.exitDesc': 'Exit setup',
  'menu.goodbye': 'Goodbye!',

  // Update check
  'update.checking': 'Checking for updates...',
  'update.available': 'Update available: {{localVersion}} → {{remoteVersion}}',
  'update.prompt': 'What would you like to do?',
  'update.continue': 'Continue with current version ({{version}})',
  'update.continueDesc': 'Use the existing source code',
  'update.update': 'Update to latest ({{version}})',
  'update.updateDesc': 'Download and replace with new version',
  'update.cancel': 'Cancel',
  'update.cancelled': 'Cancelled.',
  'update.current': 'Using Authrim source (v{{version}})',

  // Source download
  'source.downloading': 'Downloading source code...',
  'source.downloaded': 'Source code downloaded ({{version}})',
  'source.extracting': 'Extracting source code...',
  'source.installing': 'Installing dependencies (this may take a few minutes)...',
  'source.installed': 'Dependencies installed',
  'source.installFailed': 'Failed to install dependencies',
  'source.installManually': 'You can try installing manually:',
  'source.notInSourceDir': 'Authrim source code not found',
  'source.downloadPrompt': 'Download source code to {{path}}?',
  'source.downloadOption': 'Download source code',
  'source.downloadOptionDesc': 'Download latest version',
  'source.exitOption': 'Exit',
  'source.exitOptionDesc': 'Exit setup',
  'source.cloneManually': 'To clone manually:',
  'source.directoryExists': 'Directory {{path}} exists but is not a valid Authrim source',
  'source.replaceOption': 'Replace with fresh download',
  'source.replaceOptionDesc': 'Remove {{path}} and download latest',
  'source.differentOption': 'Use different directory',
  'source.differentOptionDesc': 'Specify another location',
  'source.enterPath': 'Enter directory path:',
  'source.updateFailed': 'Update failed',
  'source.downloadFailed': 'Download failed',
  'source.verificationWarnings': 'Source structure verification warnings:',

  // WSL Environment
  'wsl.detected': 'WSL environment detected',
  'wsl.cliOnly': 'Web UI is not available in WSL. Using CLI mode.',
  'wsl.explanation': 'To access the Web UI from Windows browser, the server needs to',
  'wsl.explanationCont': 'bind to 0.0.0.0 instead of localhost.',
  'wsl.securityNote': 'Security note:',
  'wsl.securityWarning': 'This will make the server accessible from other devices on your network.',
  'wsl.trustedNetworkOnly': 'Only use this on trusted networks.',
  'wsl.bindPrompt': 'Bind to 0.0.0.0 for Windows access? (y/N):',
  'wsl.bindingToAll': 'Binding to 0.0.0.0',
  'wsl.usingLocalhost': 'Using localhost (WSL-internal only)',

  // Prerequisites
  'prereq.checking': 'Checking wrangler status...',
  'prereq.wranglerNotInstalled': 'wrangler is not installed',
  'prereq.wranglerInstallHint': 'Run the following command to install:',
  'prereq.notLoggedIn': 'Not logged in to Cloudflare',
  'prereq.loginHint': 'Run the following command to authenticate:',
  'prereq.loggedInAs': 'Connected to Cloudflare ({{email}})',
  'prereq.authenticated': 'Connected to Cloudflare',
  'prereq.checkFailed': 'Failed to check wrangler',
  'prereq.accountId': 'Account ID: {{accountId}}',

  // Environment
  'env.prompt': 'Enter environment name',
  'env.prod': 'Production',
  'env.prodDesc': 'For production use',
  'env.staging': 'Staging',
  'env.stagingDesc': 'For testing before production',
  'env.dev': 'Development',
  'env.devDesc': 'For local development',
  'env.custom': 'Custom',
  'env.customDesc': 'Enter a custom environment name',
  'env.customPrompt': 'Enter custom environment name',
  'env.customValidation':
    'Only lowercase alphanumeric and hyphens allowed (e.g., prod, main, tokyo, acme-dev)',
  'env.detected': 'Detected Environments:',
  'env.selectExisting': 'Select existing environment',
  'env.createNew': 'Create new environment',
  'env.createNewDesc': 'Set up a new environment',
  'env.checking': 'Checking for existing environments...',
  'env.alreadyExists': 'Environment "{{env}}" already exists',
  'env.existingResources': 'Existing resources:',
  'env.workers': 'Workers: {{count}}',
  'env.d1Databases': 'D1 Databases: {{count}}',
  'env.kvNamespaces': 'KV Namespaces: {{count}}',
  'env.chooseAnother':
    'Please choose a different name or use "{{command}} manage" to delete it first.',
  'env.available': 'Environment name is available',
  'env.checkFailed': 'Could not check existing environments (continuing anyway)',
  'env.noEnvFound': 'No Authrim environments found.',

  // Region
  'region.prompt': 'Select region',
  'region.auto': 'Automatic (nearest to you)',
  'region.autoDesc': 'Let Cloudflare choose the nearest region',
  'region.wnam': 'North America (West)',
  'region.wnamDesc': 'Western North America',
  'region.enam': 'North America (East)',
  'region.enamDesc': 'Eastern North America',
  'region.weur': 'Europe (West)',
  'region.weurDesc': 'Western Europe',
  'region.eeur': 'Europe (East)',
  'region.eeurDesc': 'Eastern Europe',
  'region.apac': 'Asia Pacific',
  'region.apacDesc': 'Asia Pacific region',
  'region.oceania': 'Oceania',
  'region.oceaniaDesc': 'Australia and Pacific Islands',
  'region.euJurisdiction': 'EU Jurisdiction (GDPR compliance)',
  'region.euJurisdictionDesc': 'Data stored within EU',

  // UI deployment
  'ui.prompt': 'UI deployment method',
  'ui.pagesOption': 'Cloudflare Workers',
  'ui.pagesDesc': 'Deploy to Cloudflare Workers (recommended)',
  'ui.customOption': 'Custom domain',
  'ui.customDesc': 'Use your own hosting',
  'ui.skipOption': 'Skip',
  'ui.skipDesc': 'Skip UI deployment',
  'ui.customPrompt': 'Enter custom UI URL',

  // Domain
  'domain.prompt': 'Configure custom domain?',
  'domain.workersDevOption': 'Use workers.dev domain',
  'domain.workersDevDesc': 'Use Cloudflare default domain',
  'domain.customOption': 'Configure custom domain',
  'domain.customDesc': 'Use your own domain',
  'domain.customPrompt': 'Enter custom domain (e.g., auth.example.com)',
  'domain.customValidation': 'Please enter a valid domain (e.g., auth.example.com)',
  'domain.issuerUrl': 'Issuer URL: {{url}}',
  'domain.checkZoneButton': 'Check Zone',
  'domain.checkingZone': 'Checking Cloudflare zone for {{domain}}...',
  'domain.zoneFound': "Zone '{{zone}}' found (status: {{status}})",
  'domain.zoneNotFound': "Zone '{{zone}}' not found in your Cloudflare account",
  'domain.zoneNotFoundHint':
    'Custom domain routing requires the zone to be added to Cloudflare first.',
  'domain.zoneCheckFailed': 'Could not check zone',
  'domain.zoneCheckSkipped': 'Zone check skipped, continuing with setup...',
  'domain.continueWithoutZone': 'Continue without zone verification?',
  'domain.configureBinding': 'Configure custom domain binding for Workers',
  'domain.configureBindingDesc':
    'Assign the base domain directly to the router Worker so Cloudflare manages its DNS and TLS certificate. Tenant subdomains continue to use wildcard routing.',
  'domain.customHostnamesDesc': 'Automate tenant vanity domains with Cloudflare Custom Hostnames.',
  'domain.customHostnamesPrivacy':
    'The token is kept only in a local secret file and uploaded as a Worker secret; it is not saved in D1, KV, or setup config.',
  'domain.customHostnamesPrompt': 'Enable Cloudflare Custom Hostnames automation?',
  'domain.action.retryCheck': 'Recheck',
  'domain.action.reloadPage': 'Reload Page',
  'domain.action.openCloudflareDashboard': 'Open Cloudflare Dashboard',
  'domain.prereq.reviewTitle': 'Custom-domain checks need a quick review',
  'domain.prereq.reviewBody':
    'If you plan to use a custom domain, retry the check after reloading the page or refreshing your Cloudflare login.',
  'domain.diagnostic.zone_found.title': 'Cloudflare zone is ready',
  'domain.diagnostic.zone_found.body':
    'The zone "{{zone}}" is available in your Cloudflare account.',
  'domain.diagnostic.zone_found.next': 'You can continue with custom-domain binding.',
  'domain.diagnostic.not_logged_in.title': 'Cloudflare login is required',
  'domain.diagnostic.not_logged_in.body':
    'Authrim could not confirm a Cloudflare login for this zone check.',
  'domain.diagnostic.not_logged_in.next':
    '1. Run `{{command}}` in your terminal.\n2. Reload this page.\n3. Recheck the zone.',
  'domain.diagnostic.token_unavailable.title': 'Cloudflare token could not be loaded',
  'domain.diagnostic.token_unavailable.body':
    'Wrangler login looks present, but the API token needed for zone access is not available yet.',
  'domain.diagnostic.token_unavailable.next':
    '1. Reload this page and recheck.\n2. If it still fails, run `{{command}}` again.\n3. Then retry the zone check.',
  'domain.diagnostic.zone_read_forbidden.title': 'Zone list access is limited',
  'domain.diagnostic.zone_read_forbidden.body':
    'The current Cloudflare token cannot read zone listings. Existing zones may still work, but automatic verification and DNS assistance are limited.',
  'domain.diagnostic.zone_read_forbidden.next':
    '1. Recheck first.\n2. If it still fails, run `{{command}}` again.\n3. Verify that the token has Zone:Read permission.\n4. If the zone already exists, you can continue manually.',
  'domain.diagnostic.zone_not_found.title': 'Zone was not found in this account',
  'domain.diagnostic.zone_not_found.body':
    'Cloudflare responded, but the zone "{{zone}}" was not visible in the current account.',
  'domain.diagnostic.zone_not_found.next':
    '1. Confirm that the zone exists in the Cloudflare account you are using.\n2. If needed, switch accounts or open the Cloudflare dashboard.\n3. Then recheck the zone.',
  'domain.diagnostic.api_error.title': 'Cloudflare API check failed',
  'domain.diagnostic.api_error.body':
    'Cloudflare returned an unexpected response while checking this zone.',
  'domain.diagnostic.api_error.next':
    'Retry the check first. If it still fails, reload this page and try again.',
  'domain.diagnostic.network_error.title': 'Cloudflare network check failed',
  'domain.diagnostic.network_error.body':
    'The zone check could not complete because Cloudflare or the network did not respond as expected.',
  'domain.diagnostic.network_error.next':
    'Retry the check first. If it still fails, reload this page and try again.',
  'domain.apiDomain': 'API / Issuer domain (e.g., auth.example.com)',
  'domain.loginUiDomain': 'Login UI domain (Enter to skip)',
  'domain.adminUiDomain': 'Admin UI domain (Enter to skip)',
  'domain.baseDomainDepthError':
    'Base Domain must be the parent domain used by tenant URLs. "{{hostname}}" has too many labels before the registered domain.',
  'domain.uiDomainDepthError':
    '{{label}} domain "{{hostname}}" is too deep for the standard tenant domain model.',
  'domain.suggestedHost': 'Suggested host: {{hostname}}',
  'domain.uiRequiresOwnRoute': '{{label}} custom domain requires its own Worker route.',
  'domain.enterDomains': 'Enter custom domains (leave empty to use Cloudflare defaults)',
  'domain.singleTenantNote': 'In single-tenant mode, Issuer URL = API domain',
  'domain.usingWorkersDev': '(using Cloudflare workers.dev domain)',
  'web.form.multiTenantEnable': 'Enable multi-tenant mode',
  'web.form.multiTenantHint': 'Create tenant subdomains under your custom domain',
  'web.form.multiTenantExamples': 'Tenant URL Examples',
  'web.form.multiTenantExampleDefaultOmitted': 'Default tenant with omitted name: {{url}}',
  'web.form.multiTenantExampleDefaultIncluded': 'Default tenant with explicit name: {{url}}',
  'web.form.multiTenantExampleOther': 'Other tenant: {{url}}',

  // Database
  'db.title': 'Database Configuration',
  'db.regionWarning': 'Database region cannot be changed after creation.',
  'db.coreDescription': 'Platform DB: Stores platform metadata and non-PII audit logs',
  'db.coreRegion': 'Core Database region',
  'db.piiDescription': 'Platform PII DB: Stores PII audit and anonymization data',
  'db.piiNote': 'Consider your data protection requirements.',
  'db.piiRegion': 'PII Database region',
  'db.creating': 'Creating database...',
  'db.created': 'Database created: {{name}}',
  'db.existing': 'Using existing database: {{name}}',
  'db.error': 'Failed to create database',
  'db.locationHints': 'Location Hints',
  'db.jurisdictionCompliance': 'Jurisdiction (Compliance)',

  // KV
  'kv.creating': 'Creating KV namespace...',
  'kv.created': 'KV namespace created: {{name}}',
  'kv.existing': 'Using existing KV namespace: {{name}}',
  'kv.error': 'Failed to create KV namespace',

  // Queue
  'queue.creating': 'Creating queue...',
  'queue.created': 'Queue created: {{name}}',
  'queue.existing': 'Using existing queue: {{name}}',
  'queue.error': 'Failed to create queue',

  // R2
  'r2.creating': 'Creating R2 bucket...',
  'r2.created': 'R2 bucket created: {{name}}',
  'r2.existing': 'Using existing R2 bucket: {{name}}',
  'r2.error': 'Failed to create R2 bucket',

  // Keys
  'keys.generating': 'Generating cryptographic keys...',
  'keys.generated': 'Keys generated ({{path}})',
  'keys.existing': 'Keys already exist for environment "{{env}}"',
  'keys.existingWarning': 'Existing keys will be overwritten.',
  'keys.replaced': 'Existing keys were replaced after environment availability was confirmed.',
  'keys.error': 'Failed to generate keys',
  'keys.regeneratePrompt': 'Regenerate keys?',
  'keys.regenerateWarning': 'This will invalidate all existing tokens!',

  // Config
  'config.saving': 'Saving configuration...',
  'config.saved': 'Configuration saved to {{path}}',
  'config.error': 'Failed to save configuration',
  'config.path': 'Configuration path',
  'config.summary': 'Configuration Summary',
  'config.infrastructure': 'Infrastructure:',
  'config.environment': 'Environment:',
  'config.workerPrefix': 'Worker Prefix:',
  'config.profile': 'Profile:',
  'config.tenantIssuer': 'Tenant & Issuer:',
  'config.mode': 'Mode:',
  'config.multiTenant': 'Multi-tenant',
  'config.singleTenant': 'Single-tenant',
  'config.baseDomain': 'Base Domain:',
  'config.issuerFormat': 'Issuer Format:',
  'config.issuerUrl': 'Issuer URL:',
  'config.defaultTenant': 'Initial Tenant:',
  'config.displayName': 'Display Name:',
  'config.publicUrls': 'Public URLs:',
  'config.apiRouter': 'API Router:',
  'config.loginUi': 'Login UI:',
  'config.adminUi': 'Admin UI:',
  'config.components': 'Components:',
  'config.featureFlags': 'Feature Flags:',
  'config.emailSettings': 'Email:',
  'config.oidcSettings': 'OIDC Settings:',
  'config.accessTtl': 'Access TTL:',
  'config.refreshTtl': 'Refresh TTL:',
  'config.authCodeTtl': 'Auth Code TTL:',
  'config.pkceRequired': 'PKCE Required:',
  'config.sharding': 'Sharding:',
  'config.authCodeShards': 'Auth Code:',
  'config.refreshTokenShards': 'Refresh Token:',
  'config.database': 'Database:',
  'config.coreDb': 'Core DB:',
  'config.piiDb': 'PII DB:',
  'config.enabled': 'Enabled',
  'config.disabled': 'Disabled',
  'config.standard': '(standard)',
  'config.notConfigured': 'Not configured (configure later)',
  'config.yes': 'Yes',
  'config.no': 'No',
  'config.shards': 'shards',
  'config.sec': 'sec',
  'config.automatic': 'Automatic',
  'config.d1Routing': 'D1 Routing:',
  'config.placement': 'Placement:',
  'config.provisioning': 'Provisioning:',
  'config.uiEnvNoApi': 'ui.env will be created after an API URL is configured.',
  'config.wranglerConfigsSaved': 'Saved {{count}} wrangler.toml master configurations',
  'config.wranglerConfigsPartial': 'Some wrangler configurations could not be saved',
  'config.wranglerConfigsSyncing': 'Syncing wrangler configurations to packages...',
  'config.wranglerConfigsSynced': 'Synced wrangler configurations to {{count}} components',
  'config.wranglerConfigsSyncFailed': 'Failed to sync wrangler configurations',

  // Deploy
  'deploy.prompt': 'Start setup with this configuration?',
  'deploy.starting': 'Running Setup...',
  'deploy.building': 'Building packages...',
  'deploy.deploying': 'Deploying to Cloudflare...',
  'deploy.success': 'Setup complete!',
  'deploy.error': 'Failed to deploy',
  'deploy.skipped': 'Deployment skipped',
  'deploy.component': 'Deploying {{component}}...',
  'deploy.uploadingSecrets': 'Uploading secrets...',
  'deploy.secretsUploaded': 'Secrets uploaded',
  'deploy.runningMigrations': 'Running database migrations...',
  'deploy.migrationsComplete': 'Migrations complete',
  'deploy.deployingWorker': 'Deploying worker {{name}}...',
  'deploy.workerDeployed': 'Worker deployed: {{name}}',
  'deploy.deployingUI': 'Deploying UI...',
  'deploy.uiDeployed': 'UI deployed',
  'deploy.creatingResources': 'Creating Cloudflare resources...',
  'deploy.resourcesFailed': 'Failed to create resources',
  'deploy.continueWithout':
    'Continue without provisioning? (you will need to create resources manually)',
  'deploy.emailSecretsSaved': 'Email secrets saved to {{path}}',
  'deploy.confirmStart': 'Start deployment?',
  'deploy.confirmDryRun': 'Run deployment in dry-run mode?',
  'deploy.cancelled': 'Deployment cancelled.',
  'deploy.wranglerChanged': 'How do you want to handle these changes?',
  'deploy.wranglerKeep': '📝 Keep manual changes (deploy as-is)',
  'deploy.wranglerBackup': '💾 Backup and overwrite with master',
  'deploy.wranglerOverwrite': '⚠️  Overwrite with master (lose changes)',
  'deploy.initialProvisioningFailed':
    'Cloudflare provisioning did not complete. No environment lock was created; run init again to resume safely.',

  // Email provider
  'email.title': 'Email Provider',
  'email.description': 'Configure email sending for magic links and verification codes.',
  'email.prompt': 'Configure email provider now?',
  'email.resendOption': 'Resend',
  'email.resendDesc': 'Modern email API for developers',
  'email.sesOption': 'AWS SES',
  'email.sesDesc': 'Amazon Simple Email Service',
  'email.smtpOption': 'SMTP',
  'email.smtpDesc': 'Generic SMTP server',
  'email.skipOption': 'None (configure later)',
  'email.skipDesc': 'Skip email configuration',
  'email.apiKeyPrompt': 'Resend API key',
  'email.apiKeyHint': 'Get your API key at: https://resend.com/api-keys',
  'email.domainHint': 'Set up domain at: https://resend.com/domains',
  'email.apiKeyRequired': 'API key is required',
  'email.apiKeyWarning': 'Warning: Resend API keys typically start with "re_"',
  'email.fromAddressPrompt': 'From email address',
  'email.fromAddressValidation': 'Please enter a valid email address',
  'email.fromNamePrompt': 'From display name (optional)',
  'email.domainVerificationRequired':
    'Domain verification required for sending from your own domain.',
  'email.seeDocumentation': 'See: https://resend.com/docs/dashboard/domains/introduction',
  'email.provider': 'Provider:',
  'email.fromAddress': 'From Address:',
  'email.fromName': 'From Name:',

  // SMS provider
  'sms.prompt': 'Configure SMS provider?',
  'sms.twilioOption': 'Twilio',
  'sms.twilioDesc': 'SMS via Twilio',
  'sms.skipOption': 'None (configure later)',
  'sms.skipDesc': 'Skip SMS configuration',
  'sms.accountSidPrompt': 'Twilio Account SID',
  'sms.authTokenPrompt': 'Twilio Auth Token',
  'sms.fromNumberPrompt': 'From phone number',

  // Social providers
  'social.prompt': 'Configure social login providers?',
  'social.googleOption': 'Google',
  'social.googleDesc': 'Sign in with Google',
  'social.githubOption': 'GitHub',
  'social.githubDesc': 'Sign in with GitHub',
  'social.appleOption': 'Apple',
  'social.appleDesc': 'Sign in with Apple',
  'social.microsoftOption': 'Microsoft',
  'social.microsoftDesc': 'Sign in with Microsoft',
  'social.skipOption': 'None (configure later)',
  'social.skipDesc': 'Skip social login configuration',
  'social.clientIdPrompt': 'Client ID',
  'social.clientSecretPrompt': 'Client Secret',

  // Cloudflare API Token
  'cf.apiTokenPrompt': 'Enter Cloudflare API Token',
  'cf.apiTokenValidation': 'Please enter a valid API Token',
  'cf.apiTokenCreationMethod': 'How do you want to create the API token?',
  'cf.apiTokenCreateFromLink': 'Create from a preconfigured link (recommended)',
  'cf.apiTokenCreateFromLinkDesc':
    'Open Cloudflare with the required permission and zone already selected',
  'cf.apiTokenCreateManually': 'Create manually',
  'cf.apiTokenCreateManuallyDesc':
    'Review the required permission and configure the token yourself',
  'cf.apiTokenTemplateUrl': 'Cloudflare token creation URL:',
  'cf.apiTokenTemplateOpenPrompt': 'Press Enter to open Cloudflare in your browser',
  'cf.apiTokenTemplateOpened': 'Opened the Cloudflare token creation page',
  'cf.apiTokenTemplateOpenFailed': 'The browser could not be opened. Open the URL below manually.',
  'cf.apiTokenManualTitle': 'Create a user API token with the following settings:',
  'cf.apiTokenManualType': 'Use an API Token, not the Global API Key.',
  'cf.apiTokenManualPermission': 'Permission: Zone > SSL and Certificates > Edit',
  'cf.apiTokenManualResource': 'Zone resource: Include > Specific zone > {{zone}}',
  'cf.apiTokenManualLeastPrivilege': 'Do not add unrelated permissions or zones.',
  'cf.apiTokenSecretOnce':
    'The token secret is shown only once. Copy it before leaving Cloudflare.',
  'cf.apiTokenSelectedZone': 'the zone used by this environment',

  // Tenant configuration
  'tenant.title': 'Tenant Mode',
  'tenant.multiTenantPrompt': 'Enable multi-tenant mode? (subdomain-based tenant isolation)',
  'tenant.multiTenantTitle': 'Multi-tenant URL Configuration',
  'tenant.multiTenantNote1': 'In multi-tenant mode:',
  'tenant.multiTenantNote2': 'Each tenant has a subdomain: https://{tenant}.{base-domain}',
  'tenant.multiTenantNote3': 'The base domain points to the router Worker',
  'tenant.multiTenantNote4': 'Issuer URL is dynamically built from Host header',
  'tenant.baseDomainPrompt': 'Base domain (e.g., authrim.com)',
  'tenant.baseDomainRequired': 'Base domain is required for multi-tenant mode',
  'tenant.baseDomainValidation': 'Please enter a valid domain (e.g., authrim.com)',
  'tenant.issuerFormat': 'Issuer URL format: https://{tenant}.{{domain}}',
  'tenant.issuerExample': 'Example: https://acme.{{domain}}',
  'tenant.defaultTenantPrompt': 'Default tenant name (identifier)',
  'tenant.defaultTenantValidation': 'Only lowercase alphanumeric and hyphens allowed',
  'tenant.displayNamePrompt': 'Default tenant display name',
  'tenant.domainSetupHint': 'Leave empty to use workers.dev in single-tenant mode.',
  'tenant.customDomainExamples': 'With a custom domain:',
  'tenant.nakedDomainExample': 'https://example.com (issuer without a tenant subdomain)',
  'tenant.subdomainExample': 'https://acme.example.com (issuer with a tenant subdomain)',
  'tenant.idRules':
    'Tenant IDs must be 1–63 characters, start with a lowercase letter, and contain only lowercase letters, numbers, and hyphens.',
  'tenant.randomIdHint':
    'A random tenant ID avoids exposing customer or business names in the issuer URL.',
  'tenant.randomIdPrompt': 'Generate a random tenant ID? ({{id}})',
  'tenant.initialDisplayName': 'Initial Tenant',
  'tenant.nakedDomainPrompt': 'Use the base domain as the issuer for the primary tenant?',
  'tenant.primaryTenantPrompt':
    'Primary tenant ID for the base domain (leave empty to use the initial tenant)',
  'tenant.singleTenantTitle': 'Single-tenant URL Configuration',
  'tenant.singleTenantNote1': 'In single-tenant mode:',
  'tenant.singleTenantNote2': 'Issuer URL = API custom domain (or workers.dev fallback)',
  'tenant.singleTenantNote3': 'All clients share the same issuer',
  'tenant.organizationName': 'Organization name (display name)',
  'tenant.uiDomainTitle': 'UI Domain Configuration',
  'tenant.customUiDomainPrompt': 'Configure custom UI domains?',
  'tenant.loginUiDomain': 'Login UI domain (e.g., login.example.com)',
  'tenant.adminUiDomain': 'Admin UI domain (e.g., admin.example.com)',

  // User ID format
  'userId.title': 'User ID Format',
  'userId.prompt': 'Select user ID format',
  'userId.nanoid': 'NanoID (recommended)',
  'userId.nanoidDesc': 'URL-safe 21-character IDs, compact and secure',
  'userId.uuid': 'UUID v4',
  'userId.uuidDesc': 'Standard 36-character UUIDs with hyphens',
  'userId.note': 'Note: This setting cannot be changed after users are created.',
  'userId.selected': 'User ID format: {{format}}',

  // Standard components
  'components.title': 'Standard Components',
  'components.note':
    'SAML, Device Flow/CIBA, VC, Social Login, and Policy Engine are installed by default.',
  'components.samlPrompt': 'Enable SAML support?',
  'components.vcPrompt': 'Enable Verifiable Credentials?',
  'components.saml': 'SAML:',
  'components.vc': 'VC:',
  'components.socialLogin': 'Social Login:',
  'components.policyEngine': 'Policy Engine:',

  // Feature flags
  'features.title': 'Feature Flags',
  'features.queuePrompt':
    'Enable Cloudflare Queues? Disabled by default. Free plan capacity is roughly 3,000 delivered messages/day; Authrim queues async audit fan-out, logging delivery retries, and export build jobs.',
  'features.r2Prompt': 'Enable Cloudflare R2 object storage?',
  'features.queue': 'Queue:',
  'features.r2': 'R2:',

  // OIDC settings
  'oidc.configurePrompt': 'Configure OIDC settings? (token TTL, etc.)',
  'oidc.title': 'OIDC Settings',
  'oidc.accessTokenTtl': 'Access Token TTL (sec)',
  'oidc.refreshTokenTtl': 'Refresh Token TTL (sec)',
  'oidc.authCodeTtl': 'Authorization Code TTL (sec)',
  'oidc.pkceRequired': 'Require PKCE?',
  'oidc.positiveInteger': 'Please enter a positive integer',

  // Sharding settings
  'sharding.configurePrompt': 'Configure sharding? (for high-load environments)',
  'sharding.title': 'Sharding Settings',
  'sharding.note': 'Note: Power of 2 recommended for shard count (4, 8, 16, 32, 64, 128)',
  'sharding.authCodeShards': 'Auth Code shard count',
  'sharding.refreshTokenShards': 'Refresh Token shard count',

  // Infrastructure
  'infra.title': 'Infrastructure (Auto-generated)',
  'infra.workersNote': 'The following Workers will be deployed:',
  'infra.router': 'Router:',
  'infra.auth': 'Auth:',
  'infra.token': 'Token:',
  'infra.management': 'Management:',
  'infra.otherWorkers': '... and other supporting workers',
  'infra.defaultEndpoints': 'Default endpoints (without custom domain):',
  'infra.api': 'API:',
  'infra.ui': 'UI:',
  'infra.workersToDeploy': 'Workers to deploy: {{workers}}',
  'infra.defaultApi': 'Default API: {{url}}',

  // Completion
  'complete.title': 'Setup Complete!',
  'complete.summary': 'Your Authrim OIDC Provider has been deployed.',
  'complete.issuerUrl': 'Issuer URL: {{url}}',
  'complete.adminUrl': 'Admin Panel: {{url}}',
  'complete.uiUrl': 'Login UI: {{url}}',
  'complete.nextSteps': 'Next Steps:',
  'complete.nextStep1': '1. Verify the deployment by visiting the issuer URL',
  'complete.nextStep2': '2. Configure OAuth clients in the Admin Panel',
  'complete.nextStep3': '3. Set up custom domains if needed',
  'complete.warning': 'Remember to keep your keys secure and backed up!',
  'complete.success': 'Setup completed successfully!',
  'complete.urls': 'URLs:',
  'complete.configLocation': 'Configuration:',
  'complete.keysLocation': 'Keys:',
  'complete.createdResources': 'Created Resources:',
  'complete.generatedFiles': 'Generated Files:',
  'complete.automaticStep1': '1. Apply schemas and deploy the complete release:',
  'complete.automaticStep2':
    '2. When prompted, create and enter a one-time Cloudflare bootstrap token.',
  'complete.automaticStep2Detail':
    'Setup registers split child tokens directly on Control and revokes the bootstrap token.',
  'complete.manualStep1': '1. Apply schemas and deploy with the current Wrangler OAuth login:',
  'complete.manualStep2':
    '2. Use Setup to execute pending provisioning operations requested from Admin.',
  'complete.manualStep2Detail':
    'Automatic provisioning is OFF; no Cloudflare API token is stored on Control.',

  // Resource provisioning
  'resource.provisioning': 'Provisioning {{resource}}...',
  'resource.provisioned': '{{resource}} provisioned successfully',
  'resource.failed': 'Failed to provision {{resource}}',
  'resource.skipped': 'Skipped {{resource}}',

  // Manage environments
  'manage.title': 'Existing Environments',
  'manage.loading': 'Loading...',
  'manage.detecting': 'Detecting environments...',
  'manage.detected': 'Detected Environments:',
  'manage.noEnvs': 'No Authrim environments found.',
  'manage.selectAction': 'Select action',
  'manage.viewDetails': 'View Details',
  'manage.viewDetailsDesc': 'Show detailed resource information',
  'manage.deleteEnv': 'Delete Environment',
  'manage.deleteEnvDesc': 'Remove environment and resources',
  'manage.backToMenu': 'Back to Main Menu',
  'manage.backToMenuDesc': 'Return to main menu',
  'manage.selectEnv': 'Select environment',
  'manage.back': 'Back',
  'manage.continueManaging': 'Continue managing environments?',

  // Load config
  'loadConfig.title': 'Load Existing Configuration',
  'loadConfig.found': 'Found {{count}} configuration(s):',
  'loadConfig.new': '(new)',
  'loadConfig.legacy': '(legacy)',
  'loadConfig.legacyDetected': 'Legacy Structure Detected',
  'loadConfig.legacyFiles': 'Legacy files:',
  'loadConfig.newBenefits': 'New structure benefits:',
  'loadConfig.benefit1': 'Environment portability (zip .authrim/prod/)',
  'loadConfig.benefit2': 'Version tracking per environment',
  'loadConfig.benefit3': 'Cleaner project structure',
  'loadConfig.migratePrompt': 'Would you like to migrate to the new structure?',
  'loadConfig.migrateOption': 'Migrate to new structure (.authrim/{env}/)',
  'loadConfig.continueOption': 'Continue with legacy structure',
  'loadConfig.migrationComplete': 'Migration completed successfully!',
  'loadConfig.validationPassed': 'Validation passed',
  'loadConfig.validationIssues': 'Validation issues:',
  'loadConfig.newLocation': 'New configuration location:',
  'loadConfig.migrationFailed': 'Migration failed:',
  'loadConfig.continuingLegacy': 'Continuing with legacy structure...',
  'loadConfig.loadThis': 'Load this configuration',
  'loadConfig.specifyOther': 'Specify different file',
  'loadConfig.noConfigFound': 'No configuration found in current directory.',
  'loadConfig.tip': 'Tip: You can specify a config file with:',
  'loadConfig.specifyPath': 'Specify file path',
  'loadConfig.enterPath': 'Enter configuration file path',
  'loadConfig.pathRequired': 'Please enter a path',
  'loadConfig.fileNotFound': 'File not found: {{path}}',
  'loadConfig.selectConfig': 'Select configuration to load',

  // Common
  'common.yes': 'Yes',
  'common.no': 'No',
  'common.example': 'Example',
  'common.comingSoon': 'coming soon',
  'common.continue': 'Continue',
  'common.cancel': 'Cancel',
  'common.skip': 'Skip',
  'common.back': 'Back',
  'common.confirm': 'Confirm',
  'common.error': 'Error',
  'common.warning': 'Warning',
  'common.success': 'Success',
  'common.info': 'Info',
  'common.loading': 'Loading...',
  'common.saving': 'Saving...',
  'common.processing': 'Processing...',
  'common.done': 'Done',
  'common.required': 'Required',
  'common.optional': 'Optional',

  // Errors
  'error.generic': 'An error occurred',
  'error.network': 'Network error',
  'error.timeout': 'Request timed out',
  'error.invalidInput': 'Invalid input',
  'error.fileNotFound': 'File not found',
  'error.permissionDenied': 'Permission denied',
  'error.configNotFound': 'Configuration not found',
  'error.configInvalid': 'Invalid configuration',
  'error.deployFailed': 'Deployment failed',
  'error.resourceCreationFailed': 'Failed to create resource',

  // Validation
  'validation.required': 'This field is required',
  'validation.invalidFormat': 'Invalid format',
  'validation.tooShort': 'Too short',
  'validation.tooLong': 'Too long',
  'validation.invalidDomain': 'Invalid domain',
  'validation.invalidEmail': 'Invalid email address',
  'validation.invalidUrl': 'Invalid URL',

  // Delete command
  'delete.title': 'Delete Environment',
  'delete.prompt': 'Select resources to delete',
  'delete.confirm': 'Are you sure you want to delete "{{env}}"?',
  'delete.confirmPermanent':
    '⚠️  This will permanently delete all resources for "{{env}}". Continue?',
  'delete.deleting': 'Deleting {{resource}}...',
  'delete.deleted': '{{resource}} deleted',
  'delete.error': 'Failed to delete {{resource}}',
  'delete.cancelled': 'Deletion cancelled',
  'delete.noEnvFound': 'No environments found',
  'delete.selectEnv': 'Select environment to delete',
  'delete.workers': 'Workers',
  'delete.databases': 'D1 Databases',
  'delete.kvNamespaces': 'KV Namespaces',
  'delete.queues': 'Queues',
  'delete.r2Buckets': 'R2 Buckets',
  'delete.pages': 'Pages projects',
  'delete.partialSuccess': 'Selected resources deleted; remaining environment state was preserved',
  'delete.inventoryUnavailable':
    'Deletion did not start because Cloudflare resource inventory could not be verified',

  // Info command
  'info.title': 'Environment Information',
  'info.loading': 'Loading environment information...',
  'info.noResources': 'No resources found',
  'info.environment': 'Environment',
  'info.issuer': 'Issuer',
  'info.workers': 'Workers',
  'info.databases': 'Databases',
  'info.kvNamespaces': 'KV Namespaces',
  'info.queues': 'Queues',
  'info.r2Buckets': 'R2 Buckets',
  'info.status': 'Status',
  'info.deployed': 'Deployed',
  'info.notDeployed': 'Not deployed',

  // Config command
  'configCmd.title': 'Configuration',
  'configCmd.showing': 'Showing configuration',
  'configCmd.validating': 'Validating configuration...',
  'configCmd.valid': 'Configuration is valid',
  'configCmd.invalid': 'Configuration is invalid',
  'configCmd.notFound': 'Configuration not found',
  'configCmd.error': 'Error reading configuration',

  // Migrate command
  'migrate.title': 'Migrate to New Structure',
  'migrate.checking': 'Checking migration status...',
  'migrate.noLegacyFound': 'No legacy structure found',
  'migrate.legacyFound': 'Legacy structure detected',
  'migrate.prompt': 'Migrate to new structure?',
  'migrate.migrating': 'Migrating...',
  'migrate.success': 'Migration successful',
  'migrate.cancelled': 'Migration cancelled.',
  'migrate.error': 'Migration failed',
  'migrate.dryRun': 'Dry run - no changes made',
  'migrate.backup': 'Creating backup...',
  'migrate.backupCreated': 'Backup created at {{path}}',

  // Security configuration
  'security.title': 'Security Settings',
  'security.description':
    'Configure data protection settings. These cannot be changed after initial data is stored.',
  'security.piiEncryption': 'PII Encryption',
  'security.piiEncryptionEnabled': 'Application-level encryption (Recommended)',
  'security.piiEncryptionEnabledDesc': 'Encrypt PII data at application level (recommended for D1)',
  'security.piiEncryptionDisabled': 'Database-level encryption only',
  'security.piiEncryptionDisabledDesc': 'Rely on managed DB encryption (for Aurora, etc.)',
  'security.domainHash': 'Email Domain Hashing',
  'security.domainHashEnabled': 'Enable domain hashing (Recommended)',
  'security.domainHashEnabledDesc': 'Hash email domains for privacy in analytics',
  'security.domainHashDisabled': 'Store domains in plain text',
  'security.domainHashDisabledDesc': 'Store email domains without hashing',
  'security.warning': '⚠️ These settings cannot be changed after data is stored',

  // Manage command
  'manage.commandTitle': 'Authrim Environment Manager',

  // Web UI specific
  'web.title': 'Authrim Setup',
  'web.subtitle': 'OIDC Provider on Cloudflare Workers',
  'web.loading': 'Loading...',
  'web.error': 'An error occurred',
  'web.retry': 'Retry',
  'web.languageSelector': 'Language',
  'web.darkMode': 'Dark',
  'web.lightMode': 'Light',
  'web.systemMode': 'System',

  // Web UI cloud platform selection
  'web.platform.title': 'Choose a cloud platform',
  'web.platform.description': 'Choose the cloud where you want to set up Authrim.',
  'web.platform.cloudflareAction': 'Set up on Cloudflare',
  'web.platform.cloudflareDescription': 'Set up Authrim on Cloudflare Workers.',
  'web.platform.awsAction': 'Set up on AWS',
  'web.platform.development': 'In development',
  'web.platform.awsScope': 'Currently supports SAML DR only',
  'web.platform.choose': 'Select',
  'web.platform.back': 'Back to cloud selection',
  'web.platform.awsTitle': 'Prepare SAML DR on AWS',
  'web.platform.awsDescription': 'Prepare a SAML IdP recovery environment for a Cloudflare outage.',
  'web.platform.awsGuide':
    'AWS setup commands currently support prerequisite checks and deployment planning. Browser-based setup is in development.',
  'web.platform.awsPrerequisites':
    'Prepare an AWS account, a region, and a profile that signs in through the dedicated role.',
  'web.platform.awsCommand': 'Prerequisite check command',
  'web.platform.awsCommandNote': 'Replace the account ID and profile name with your AWS settings.',
  'web.platform.targetPending': 'Not selected',
  'web.platform.chooseCloudflare': 'Continue to Cloudflare setup',

  // Web UI Prerequisites
  'web.prereq.title': 'Prepare',
  'web.prereq.checking': 'Checking...',
  'web.prereq.checkingRequirements': 'Checking system requirements...',
  'web.prereq.ready': 'Ready',
  'web.prereq.wranglerInstalled': 'Wrangler installed',
  'web.prereq.workersPlanPaid': 'Workers Paid plan: yes',
  'web.prereq.workersPlanFree': 'Workers Paid plan: no (Free plan)',
  'web.prereq.loggedInAs': 'Logged in as {{email}}',

  // Web UI Top Menu
  'web.menu.title': 'Get Started',
  'web.menu.subtitle': 'Choose an option to continue:',
  'web.menu.newSetup': 'New Setup',
  'web.menu.newSetupDesc': 'Create a new Authrim deployment from scratch',
  'web.menu.loadConfig': 'Load Config',
  'web.menu.loadConfigDesc': 'Resume or redeploy using existing config',
  'web.menu.manageEnv': 'Manage Environments',
  'web.menu.manageEnvDesc': 'View, inspect, or delete existing environments',

  // Web UI Setup Mode
  'web.mode.title': 'Setup Mode',
  'web.mode.subtitle': 'Choose how you want to set up Authrim:',
  'web.mode.quick': 'Quick Setup',
  'web.mode.quickDesc': 'Get started in ~5 minutes',
  'web.mode.quickEnv': 'Environment selection',
  'web.mode.quickDomain': 'Optional custom domain',
  'web.mode.quickDefault': 'Default components',
  'web.mode.recommended': 'Recommended',
  'web.mode.custom': 'Custom Setup',
  'web.mode.customDesc': 'Full control over configuration',
  'web.mode.customComp': 'Component selection',
  'web.mode.customUrl': 'URL configuration',
  'web.mode.customAdvanced': 'Advanced settings',

  // Web UI Load Config
  'web.loadConfig.title': 'Load Configuration',
  'web.loadConfig.subtitle': 'Select your authrim-config.json file:',
  'web.loadConfig.chooseFile': 'Choose File',
  'web.loadConfig.preview': 'Configuration Preview',
  'web.loadConfig.validationFailed': 'Configuration Validation Failed',
  'web.loadConfig.valid': 'Configuration is valid',
  'web.loadConfig.loadContinue': 'Load & Continue',

  // Web UI Configuration
  'web.config.title': 'Configuration',
  'web.config.components': 'Components',
  'web.config.apiRequired': 'API (required)',
  'web.config.apiDesc':
    'OIDC Provider endpoints: authorize, token, userinfo, discovery, management APIs.',
  'web.config.saml': 'SAML IdP',
  'web.config.deviceFlow': 'Device Flow / CIBA',
  'web.config.vcSdJwt': 'VC SD-JWT',
  'web.config.loginUi': 'Login UI',
  'web.config.loginUiDesc': 'Pre-built authentication UI deployed to Cloudflare Workers.',
  'web.config.adminUi': 'Admin UI',
  'web.config.adminUiDesc': 'Management dashboard for users, clients, and settings.',

  // Web UI URLs
  'web.url.title': 'URL Configuration',
  'web.url.apiDomain': 'API Domain',
  'web.url.apiDomainHint': 'Leave empty to use workers.dev subdomain',
  'web.url.loginDomain': 'Login UI Domain',
  'web.url.loginDomainHint': 'Leave empty to use workers.dev subdomain',
  'web.url.adminDomain': 'Admin UI Domain',
  'web.url.adminDomainHint': 'Leave empty to use workers.dev subdomain',

  // Web UI Database
  'web.db.title': 'Database Configuration',
  'web.db.coreTitle': 'Core Database',
  'web.db.coreSubtitle': '(Non-PII)',
  'web.db.coreDesc':
    'Stores clients, authorization codes, tokens, sessions. Can be replicated globally.',
  'web.db.piiTitle': 'PII Database',
  'web.db.piiSubtitle': '(Personal Identifiable Information)',
  'web.db.piiDesc':
    'Stores user profiles, credentials, PII. Should be in a single jurisdiction for compliance.',
  'web.db.name': 'Name',
  'web.db.region': 'Region',
  'web.db.regionAuto': 'Automatic (nearest)',
  'web.db.controlPlaneTitle': 'D1 Control Plane',
  'web.db.controlPlaneDesc':
    'Bootstrap the Control Plane and initial tenant shards. Later tenant capacity is provisioned automatically.',
  'web.db.controlPlaneWorkerDesc':
    'Authrim uses this feature to manage databases for your tenants. The required management resources are created during setup.',
  'web.db.controlPlaneTenantPlacement':
    'The initial tenant starts with its own storage location. As you add tenants, you can choose a storage location for each one.',
  'web.db.controlPlaneResolverNote':
    'Authrim automatically manages database creation and connection routing.',
  'web.db.automaticProvisioningTitle': 'Automatic tenant database creation',
  'web.db.automaticProvisioningOn': 'On (create automatically)',
  'web.db.automaticProvisioningOnDesc':
    'When tenants or data grow, Authrim automatically creates the databases it needs.',
  'web.db.automaticProvisioningTokenNote':
    'A dedicated Control Worker stores and uses the scoped Cloudflare API token needed to create tenant databases.',
  'web.db.automaticProvisioningOff': 'Off (create from Setup)',
  'web.db.automaticProvisioningOffDesc':
    'Databases are not created automatically. Create them from the Setup tool when needed.',
  'web.db.automaticProvisioningNote': 'Tenant data separation remains in place when this is off.',

  // Control Plane credentials
  'web.deploy.controlCredentialsTitle': 'Cloudflare connection',
  'web.deploy.bootstrapTokenTitle': 'Temporary Cloudflare token for automatic setup',
  'web.deploy.cloudflareLoginNote':
    'Cloudflare Dashboard login is separate from Wrangler OAuth and may ask you to sign in again.',
  'web.deploy.createBootstrapToken': 'Create one-time Cloudflare token',
  'web.deploy.bootstrapTokenLabel': 'Temporary Cloudflare token',
  'web.deploy.bootstrapTokenPlaceholder': 'Enter temporary Cloudflare token',
  'web.deploy.bootstrapTokenHelp':
    'This token is used once and revoked after the required tokens are registered.',
  'web.deploy.bootstrapTokenDescription':
    'This temporary token lets Authrim create tenant databases automatically. It needs permission to create and edit API tokens: Account API Tokens: Write/Edit for an account-owned token, or API Tokens: Write/Edit for a user-owned token. Setup uses it to create narrowly scoped API tokens for D1, Workers, KV, and R2 as needed, registers them with the Control Worker, and then revokes the temporary token.',
  'web.deploy.manualDnsSectionTitle': 'DNS settings',
  'web.deploy.bootstrapTokenCreateStatus':
    'Set End Date to {{endDate}} (UTC) in Cloudflare Dashboard, create the temporary token, then enter it below.',
  'web.deploy.bootstrapPopupBlocked':
    'The browser blocked the new tab. Allow popups and select this button again.',
  'web.deploy.bootstrapTokenRequired':
    'The Control Worker needs a one-time Cloudflare API token to create its scoped D1, Workers, KV, and R2 credentials. Create and enter it before deployment.',
  'web.deploy.cfBootstrapNote':
    'Setup issues this one-time token through your cf sign-in and revokes it when done.',
  'web.deploy.cfBootstrapFailed':
    'Setup could not issue the one-time token through cf. Create it from the Cloudflare Dashboard and paste it here.',
  'web.envDetail.automaticProvisioningTitle': 'Automatic provisioning',
  'web.envDetail.automaticProvisioningChecking': 'Checking...',
  'web.envDetail.automaticProvisioningUnavailable': 'Unavailable',
  'web.envDetail.createOneTimeCloudflareToken': 'Create one-time Cloudflare token',
  'web.envDetail.oneTimeBootstrapTokenPlaceholder': 'One-time bootstrap token',
  'web.envDetail.enableAutomaticProvisioning': 'Enable',
  'web.envDetail.enterOneTimeTokenThenEnable':
    'Set End Date to {{endDate}} (UTC), create and enter the one-time token, then select Enable.',
  'web.envDetail.bootstrapPopupBlocked': 'The browser blocked the Cloudflare Dashboard tab.',
  'web.envDetail.enterOneTimeTokenFirst': 'Enter the one-time Cloudflare token first.',
  'web.envDetail.preparingControlAuthority': 'Preparing Control provisioning authority...',
  'web.envDetail.deployingControlWorker': 'Deploying the Control Worker configuration...',
  'web.envDetail.registeringScopedCredentials': 'Registering scoped credentials...',
  'web.envDetail.automaticProvisioningOn': 'On',
  'web.envDetail.automaticProvisioningOff': 'Off',
  'web.envDetail.automaticProvisioningCredentialsRegistered':
    'Scoped Control Worker credentials are registered.',
  'web.envDetail.automaticProvisioningBlocked': 'Automatic provisioning is blocked.',
  'web.envDetail.automaticProvisioningMissing': '(missing: {{missing}})',
  'web.envDetail.automaticProvisioningRepairHint': 'Enter a new one-time token to repair it.',
  'web.envDetail.bootstrapRetainedForRetry':
    'Cloudflare returned a temporary error. The bootstrap token is still active; re-enter the same token and select Enable to resume.',
  'web.envDetail.bootstrapNotSubmittedForRetry':
    'Setup stopped before submitting the bootstrap token. It remains in the input and can be retried.',
  'web.envDetail.revokeTokensBeforeRetry':
    'Revoke the named Authrim bootstrap and child tokens in Cloudflare Dashboard before retrying.',
  'web.envDetail.bootstrapRevokedPendingReset':
    'The bootstrap token was revoked, but the pending state could not be reset. Retry or repair the pending operation.',
  'web.envDetail.bootstrapRevokedDisabled':
    'The bootstrap token was revoked and Automatic provisioning returned to Off.',

  // Web UI Email
  'web.email.title': 'Email Provider',
  'web.email.subtitle': 'Select email service for password reset and verification emails:',
  'web.email.none': 'None',
  'web.email.noneDesc': 'Email features disabled',
  'web.email.resend': 'Resend',
  'web.email.resendDesc': 'Developer-friendly email API',
  'web.email.sendgrid': 'SendGrid',
  'web.email.sendgridDesc': 'Scalable email delivery',
  'web.email.ses': 'Amazon SES',
  'web.email.sesDesc': 'AWS Simple Email Service',
  'web.email.resendConfig': 'Resend Configuration',
  'web.email.apiKey': 'API Key',
  'web.email.apiKeyPlaceholder': 're_xxxxxxxx',
  'web.email.fromAddress': 'From Address',
  'web.email.fromAddressPlaceholder': 'noreply@yourdomain.com',

  // Web UI Provision
  'web.provision.title': 'Create Cloudflare Resources',
  'web.provision.ready': 'Ready to provision',
  'web.provision.desc': 'The following resources will be created in your Cloudflare account:',
  'web.provision.createResources': 'Create Resources',
  'web.provision.saveConfig': 'Save Config',
  'web.provision.continueDeploy': 'Continue to Deploy →',

  // Web UI Deploy
  'web.deploy.title': 'Deploy',
  'web.deploy.desc': 'Deploy workers and UI to Cloudflare:',
  'web.deploy.startDeploy': 'Start Deploy',
  'web.deploy.deploying': 'Deploying...',

  // Web UI Complete
  'web.complete.title': 'Setup Complete!',
  'web.complete.desc': 'Your Authrim deployment is ready.',
  'web.complete.issuerUrl': 'Issuer URL',
  'web.complete.loginUrl': 'Login URL',
  'web.complete.adminUrl': 'Admin URL',
  'web.complete.saveConfig': 'Save Configuration',
  'web.complete.backToMain': 'Back to Main',
  'web.config.saveToFileTitle': 'Save configuration to file',
  'web.complete.backToMainTitle': 'Return to main screen',
  'web.complete.canClose': 'Setup is complete. You can safely close this window.',
  'web.complete.adminAccountTitle': 'Admin Setup URL',
  'web.complete.adminAccountImportant': 'IMPORTANT',
  'web.complete.adminAccountDesc':
    'Open this URL in your browser and register the first administrator account with a passkey. Passwords are not used. If it expires, regenerate it from environment management.',
  'web.complete.copy': 'Copy',
  'web.complete.copied': '✓ Copied',
  'web.complete.openSetup': 'Open Setup ↗',
  'web.complete.urlWarning':
    'This URL can only be used <strong>once</strong> and expires <strong>{{date}}</strong>.',
  'web.complete.adminSetupUnavailable':
    'Setup URL not available. You can configure admin access from the Admin UI later.',
  'web.complete.customDomainNote':
    'ℹ️ Custom domain: DNS propagation may take a few minutes to a few hours. If the URL above is not accessible yet, please wait and try again.',

  // Web UI Environment Management
  'web.env.title': 'Environments',
  'web.env.loading': 'Loading environments...',
  'web.env.noEnvFound': 'No environments found',
  'web.env.refresh': 'Refresh',
  'web.env.adminSetup': 'Admin Initial Setup',
  'web.env.adminSetupDesc': 'Click to create admin account for',
  'web.env.openSetup': 'Open Setup',
  'web.env.copyUrl': 'Copy',
  'web.env.deleteTitle': 'Delete Environment',
  'web.env.deleteWarning': 'The following selected resources will be deleted:',
  'web.env.confirmDelete': 'Delete Selected',
  'web.env.cancel': 'Cancel',

  // Web UI Common buttons
  'web.btn.back': 'Back',
  'web.btn.continue': 'Continue',
  'web.btn.cancel': 'Cancel',
  'web.btn.save': 'Save',
  'web.btn.skip': 'Skip',

  // Web UI Save Modal
  'web.modal.saveTitle': 'Save Configuration?',
  'web.modal.saveDesc': 'Save the configuration to your local machine for future use.',
  'web.modal.skipSave': 'Skip',
  'web.modal.saveConfig': 'Save Configuration',

  // Web UI steps
  'web.step.environment': 'Environment',
  'web.step.region': 'Region',
  'web.step.domain': 'Domain',
  'web.step.email': 'Email',
  'web.step.sms': 'SMS',
  'web.step.social': 'Social',
  'web.step.advanced': 'Advanced',
  'web.step.review': 'Review',
  'web.step.deploy': 'Deploy',

  // Web UI forms
  'web.form.submit': 'Submit',
  'web.form.next': 'Next',
  'web.form.previous': 'Previous',
  'web.form.reset': 'Reset',
  'web.form.validation': 'Please fix the errors above',

  // Web UI progress
  'web.progress.preparing': 'Preparing deployment...',
  'web.progress.creatingResources': 'Creating Cloudflare resources...',
  'web.progress.generatingKeys': 'Generating cryptographic keys...',
  'web.progress.configuringWorkers': 'Configuring workers...',
  'web.progress.deployingWorkers': 'Deploying workers...',
  'web.progress.deployingUI': 'Deploying UI...',
  'web.progress.runningMigrations': 'Running database migrations...',
  'web.progress.complete': 'Deployment complete!',
  'web.progress.failed': 'Deployment failed',

  // Web UI Form Labels
  'web.form.envName': 'Environment Name',
  'web.form.envNamePlaceholder': 'e.g., prod, main, tokyo, acme-dev',
  'web.form.envNameHint': 'Lowercase letters, numbers, and hyphens only',
  'web.form.envNameError':
    'Only lowercase letters, numbers, and hyphens are allowed (must start with a letter)',
  'web.form.baseDomain': 'Base Domain (API Domain)',
  'web.form.baseDomainPlaceholder': 'oidc.example.com',
  'web.form.baseDomainHint': 'Custom domain for Authrim. Leave empty to use workers.dev',
  'web.form.nakedDomain': 'Exclude tenant name from URL',
  'web.form.nakedDomainHint': 'Use https://example.com instead of https://{tenant}.example.com',
  'web.form.nakedDomainWarning':
    'Tenant subdomains require a custom domain. Workers.dev does not support wildcard subdomains.',
  'web.form.tenantId': 'Initial Tenant ID',
  'web.form.tenantIdPlaceholder': 'default',
  'web.form.tenantIdHint': 'First tenant identifier (lowercase, no spaces)',
  'web.form.tenantIdWorkerNote':
    '(Tenant ID is used internally. URL subdomain requires custom domain.)',
  'web.form.tenantDisplay': 'Tenant Display Name',
  'web.form.tenantDisplayPlaceholder': 'My Company',
  'web.form.tenantDisplayHint': 'Name shown on login page and consent screen',
  'web.form.userIdFormat': 'User ID Format',
  'web.form.userIdNanoid': 'NanoID (recommended)',
  'web.form.userIdUuid': 'UUID v4',
  'web.form.userIdExample': 'Example:',
  'web.form.userIdFormatHint': 'Cannot be changed after users are created.',
  'web.form.loginDomainPlaceholder': 'login.example.com',
  'web.form.adminDomainPlaceholder': 'admin.example.com',

  // Web UI Section Headers
  'web.section.apiDomain': 'API / Issuer Domain',
  'web.section.uiDomains': 'UI Domains (Optional)',
  'web.section.uiDomainsHint':
    'Custom domains for Login/Admin UIs. Each can be set independently. Leave empty to use Cloudflare Workers default.',
  'web.section.corsHint':
    'CORS: Cross-origin requests from Login/Admin UI to API are automatically allowed.',
  'web.section.configPreview': 'Configuration Preview',
  'web.section.resourceNames': 'Resource Names',

  // Web UI Preview Labels
  'web.preview.components': 'Components:',
  'web.preview.workers': 'Workers:',
  'web.preview.issuerUrl': 'Issuer URL:',
  'web.preview.loginUi': 'Login UI:',
  'web.preview.adminUi': 'Admin UI:',
  'web.preview.pagesUrl': 'Login UI Origin:',
  'web.preview.tenantDiscover': 'Tenant Selection (Common Entry):',
  'web.preview.adminAccess': 'Admin UI Access:',
  'web.preview.firstTenant': '{{name}} (Primary Tenant)',
  'web.preview.otherTenants': 'Other Tenants',
  'web.preview.allTenantsShared': '(shared by all tenants)',
  'web.preview.loginUiOriginNote': '(deployment origin; tenant login uses issuer /login)',
  'web.preview.viaApiProxy': '(proxied via same API domain)',
  'web.preview.conflictWarningTitle': '⚠️ Configuration issue',
  'web.preview.conflictWarningMsg':
    'The {{conflictUI}} custom domain is the same as the API domain ({{baseDomain}}). Since "Remove tenant from URL" is disabled, API requests to {{baseDomain}} (/authorize, /api/auth/*, etc.) will 404 and the login flow will break.',
  'web.preview.conflictActionMsg':
    'Fix: Enable "Remove tenant from URL" and set the first tenant ({{tenantName}}) as primary. Or change the {{conflictUI}} domain to a different domain (e.g. login.{{baseDomain}}).',

  // Web UI Component Labels
  'web.comp.loginUi': 'Login UI',
  'web.comp.loginUiDesc': 'User-facing login, registration, consent, and account management pages.',
  'web.comp.adminUi': 'Admin UI',
  'web.comp.adminUiDesc':
    'Admin dashboard for managing tenants, clients, users, and system settings.',
  'web.comp.adminUiVariant': 'Admin UI package',
  'web.comp.adminUiLegacy': 'Current Admin UI',
  'web.comp.adminUiLegacyDesc': 'The Admin UI in use today, with every feature.',
  'web.comp.adminUiConsole': 'Admin console (preview)',
  'web.comp.adminUiConsoleDesc':
    'The redesigned admin console. Features are added one by one; items not rebuilt yet show a placeholder. Uses the same URL and administrator passkeys as the current Admin UI.',

  // Web UI Domain Row Labels
  'web.domain.loginUi': 'Login UI',
  'web.domain.adminUi': 'Admin UI',

  // Web UI Database Section
  'web.db.introDesc':
    'Authrim uses two separate D1 databases to isolate personal data from application data.',
  'web.db.regionNote': 'Note: Database region cannot be changed after creation.',
  'web.db.coreNonPii': 'Non-PII',
  'web.db.coreDataDesc': 'Stores non-personal application data including:',
  'web.db.coreData1': 'OAuth clients and their configurations',
  'web.db.coreData2': 'Authorization codes and access tokens',
  'web.db.coreData3': 'User sessions and login state',
  'web.db.coreData4': 'Tenant settings and configurations',
  'web.db.coreData5': 'Audit logs and security events',
  'web.db.coreHint':
    'This database handles all authentication flows and should be placed close to your primary user base.',
  'web.db.piiLabel': 'Personal Identifiable Information',
  'web.db.piiDataDesc': 'Stores personal user data including:',
  'web.db.piiData1': 'User profiles (name, email, phone)',
  'web.db.piiData2': 'Passkey/WebAuthn credentials',
  'web.db.piiData3': 'User preferences and settings',
  'web.db.piiData4': 'Any custom user attributes',
  'web.db.piiHint':
    'This database contains personal data. Consider placing it in a region that complies with your data protection requirements.',
  'web.db.locationHints': 'Location Hints',
  'web.db.jurisdiction': 'Jurisdiction (Compliance)',
  'web.db.autoNearest': 'Automatic (nearest to you)',
  'web.db.northAmericaWest': 'North America (West)',
  'web.db.northAmericaEast': 'North America (East)',
  'web.db.europeWest': 'Europe (West)',
  'web.db.europeEast': 'Europe (East)',
  'web.db.asiaPacific': 'Asia Pacific',
  'web.db.oceania': 'Oceania',
  'web.db.euJurisdiction': 'EU Jurisdiction (GDPR compliance)',

  // Web UI Email Section
  'web.email.introDesc':
    'Used for sending Mail OTP and email address verification. You can configure this later if you prefer.',
  'web.email.configureLater': 'Configure later',
  'web.email.configureLaterHint':
    'Skip for now and configure it later from environment management after setup.',
  'web.email.configureCloudflare': 'Cloudflare Email Service',
  'web.email.configureCloudflareHint':
    'Use the native Workers Email Service binding. Requires a Workers Paid plan and Cloudflare DNS.',
  'web.email.configureResend': 'Resend',
  'web.email.configureResendHint': 'Send with Resend. Recommended for production use.',
  'web.email.cloudflareSetup': 'Cloudflare Email Service',
  'web.email.cloudflareRequirements': 'Requirements',
  'web.email.cloudflareRequirementPaid': 'Workers Paid Plan is required',
  'web.email.cloudflareRequirementDns': 'Cloudflare DNS/domain onboarding is required',
  'web.email.cloudflareRequirementManual':
    'Setup registers the sending domain when its zone is in this Cloudflare account; otherwise it shows what to do',
  'web.email.resendSetup': 'Resend Configuration',
  'web.email.beforeBegin': 'Before you begin:',
  'web.email.step1': 'Create a Resend account at',
  'web.email.step2': 'Add and verify your domain at',
  'web.email.step3': 'Create an API key at',
  'web.email.resendApiKey': 'Resend API Key',
  'web.email.resendApiKeyHint':
    'The API key starts with re_. It is saved as a Workers secret and is not stored in plaintext in the config file.',
  'web.email.resendApiKeyMissing': 'Please enter your Resend API key',
  'web.email.resendApiKeyConfirmInvalid':
    'API key does not start with "re_". This may not be a valid Resend API key. Continue anyway?',
  'web.email.fromEmailAddress': 'From Email Address',
  'web.email.cloudflareFromHint': 'Must be from a domain onboarded to Cloudflare Email Service',
  'web.email.fromEmailHint': 'Must be from a verified domain in your Resend account',
  'web.email.fromEmailMissing': 'Please enter a From email address',
  'web.email.fromEmailInvalid': 'Please enter a valid email address',
  'web.email.fromDisplayName': 'From Display Name (optional)',
  'web.email.fromDisplayHint': 'Displayed as the sender name in email clients',
  'web.email.saveConfigFailed': 'Failed to save email configuration',
  'web.email.domainVerificationTitle': 'Domain Verification Required',
  'web.email.domainVerificationDesc':
    'Before your domain is verified, emails can only be sent from onboarding@resend.dev (for testing).',
  'web.email.learnMore': 'Learn more about domain verification →',

  // Web UI Provision Section
  'web.provision.resourcePreview': 'Resource Names',
  'web.provision.d1Databases': 'D1 Databases',
  'web.provision.kvNamespaces': 'KV Namespaces',
  'web.provision.cryptoKeys': 'Cryptographic Keys',
  'web.provision.initializing': 'Initializing...',
  'web.provision.showLog': 'Show detailed log',
  'web.provision.hideLog': 'Hide detailed log',
  'web.provision.keysSavedTo': 'Keys saved to:',
  'web.provision.keepSafe': 'Keep this directory safe and add it to .gitignore',

  // Web UI Deploy Section
  'web.deploy.readyText': 'Ready to deploy Authrim workers to Cloudflare.',

  // Web UI Environment List
  'web.env.detectedDesc': 'Detected Authrim environments in your Cloudflare account:',
  'web.env.noEnvsDetected': 'No Authrim environments detected in this Cloudflare account.',
  'web.env.backToList': '← Back to List',
  'web.env.deleteEnv': 'Delete Environment...',

  // Web UI Environment Detail
  'web.envDetail.title': 'Environment Details',
  'web.envDetail.initialDeployRecoveryTitle': 'Initial deployment incomplete',
  'web.envDetail.initialDeployRecoveryDesc':
    'The previous deployment stopped before verification. Existing resources will be reused when you resume.',
  'web.envDetail.initialDeployRecoveryAction': 'Resume initial deployment',
  'web.envDetail.initialDeployRecoveryVerified':
    'Cloudflare state verified. Completed: {{completed}}. Resume from {{stage}}.',
  'web.envDetail.initialDeployRecoveryStageMigrations': 'database migration verification',
  'web.envDetail.initialDeployRecoveryStageControlPlane': 'initial deployment setup',
  'web.envDetail.initialDeployRecoveryStageWorkers': 'Worker deployment',
  'web.envDetail.initialDeployRecoveryStageVerification': 'post-deployment verification',
  'web.envDetail.initialDeployRecoveryResources': 'resource provisioning',
  'web.envDetail.initialDeployRecoverySchema': 'database migrations',
  'web.envDetail.initialDeployRecoveryWorkers': 'Worker deployment',
  'web.envDetail.initialDeployRecoveryRecreate':
    'The saved checkpoint does not match Cloudflare. Resume is disabled. Delete this incomplete environment and create it again.',
  'web.envDetail.initialDeployRecoveryManifestChanged':
    'The draft migration definition changed after initial deployment started, so the saved deployment state may no longer match the databases. Resume is disabled. Delete this incomplete environment and create it again.',
  'web.envDetail.initialDeployRecoveryBlocked':
    'The current state could not be verified, so resume is disabled. Check the Cloudflare connection and recheck this environment. If verification continues to fail, delete the incomplete environment and create it again.',
  'web.envDetail.initialDeployRecoveryTokenRequired':
    ' Deployment credentials need to be refreshed; a new one-time Cloudflare token will be requested.',
  'web.envDetail.adminNotConfigured': 'Admin Account Not Configured',
  'web.envDetail.adminNotConfiguredDesc':
    'Initial administrator has not been set up for this environment.',
  'web.envDetail.startPasskey': 'Start Admin Account Setup with Passkey',
  'web.envDetail.setupUrlGenerated': 'Setup URL Generated:',
  'web.envDetail.copyBtn': 'Copy',
  'web.envDetail.openSetup': 'Open Setup',
  'web.envDetail.urlValidFor':
    'This URL is valid for 1 hour. Open it in a browser to register the first admin account.',
  'web.envDetail.workers': 'Workers',
  'web.envDetail.d1Databases': 'D1 Databases',
  'web.envDetail.kvNamespaces': 'KV Namespaces',
  'web.envDetail.queues': 'Queues',
  'web.envDetail.r2Buckets': 'R2 Buckets',
  'web.envDetail.pagesProjects': 'Legacy Pages Projects',
  'web.envDetail.emailSettings': 'Email Settings',
  'web.envDetail.emailDesc':
    'Enable Cloudflare Email Service later for this environment. This updates .authrim, regenerates wrangler bindings, uploads email secrets, and redeploys ar-auth and ar-management.',
  'web.envDetail.emailCurrentProvider': 'Current Provider',
  'web.envDetail.emailCurrentStatus': 'Status',
  'web.envDetail.emailCurrentFrom': 'From Address',
  'web.envDetail.emailConfigured': 'Configured',
  'web.envDetail.emailNotConfigured': 'Not configured',
  'web.envDetail.emailProviderNone': 'Not configured',
  'web.envDetail.emailCloudflareRequirements': 'Requirements',
  'web.envDetail.emailCloudflareRequirementPaid': 'Workers Paid Plan is required',
  'web.envDetail.emailCloudflareRequirementDns': 'Cloudflare DNS/domain onboarding is required',
  'web.envDetail.emailCloudflareRequirementManual':
    'Setup registers the sending domain when its zone is in this Cloudflare account; otherwise it shows what to do',
  'emailSendingDomain.ready': '{{domain}} is ready to send with Cloudflare Email Sending.',
  'emailSendingDomain.dnsUnchecked':
    "{{domain}} is registered for sending, but setup could not read Cloudflare's DNS check. Check the domain under Email Sending in the Cloudflare dashboard.",
  'emailSendingDomain.created':
    'Setup registered {{domain}} for sending with Cloudflare Email Sending. Cloudflare adds the DNS records.',
  'emailSendingDomain.dnsIncomplete':
    '{{domain}} is registered, but Cloudflare reports missing DNS records ({{codes}}). Check the DNS records of the zone.',
  'emailSendingDomain.createdDnsIncomplete':
    'Setup registered {{domain}} for sending, but DNS records are still missing ({{codes}}). Check the DNS records of the zone.',
  'emailSendingDomain.disabled':
    '{{domain}} is registered, but sending is turned off for it. Turn it on under Email Sending in the Cloudflare dashboard.',
  'emailSendingDomain.notOnboarded':
    '{{domain}} is not registered for sending yet. Setup registers it when you deploy.',
  'emailSendingDomain.zoneNotFound':
    '{{domain}} has no zone in this Cloudflare account, so setup cannot register it. Add the domain to Email Sending in the Cloudflare dashboard yourself.',
  'emailSendingDomain.zoneNotActive':
    'The zone {{zone}} is not active yet. Finish switching its name servers, then add {{domain}} to Email Sending.',
  'emailSendingDomain.forbidden':
    'The signed-in Cloudflare credential cannot read zones or Email Sending, so setup cannot check {{domain}}. Add the domain to Email Sending in the Cloudflare dashboard yourself.',
  'emailSendingDomain.notSignedIn':
    'Setup is not signed in to Cloudflare, so it cannot check {{domain}}. Sign in, or add the domain to Email Sending in the Cloudflare dashboard yourself.',
  'emailSendingDomain.unavailable':
    'Setup could not check {{domain}} with Cloudflare. If needed, add the domain to Email Sending in the Cloudflare dashboard.',
  'emailSendingDomain.unavailableDetail':
    'Setup could not check {{domain}} with Cloudflare ({{detail}}). If needed, add the domain to Email Sending in the Cloudflare dashboard.',
  'emailSendingDomain.checking': 'Checking the sending domain...',
  'emailSendingDomain.limits': 'Sending quota: {{quota}} per {{unit}}. Recipient mode: {{mode}}.',
  'emailSendingDomain.limitsModeOnly': 'Recipient mode: {{mode}}.',
  'customDomainCheck.checking': 'Checking custom domains...',
  'customDomainCheck.attached':
    '{{hostname}} is attached to {{worker}} and its certificate is active.',
  'customDomainCheck.attachedCertificatePending':
    '{{hostname}} is attached to {{worker}}, but its certificate is not active yet. HTTPS warnings can appear until Cloudflare finishes issuing it.',
  'customDomainCheck.attachedCertificateMissing':
    '{{hostname}} is attached to {{worker}}, but no edge certificate covers it. Check SSL/TLS > Edge Certificates for the zone in the Cloudflare dashboard.',
  'customDomainCheck.attachedCertificateUnknown':
    '{{hostname}} is attached to {{worker}}. Setup could not read its certificate status.',
  'customDomainCheck.available':
    '{{hostname}} is free to attach to {{worker}}, and an active certificate already covers it.',
  'customDomainCheck.availableCertificatePending':
    '{{hostname}} is free to attach to {{worker}}. A certificate that covers it is not active yet, so HTTPS warnings can appear at first.',
  'customDomainCheck.availableCertificateOnAttach':
    '{{hostname}} is free to attach to {{worker}}. Cloudflare issues its certificate when the domain is attached, which can take a few minutes.',
  'customDomainCheck.availableCertificateUnknown':
    '{{hostname}} is free to attach to {{worker}}. Setup could not read the certificate status.',
  'customDomainCheck.attachedElsewhere':
    '{{hostname}} is attached to another Worker ({{other}}), so attaching it to {{worker}} is likely to fail. Detach it from {{other}} in the Cloudflare dashboard first, or use another hostname.',
  'customDomainCheck.configConflict':
    'The configuration gives {{hostname}} to both {{worker}} and {{other}}. A hostname can be the custom domain of one Worker only, so one of the two deployments is likely to fail. Give them different hostnames.',
  'customDomainCheck.routeConflict':
    'A route of another deployment ({{other}}: {{pattern}}) matches {{hostname}}, so requests to it would reach {{other}} instead of {{worker}}. The deployment does not start. Use an environment name or hostname that route does not match.',
  'customDomainCheck.routeShadowsDomain':
    'The wildcard routes of {{worker}} under {{hostname}} would also match {{otherHostname}}, the custom domain of another deployment ({{other}}), and answer its requests. Use an environment name or hostname that does not end the same way.',
  'customDomainCheck.dnsConflict':
    '{{hostname}} already has DNS records ({{types}}) that are not a Worker custom domain, so attaching it to {{worker}} is likely to fail. Setup does not replace them: remove them in the Cloudflare dashboard first, or use another hostname.',
  'customDomainCheck.zoneNotFound':
    'No zone for {{hostname}} was found in this Cloudflare account, so it cannot be attached to {{worker}}. Add the domain to this account first.',
  'customDomainCheck.zoneNotActive':
    'The zone {{zone}} is not active yet, so {{hostname}} cannot serve {{worker}}. Finish switching the name servers first.',
  'customDomainCheck.forbidden':
    'The signed-in Cloudflare credential may not read the zone, its DNS records or Worker domains, so setup could not check {{hostname}}.',
  'customDomainCheck.notSignedIn':
    'Setup is not signed in to Cloudflare, so it could not check {{hostname}}.',
  'customDomainCheck.unavailable':
    'Setup could not check {{hostname}} with Cloudflare. The deployment continues.',
  'customDomainCheck.unavailableDetail':
    'Setup could not check {{hostname}} with Cloudflare ({{detail}}). The deployment continues.',
  'web.envDetail.emailCloudflareFromHint':
    'When using Cloudflare Email Service, the address must belong to a domain onboarded in Cloudflare.',
  'web.envDetail.emailCloudflareSettingsLink': 'Cloudflare Email Routing settings',
  'web.envDetail.emailResendFromHint':
    'When using Resend, the domain must be added and verified in Resend.',
  'web.envDetail.emailResendDomainsLink': 'Resend Domains',
  'web.envDetail.emailFromAddress': 'From Email Address',
  'web.envDetail.emailFromName': 'From Display Name (optional)',
  'web.envDetail.emailEnableCloudflare': 'Enable Cloudflare Email Service',
  'web.envDetail.emailDeploying': 'Applying...',
  'web.envDetail.emailProgress': 'Email Setup Progress:',
  'web.envDetail.emailUpdatedSuccess': 'Cloudflare Email enabled.',
  'web.envDetail.emailUpdateFailed': 'Failed to enable Cloudflare Email.',
  'web.envDetail.emailFromMissing': 'Please enter a From email address.',
  'web.envDetail.emailFromInvalid': 'Please enter a valid email address.',
  'web.envDetail.emailSwitchProviderConfirm':
    'This environment already has another email provider configured. Switch it to Cloudflare Email Service?',
  'web.envDetail.emailStarting': 'Starting Cloudflare Email setup...',
  'web.envDetail.emailSwitchProviderToResendConfirm':
    'This environment already has another email provider configured. Switch it to Resend?',
  'web.envDetail.emailResendStarting': 'Saving Resend email configuration...',
  'web.envDetail.emailResendUpdatedSuccess': 'Resend email configuration saved.',

  // Web UI Worker Update Section
  'web.envDetail.workerUpdate': 'Update All Workers',
  'web.envDetail.workerName': 'Worker',
  'web.envDetail.deployedVersion': 'Deployed',
  'web.envDetail.localVersion': 'Local',
  'web.envDetail.updateStatus': 'Status',
  'web.envDetail.needsUpdate': 'Update',
  'web.envDetail.upToDate': 'Current',
  'web.envDetail.notDeployed': 'Not Deployed',
  'web.envDetail.updateOnlyChanged': 'Update only changed versions',
  'web.envDetail.updateIncludeUiWorkers': 'Update Admin UI / Login UI',
  'web.envDetail.updateAllWorkers': 'Update All Workers',
  'web.envDetail.refreshVersions': 'Refresh',
  'web.envDetail.updateProgress': 'Update Progress:',
  'web.envDetail.updatesAvailable': '{{count}} update(s) available',
  'web.envDetail.allUpToDate': 'All up to date',

  'web.envDetail.action': 'Action',

  // Web UI Update Section
  'web.envDetail.uiUpdate': 'Update UI (Workers)',
  'web.envDetail.uiUpdateDesc':
    'Update Admin UI or Login UI individually. These are deployed to Cloudflare Workers.',
  'web.envDetail.updateNow': 'Update',

  // Web UI Delete Section
  'web.delete.title': 'Delete Environment',
  'web.delete.warning': 'The selected resources will be deleted from this environment.',
  'web.delete.environment': 'Environment:',
  'web.delete.selectResources': 'Select resources to delete:',
  'web.delete.workers': 'Workers',
  'web.delete.d1Databases': 'D1 Databases',
  'web.delete.kvNamespaces': 'KV Namespaces',
  'web.delete.queues': 'Queues',
  'web.delete.r2Buckets': 'R2 Buckets',
  'web.delete.pagesProjects': 'Legacy Pages Projects',
  'web.delete.cancelBtn': 'Cancel',
  'web.delete.confirmBtn': 'Delete Selected',

  // Web UI Save Modal
  'web.modal.saveQuestion':
    'Would you like to save your configuration to a file before proceeding?',
  'web.modal.saveReason':
    'This allows you to resume setup later or use the same settings for another deployment.',
  'web.modal.skipBtn': 'Skip',
  'web.modal.saveBtn': 'Save Configuration',

  // Web UI Error Messages
  'web.error.wranglerNotInstalled': 'Wrangler not installed',
  'web.error.pleaseInstall': 'Please install wrangler first:',
  'web.error.notLoggedIn': 'Not logged in to Cloudflare',
  'web.error.runCommand': 'Please run this command in your terminal:',
  'web.error.thenRefresh': 'Then refresh this page.',
  'web.error.checkingPrereq': 'Error checking preparation:',
  'web.error.invalidJson': 'Invalid JSON:',
  'web.error.validationFailed': 'Validation request failed:',

  // Web UI Status Messages
  'web.status.checking': 'Checking...',
  'web.status.running': 'Running...',
  'web.status.deploying': 'Deploying...',
  'web.status.complete': 'Complete',
  'web.status.error': 'Error',
  'web.status.scanning': 'Scanning...',
  'web.status.saving': 'Saving...',
  'web.status.notDeployed': '(Not deployed)',
  'web.status.startingDeploy': 'Starting deployment...',
  'web.status.none': 'None',
  'web.status.loading': 'Loading...',
  'web.status.failedToLoad': 'Failed to load',
  'web.status.adminNotConfigured': 'Admin Not Configured',
  'web.status.initializing': 'Initializing...',
  'web.status.found': '{{count}} found',
  'web.status.serverUnreachable':
    'Cannot reach the Setup server. Check that it is still running in your terminal, restart it if needed, and try again.',
  'web.status.operationInProgress':
    'Another setup operation is already in progress. Wait for it to finish and retry.',
  'web.status.warning': 'Warning:',

  // Web UI Button Labels (dynamic)
  'web.btn.reprovision': 'Re-provision (Delete & Create)',
  'web.btn.createResources': 'Create Resources',
  'web.btn.saveConfiguration': 'Save Configuration',

  // Quick setup specific
  'quickSetup.title': 'Quick Setup',

  // Custom setup specific
  'customSetup.title': 'Custom Setup',
  'customSetup.cancelled': 'Setup cancelled.',

  // Web UI starting
  'webUi.starting': 'Starting Web UI...',

  ...awsGuidedEn,
};

export default en;

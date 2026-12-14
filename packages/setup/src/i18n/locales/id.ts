/**
 * Indonesian Translations for Authrim Setup Tool
 * Terjemahan Bahasa Indonesia (formal)
 */

import type { Translations } from '../types.js';
import { awsGuidedEn } from './aws-guided.js';

const id: Translations = {
  // Language selection
  'language.select': 'Select language / Pilih bahasa / 言語を選択',
  'language.selected': 'Bahasa: {{language}}',

  // Banner
  'banner.title': 'Pengaturan Authrim',
  'banner.subtitle': 'Penyedia OIDC di Cloudflare Workers',
  'banner.exitHint': 'Tekan Ctrl+C kapan saja untuk keluar',

  // Mode selection
  'mode.prompt': 'Pilih metode pengaturan',
  'mode.quick': 'UI Web (Disarankan)',
  'mode.quickDesc': 'Pengaturan interaktif di browser Anda',
  'mode.advanced': 'Mode CLI',
  'mode.advancedDesc': 'Pengaturan interaktif di terminal',

  // Startup menu
  'startup.description': 'Siapkan Penyedia OIDC Authrim di Cloudflare Workers.',
  'startup.cancel': 'Batal',
  'startup.cancelDesc': 'Keluar dari pengaturan',
  'startup.cancelled': 'Pengaturan dibatalkan.',
  'startup.resumeLater': 'Untuk melanjutkan nanti:',

  // Main menu
  'menu.prompt': 'Apa yang ingin Anda lakukan?',
  'menu.quick': 'Pengaturan Cepat',
  'menu.quickDesc': 'Deploy Authrim dengan konfigurasi minimal',
  'menu.custom': 'Pengaturan Kustom',
  'menu.customDesc': 'Konfigurasikan semua opsi langkah demi langkah',

  // Setup titles
  'quick.title': '⚡ Pengaturan Cepat',
  'custom.title': '🔧 Pengaturan Kustom',
  'menu.manage': 'Lihat Environment yang Ada',
  'menu.manageDesc': 'Lihat, periksa, atau hapus environment yang ada',
  'menu.load': 'Muat Konfigurasi yang Ada',
  'menu.loadDesc': 'Lanjutkan pengaturan dari authrim-config.json',
  'menu.exit': 'Keluar',
  'menu.exitDesc': 'Keluar dari pengaturan',
  'menu.goodbye': 'Sampai jumpa!',

  // Update check
  'update.checking': 'Memeriksa pembaruan...',
  'update.available': 'Pembaruan tersedia: {{localVersion}} → {{remoteVersion}}',
  'update.prompt': 'Apa yang ingin Anda lakukan?',
  'update.continue': 'Lanjutkan dengan versi saat ini ({{version}})',
  'update.continueDesc': 'Gunakan kode sumber yang ada',
  'update.update': 'Perbarui ke versi terbaru ({{version}})',
  'update.updateDesc': 'Unduh dan ganti dengan versi baru',
  'update.cancel': 'Batal',
  'update.cancelled': 'Dibatalkan.',
  'update.current': 'Menggunakan sumber Authrim (v{{version}})',

  // Source download
  'source.downloading': 'Mengunduh kode sumber...',
  'source.downloaded': 'Kode sumber diunduh ({{version}})',
  'source.extracting': 'Mengekstrak kode sumber...',
  'source.installing': 'Menginstal dependensi (ini mungkin memerlukan beberapa menit)...',
  'source.installed': 'Dependensi terinstal',
  'source.installFailed': 'Gagal menginstal dependensi',
  'source.installManually': 'Anda dapat mencoba menginstal secara manual:',
  'source.notInSourceDir': 'Kode sumber Authrim tidak ditemukan',
  'source.downloadPrompt': 'Unduh kode sumber ke {{path}}?',
  'source.downloadOption': 'Unduh kode sumber',
  'source.downloadOptionDesc': 'Unduh versi terbaru',
  'source.exitOption': 'Keluar',
  'source.exitOptionDesc': 'Keluar dari pengaturan',
  'source.cloneManually': 'Untuk clone secara manual:',
  'source.directoryExists': 'Direktori {{path}} ada tetapi bukan sumber Authrim yang valid',
  'source.replaceOption': 'Ganti dengan unduhan baru',
  'source.replaceOptionDesc': 'Hapus {{path}} dan unduh yang terbaru',
  'source.differentOption': 'Gunakan direktori lain',
  'source.differentOptionDesc': 'Tentukan lokasi lain',
  'source.enterPath': 'Masukkan path direktori:',
  'source.updateFailed': 'Pembaruan gagal',
  'source.downloadFailed': 'Unduhan gagal',
  'source.verificationWarnings': 'Peringatan verifikasi struktur sumber:',

  // WSL Environment
  'wsl.detected': 'Lingkungan WSL terdeteksi',
  'wsl.cliOnly': 'Web UI tidak tersedia di WSL. Menggunakan mode CLI.',
  'wsl.explanation': 'Untuk mengakses Web UI dari browser Windows, server perlu',
  'wsl.explanationCont': 'terikat ke 0.0.0.0 bukan localhost.',
  'wsl.securityNote': 'Catatan keamanan:',
  'wsl.securityWarning':
    'Ini akan membuat server dapat diakses dari perangkat lain di jaringan Anda.',
  'wsl.trustedNetworkOnly': 'Gunakan hanya di jaringan tepercaya.',
  'wsl.bindPrompt': 'Ikat ke 0.0.0.0 untuk akses Windows? (y/N):',
  'wsl.bindingToAll': 'Mengikat ke 0.0.0.0',
  'wsl.usingLocalhost': 'Menggunakan localhost (hanya internal WSL)',

  // Prerequisites
  'prereq.checking': 'Memeriksa status wrangler...',
  'prereq.wranglerNotInstalled': 'wrangler tidak terinstal',
  'prereq.wranglerInstallHint': 'Jalankan perintah berikut untuk menginstal:',
  'prereq.notLoggedIn': 'Belum masuk ke Cloudflare',
  'prereq.loginHint': 'Jalankan perintah berikut untuk autentikasi:',
  'prereq.loggedInAs': 'Terhubung ke Cloudflare ({{email}})',
  'prereq.authenticated': 'Terhubung ke Cloudflare',
  'prereq.checkFailed': 'Gagal memeriksa wrangler',
  'prereq.accountId': 'ID Akun: {{accountId}}',

  // Environment
  'env.prompt': 'Masukkan nama environment',
  'env.prod': 'Produksi',
  'env.prodDesc': 'Untuk penggunaan produksi',
  'env.staging': 'Staging',
  'env.stagingDesc': 'Untuk pengujian sebelum produksi',
  'env.dev': 'Development',
  'env.devDesc': 'Untuk pengembangan lokal',
  'env.custom': 'Kustom',
  'env.customDesc': 'Masukkan nama environment kustom',
  'env.customPrompt': 'Masukkan nama environment kustom',
  'env.customValidation':
    'Hanya huruf kecil, angka, dan tanda hubung yang diizinkan (contoh: prod, main, tokyo, acme-dev)',
  'env.detected': 'Environment yang Terdeteksi:',
  'env.selectExisting': 'Pilih environment yang ada',
  'env.createNew': 'Buat environment baru',
  'env.createNewDesc': 'Siapkan environment baru',
  'env.checking': 'Memeriksa environment yang ada...',
  'env.alreadyExists': 'Environment "{{env}}" sudah ada',
  'env.existingResources': 'Sumber daya yang ada:',
  'env.workers': 'Workers: {{count}}',
  'env.d1Databases': 'Database D1: {{count}}',
  'env.kvNamespaces': 'KV Namespace: {{count}}',
  'env.chooseAnother':
    'Silakan pilih nama lain atau gunakan "{{command}} manage" untuk menghapusnya terlebih dahulu.',
  'env.available': 'Nama environment tersedia',
  'env.checkFailed': 'Tidak dapat memeriksa environment yang ada (melanjutkan)',
  'env.noEnvFound': 'Tidak ada environment Authrim yang ditemukan.',

  // Region
  'region.prompt': 'Pilih wilayah',
  'region.auto': 'Otomatis (terdekat dengan Anda)',
  'region.autoDesc': 'Biarkan Cloudflare memilih wilayah terdekat',
  'region.wnam': 'Amerika Utara (Barat)',
  'region.wnamDesc': 'Amerika Utara Barat',
  'region.enam': 'Amerika Utara (Timur)',
  'region.enamDesc': 'Amerika Utara Timur',
  'region.weur': 'Eropa (Barat)',
  'region.weurDesc': 'Eropa Barat',
  'region.eeur': 'Eropa (Timur)',
  'region.eeurDesc': 'Eropa Timur',
  'region.apac': 'Asia Pasifik',
  'region.apacDesc': 'Wilayah Asia Pasifik',
  'region.oceania': 'Oseania',
  'region.oceaniaDesc': 'Australia dan Kepulauan Pasifik',
  'region.euJurisdiction': 'Yurisdiksi EU (kepatuhan GDPR)',
  'region.euJurisdictionDesc': 'Data disimpan di dalam EU',

  // UI deployment
  'ui.prompt': 'Metode deployment UI',
  'ui.pagesOption': 'Cloudflare Workers',
  'ui.pagesDesc': 'Deploy ke Cloudflare Workers (disarankan)',
  'ui.customOption': 'Domain kustom',
  'ui.customDesc': 'Gunakan hosting Anda sendiri',
  'ui.skipOption': 'Lewati',
  'ui.skipDesc': 'Lewati deployment UI',
  'ui.customPrompt': 'Masukkan URL UI kustom',

  // Domain
  'domain.prompt': 'Konfigurasikan domain kustom?',
  'domain.workersDevOption': 'Gunakan domain workers.dev',
  'domain.workersDevDesc': 'Gunakan domain default Cloudflare',
  'domain.customOption': 'Konfigurasikan domain kustom',
  'domain.customDesc': 'Gunakan domain Anda sendiri',
  'domain.customPrompt': 'Masukkan domain kustom (contoh: auth.example.com)',
  'domain.customValidation': 'Silakan masukkan domain yang valid (contoh: auth.example.com)',
  'domain.checkZoneButton': 'Periksa zona',
  'domain.checkingZone': 'Memeriksa zona Cloudflare untuk {{domain}}...',
  'domain.zoneFound': "Zona '{{zone}}' ditemukan (status: {{status}})",
  'domain.zoneNotFound': "Zona '{{zone}}' tidak ditemukan di akun Cloudflare Anda",
  'domain.zoneNotFoundHint':
    'Routing domain kustom memerlukan zona untuk ditambahkan ke Cloudflare terlebih dahulu.',
  'domain.zoneCheckFailed': 'Tidak dapat memeriksa zona',
  'domain.zoneCheckSkipped': 'Pemeriksaan zona dilewati, melanjutkan pengaturan...',
  'domain.continueWithoutZone': 'Lanjutkan tanpa verifikasi zona?',
  'domain.configureBinding': 'Konfigurasi binding domain kustom untuk Workers',
  'domain.configureBindingDesc':
    'Tetapkan domain dasar langsung ke Worker router agar Cloudflare mengelola DNS dan sertifikat TLS. Subdomain tenant tetap menggunakan routing wildcard.',
  'domain.customHostnamesDesc':
    'Otomatiskan domain khusus tenant dengan Cloudflare Custom Hostnames.',
  'domain.customHostnamesPrivacy':
    'Token hanya disimpan dalam file rahasia lokal dan diunggah sebagai rahasia Worker; token tidak disimpan di D1, KV, atau konfigurasi setup.',
  'domain.customHostnamesPrompt': 'Aktifkan otomatisasi Cloudflare Custom Hostnames?',
  'domain.action.retryCheck': 'Periksa lagi',
  'domain.action.reloadPage': 'Muat ulang halaman',
  'domain.action.openCloudflareDashboard': 'Buka dashboard Cloudflare',
  'domain.prereq.reviewTitle': 'Pemeriksaan domain kustom perlu ditinjau',
  'domain.prereq.reviewBody':
    'Jika Anda akan memakai domain kustom, coba lagi setelah memuat ulang halaman atau memperbarui login Cloudflare.',
  'domain.diagnostic.zone_found.title': 'Zona Cloudflare siap digunakan',
  'domain.diagnostic.zone_found.body': 'Zona "{{zone}}" tersedia di akun Cloudflare Anda.',
  'domain.diagnostic.zone_found.next':
    'Anda dapat melanjutkan ke konfigurasi binding domain kustom.',
  'domain.diagnostic.not_logged_in.title': 'Login Cloudflare diperlukan',
  'domain.diagnostic.not_logged_in.body':
    'Authrim tidak dapat memastikan status login Cloudflare untuk pemeriksaan zona ini.',
  'domain.diagnostic.not_logged_in.next':
    '1. Jalankan `{{command}}` di terminal.\n2. Muat ulang halaman ini.\n3. Periksa zona lagi.',
  'domain.diagnostic.token_unavailable.title': 'Token Cloudflare tidak dapat dimuat',
  'domain.diagnostic.token_unavailable.body':
    'Login Wrangler tampak ada, tetapi token API yang dibutuhkan untuk mengakses zona belum tersedia.',
  'domain.diagnostic.token_unavailable.next':
    '1. Muat ulang halaman ini lalu periksa lagi.\n2. Jika masih gagal, jalankan `{{command}}` lagi.\n3. Setelah itu ulangi pemeriksaan zona.',
  'domain.diagnostic.zone_read_forbidden.title': 'Akses ke daftar zona dibatasi',
  'domain.diagnostic.zone_read_forbidden.body':
    'Token Cloudflare saat ini tidak dapat membaca daftar zona. Zona yang sudah ada mungkin tetap berfungsi, tetapi verifikasi otomatis dan bantuan DNS akan terbatas.',
  'domain.diagnostic.zone_read_forbidden.next':
    '1. Periksa lagi terlebih dahulu.\n2. Jika masih gagal, jalankan `{{command}}` lagi.\n3. Pastikan token memiliki izin Zone:Read.\n4. Jika zona sudah ada, Anda dapat melanjutkan secara manual.',
  'domain.diagnostic.zone_not_found.title': 'Zona tidak ditemukan pada akun ini',
  'domain.diagnostic.zone_not_found.body':
    'Cloudflare merespons, tetapi zona "{{zone}}" tidak terlihat pada akun saat ini.',
  'domain.diagnostic.zone_not_found.next':
    '1. Pastikan zona tersebut ada pada akun Cloudflare yang sedang Anda gunakan.\n2. Jika perlu, ganti akun atau buka dashboard Cloudflare.\n3. Setelah itu periksa zonanya lagi.',
  'domain.diagnostic.api_error.title': 'Pemeriksaan API Cloudflare gagal',
  'domain.diagnostic.api_error.body':
    'Cloudflare mengembalikan respons yang tidak terduga saat memeriksa zona ini.',
  'domain.diagnostic.api_error.next':
    'Coba periksa lagi terlebih dahulu. Jika masih gagal, muat ulang halaman ini lalu coba lagi.',
  'domain.diagnostic.network_error.title': 'Pemeriksaan jaringan ke Cloudflare gagal',
  'domain.diagnostic.network_error.body':
    'Pemeriksaan zona tidak dapat diselesaikan karena Cloudflare atau jaringan tidak merespons seperti yang diharapkan.',
  'domain.diagnostic.network_error.next':
    'Coba periksa lagi terlebih dahulu. Jika masih gagal, muat ulang halaman ini lalu coba lagi.',
  'domain.issuerUrl': 'URL Issuer: {{url}}',
  'domain.apiDomain': 'Domain API / Issuer (contoh: auth.example.com)',
  'domain.loginUiDomain': 'Domain UI Login (Enter untuk lewati)',
  'domain.adminUiDomain': 'Domain UI Admin (Enter untuk lewati)',
  'domain.baseDomainDepthError':
    'Base Domain harus berupa domain induk yang digunakan URL tenant. "{{hostname}}" memiliki terlalu banyak label sebelum domain terdaftar.',
  'domain.uiDomainDepthError':
    'Domain {{label}} "{{hostname}}" terlalu dalam untuk model domain tenant standar.',
  'domain.suggestedHost': 'Host yang disarankan: {{hostname}}',
  'domain.uiRequiresOwnRoute': 'Domain kustom {{label}} memerlukan rute Worker sendiri.',
  'domain.enterDomains': 'Masukkan domain kustom (kosongkan untuk menggunakan default Cloudflare)',
  'domain.singleTenantNote': 'Dalam mode single-tenant, URL Issuer = domain API',
  'domain.usingWorkersDev': '(menggunakan domain Cloudflare workers.dev)',
  'web.form.multiTenantEnable': 'Aktifkan mode multi-tenant',
  'web.form.multiTenantHint': 'Buat subdomain tenant di bawah domain kustom Anda',
  'web.form.multiTenantExamples': 'Contoh URL tenant',
  'web.form.multiTenantExampleDefaultOmitted': 'Tenant default tanpa nama: {{url}}',
  'web.form.multiTenantExampleDefaultIncluded': 'Tenant default dengan nama eksplisit: {{url}}',
  'web.form.multiTenantExampleOther': 'Tenant non-default: {{url}}',

  // Database
  'db.title': 'Konfigurasi Database',
  'db.regionWarning': 'Wilayah database tidak dapat diubah setelah dibuat.',
  'db.coreDescription': 'DB platform: Menyimpan metadata dan log audit non-PII',
  'db.coreRegion': 'Wilayah Database Core',
  'db.piiDescription': 'DB PII platform: Menyimpan audit PII dan data anonimisasi',
  'db.piiNote': 'Pertimbangkan persyaratan perlindungan data Anda.',
  'db.piiRegion': 'Wilayah Database PII',
  'db.creating': 'Membuat database...',
  'db.created': 'Database dibuat: {{name}}',
  'db.existing': 'Menggunakan database yang ada: {{name}}',
  'db.error': 'Gagal membuat database',
  'db.locationHints': 'Petunjuk Lokasi',
  'db.jurisdictionCompliance': 'Yurisdiksi (Kepatuhan)',

  // KV
  'kv.creating': 'Membuat KV namespace...',
  'kv.created': 'KV namespace dibuat: {{name}}',
  'kv.existing': 'Menggunakan KV namespace yang ada: {{name}}',
  'kv.error': 'Gagal membuat KV namespace',

  // Queue
  'queue.creating': 'Membuat queue...',
  'queue.created': 'Queue dibuat: {{name}}',
  'queue.existing': 'Menggunakan queue yang ada: {{name}}',
  'queue.error': 'Gagal membuat queue',

  // R2
  'r2.creating': 'Membuat bucket R2...',
  'r2.created': 'Bucket R2 dibuat: {{name}}',
  'r2.existing': 'Menggunakan bucket R2 yang ada: {{name}}',
  'r2.error': 'Gagal membuat bucket R2',

  // Keys
  'keys.generating': 'Menghasilkan kunci kriptografi...',
  'keys.generated': 'Kunci dihasilkan ({{path}})',
  'keys.existing': 'Kunci sudah ada untuk environment "{{env}}"',
  'keys.existingWarning': 'Kunci yang ada akan ditimpa.',
  'keys.replaced': 'Kunci yang ada diganti setelah ketersediaan environment dikonfirmasi.',
  'keys.error': 'Gagal menghasilkan kunci',
  'keys.regeneratePrompt': 'Regenerasi kunci?',
  'keys.regenerateWarning': 'Ini akan membatalkan semua token yang ada!',

  // Config
  'config.saving': 'Menyimpan konfigurasi...',
  'config.saved': 'Konfigurasi disimpan ke {{path}}',
  'config.error': 'Gagal menyimpan konfigurasi',
  'config.path': 'Path konfigurasi',
  'config.summary': 'Ringkasan Konfigurasi',
  'config.infrastructure': 'Infrastruktur:',
  'config.environment': 'Environment:',
  'config.workerPrefix': 'Prefix Worker:',
  'config.profile': 'Profil:',
  'config.tenantIssuer': 'Tenant & Issuer:',
  'config.mode': 'Mode:',
  'config.multiTenant': 'Multi-tenant',
  'config.singleTenant': 'Single-tenant',
  'config.baseDomain': 'Domain Dasar:',
  'config.issuerFormat': 'Format Issuer:',
  'config.issuerUrl': 'URL Issuer:',
  'config.defaultTenant': 'Tenant Default:',
  'config.displayName': 'Nama Tampilan:',
  'config.publicUrls': 'URL Publik:',
  'config.apiRouter': 'Router API:',
  'config.loginUi': 'UI Login:',
  'config.adminUi': 'UI Admin:',
  'config.components': 'Komponen:',
  'config.featureFlags': 'Feature Flags:',
  'config.emailSettings': 'Email:',
  'config.oidcSettings': 'Pengaturan OIDC:',
  'config.accessTtl': 'TTL Access:',
  'config.refreshTtl': 'TTL Refresh:',
  'config.authCodeTtl': 'TTL Auth Code:',
  'config.pkceRequired': 'PKCE Diperlukan:',
  'config.sharding': 'Sharding:',
  'config.authCodeShards': 'Auth Code:',
  'config.refreshTokenShards': 'Refresh Token:',
  'config.database': 'Database:',
  'config.coreDb': 'Core DB:',
  'config.piiDb': 'PII DB:',
  'config.enabled': 'Diaktifkan',
  'config.disabled': 'Dinonaktifkan',
  'config.standard': '(standar)',
  'config.notConfigured': 'Tidak dikonfigurasi (konfigurasikan nanti)',
  'config.yes': 'Ya',
  'config.no': 'Tidak',
  'config.shards': 'shard',
  'config.sec': 'detik',
  'config.automatic': 'Otomatis',
  'config.d1Routing': 'Routing D1:',
  'config.placement': 'Penempatan:',
  'config.provisioning': 'Penyediaan:',
  'config.uiEnvNoApi': 'ui.env akan dibuat setelah URL API dikonfigurasi.',
  'config.wranglerConfigsSaved': 'Menyimpan {{count}} konfigurasi master wrangler.toml',
  'config.wranglerConfigsPartial': 'Beberapa konfigurasi wrangler tidak dapat disimpan',
  'config.wranglerConfigsSyncing': 'Menyinkronkan konfigurasi wrangler ke paket...',
  'config.wranglerConfigsSynced': 'Konfigurasi wrangler disinkronkan ke {{count}} komponen',
  'config.wranglerConfigsSyncFailed': 'Gagal menyinkronkan konfigurasi wrangler',

  // Deploy
  'deploy.prompt': 'Mulai pengaturan dengan konfigurasi ini?',
  'deploy.starting': 'Menjalankan Pengaturan...',
  'deploy.building': 'Membangun paket...',
  'deploy.deploying': 'Mendeploy ke Cloudflare...',
  'deploy.success': 'Pengaturan selesai!',
  'deploy.error': 'Gagal mendeploy',
  'deploy.skipped': 'Deployment dilewati',
  'deploy.component': 'Mendeploy {{component}}...',
  'deploy.uploadingSecrets': 'Mengunggah secrets...',
  'deploy.secretsUploaded': 'Secrets diunggah',
  'deploy.runningMigrations': 'Menjalankan migrasi database...',
  'deploy.migrationsComplete': 'Migrasi selesai',
  'deploy.deployingWorker': 'Mendeploy worker {{name}}...',
  'deploy.workerDeployed': 'Worker dideploy: {{name}}',
  'deploy.deployingUI': 'Mendeploy UI...',
  'deploy.uiDeployed': 'UI dideploy',
  'deploy.creatingResources': 'Membuat sumber daya Cloudflare...',
  'deploy.resourcesFailed': 'Gagal membuat sumber daya',
  'deploy.continueWithout':
    'Lanjutkan tanpa provisioning? (Anda perlu membuat sumber daya secara manual)',
  'deploy.emailSecretsSaved': 'Secret email disimpan ke {{path}}',
  'deploy.confirmStart': 'Mulai deployment?',
  'deploy.confirmDryRun': 'Jalankan deployment dalam mode dry-run?',
  'deploy.cancelled': 'Deployment dibatalkan.',
  'deploy.wranglerChanged': 'Bagaimana Anda ingin menangani perubahan ini?',
  'deploy.wranglerKeep': '📝 Simpan perubahan manual (deploy apa adanya)',
  'deploy.wranglerBackup': '💾 Backup dan timpa dengan master',
  'deploy.wranglerOverwrite': '⚠️  Timpa dengan master (kehilangan perubahan)',
  'deploy.initialProvisioningFailed':
    'Penyediaan Cloudflare tidak selesai. Kunci lingkungan tidak dibuat; jalankan init lagi untuk melanjutkan dengan aman.',

  // Email provider
  'email.title': 'Penyedia Email',
  'email.description': 'Konfigurasikan pengiriman email untuk magic link dan kode verifikasi.',
  'email.prompt': 'Konfigurasikan penyedia email sekarang?',
  'email.resendOption': 'Resend',
  'email.resendDesc': 'API email modern untuk developer',
  'email.sesOption': 'AWS SES',
  'email.sesDesc': 'Amazon Simple Email Service',
  'email.smtpOption': 'SMTP',
  'email.smtpDesc': 'Server SMTP umum',
  'email.skipOption': 'Tidak (konfigurasikan nanti)',
  'email.skipDesc': 'Lewati konfigurasi email',
  'email.apiKeyPrompt': 'API key Resend',
  'email.apiKeyHint': 'Dapatkan API key Anda di: https://resend.com/api-keys',
  'email.domainHint': 'Siapkan domain di: https://resend.com/domains',
  'email.apiKeyRequired': 'API key diperlukan',
  'email.apiKeyWarning': 'Peringatan: API key Resend biasanya dimulai dengan "re_"',
  'email.fromAddressPrompt': 'Alamat email pengirim',
  'email.fromAddressValidation': 'Silakan masukkan alamat email yang valid',
  'email.fromNamePrompt': 'Nama tampilan pengirim (opsional)',
  'email.domainVerificationRequired':
    'Verifikasi domain diperlukan untuk mengirim dari domain Anda sendiri.',
  'email.seeDocumentation': 'Lihat: https://resend.com/docs/dashboard/domains/introduction',
  'email.provider': 'Penyedia:',
  'email.fromAddress': 'Alamat Pengirim:',
  'email.fromName': 'Nama Pengirim:',

  // SMS provider
  'sms.prompt': 'Konfigurasikan penyedia SMS?',
  'sms.twilioOption': 'Twilio',
  'sms.twilioDesc': 'SMS via Twilio',
  'sms.skipOption': 'Tidak (konfigurasikan nanti)',
  'sms.skipDesc': 'Lewati konfigurasi SMS',
  'sms.accountSidPrompt': 'Twilio Account SID',
  'sms.authTokenPrompt': 'Twilio Auth Token',
  'sms.fromNumberPrompt': 'Nomor telepon pengirim',

  // Social providers
  'social.prompt': 'Konfigurasikan penyedia login sosial?',
  'social.googleOption': 'Google',
  'social.googleDesc': 'Masuk dengan Google',
  'social.githubOption': 'GitHub',
  'social.githubDesc': 'Masuk dengan GitHub',
  'social.appleOption': 'Apple',
  'social.appleDesc': 'Masuk dengan Apple',
  'social.microsoftOption': 'Microsoft',
  'social.microsoftDesc': 'Masuk dengan Microsoft',
  'social.skipOption': 'Tidak (konfigurasikan nanti)',
  'social.skipDesc': 'Lewati konfigurasi login sosial',
  'social.clientIdPrompt': 'Client ID',
  'social.clientSecretPrompt': 'Client Secret',

  // Cloudflare API Token
  'cf.apiTokenPrompt': 'Masukkan Token API Cloudflare',
  'cf.apiTokenValidation': 'Silakan masukkan Token API yang valid',
  'cf.apiTokenCreationMethod': 'Bagaimana Anda ingin membuat token API?',
  'cf.apiTokenCreateFromLink': 'Buat dari tautan yang sudah dikonfigurasi (disarankan)',
  'cf.apiTokenCreateFromLinkDesc':
    'Buka Cloudflare dengan izin dan zona yang diperlukan sudah dipilih',
  'cf.apiTokenCreateManually': 'Buat secara manual',
  'cf.apiTokenCreateManuallyDesc': 'Tinjau izin yang diperlukan dan konfigurasikan token sendiri',
  'cf.apiTokenTemplateUrl': 'URL pembuatan token Cloudflare:',
  'cf.apiTokenTemplateOpenPrompt': 'Tekan Enter untuk membuka Cloudflare di browser',
  'cf.apiTokenTemplateOpened': 'Halaman pembuatan token Cloudflare telah dibuka',
  'cf.apiTokenTemplateOpenFailed': 'Browser tidak dapat dibuka. Buka URL berikut secara manual.',
  'cf.apiTokenManualTitle': 'Buat token API pengguna dengan pengaturan berikut:',
  'cf.apiTokenManualType': 'Gunakan API Token, bukan Global API Key.',
  'cf.apiTokenManualPermission': 'Izin: Zone > SSL and Certificates > Edit',
  'cf.apiTokenManualResource': 'Sumber daya zona: Include > Specific zone > {{zone}}',
  'cf.apiTokenManualLeastPrivilege': 'Jangan tambahkan izin atau zona yang tidak terkait.',
  'cf.apiTokenSecretOnce':
    'Rahasia token hanya ditampilkan sekali. Salin sebelum meninggalkan Cloudflare.',
  'cf.apiTokenSelectedZone': 'zona yang digunakan lingkungan ini',

  // Tenant configuration
  'tenant.title': 'Mode Tenant',
  'tenant.multiTenantPrompt': 'Aktifkan mode multi-tenant? (isolasi tenant berbasis subdomain)',
  'tenant.multiTenantTitle': 'Konfigurasi URL Multi-tenant',
  'tenant.multiTenantNote1': 'Dalam mode multi-tenant:',
  'tenant.multiTenantNote2': 'Setiap tenant memiliki subdomain: https://{tenant}.{base-domain}',
  'tenant.multiTenantNote3': 'Domain dasar mengarah ke Worker router',
  'tenant.multiTenantNote4': 'URL Issuer dibangun secara dinamis dari header Host',
  'tenant.baseDomainPrompt': 'Domain dasar (contoh: authrim.com)',
  'tenant.baseDomainRequired': 'Domain dasar diperlukan untuk mode multi-tenant',
  'tenant.baseDomainValidation': 'Silakan masukkan domain yang valid (contoh: authrim.com)',
  'tenant.issuerFormat': 'Format URL Issuer: https://{tenant}.{{domain}}',
  'tenant.issuerExample': 'Contoh: https://acme.{{domain}}',
  'tenant.defaultTenantPrompt': 'Nama tenant default (identifier)',
  'tenant.defaultTenantValidation': 'Hanya huruf kecil, angka, dan tanda hubung yang diizinkan',
  'tenant.displayNamePrompt': 'Nama tampilan tenant default',
  'tenant.domainSetupHint': 'Kosongkan untuk memakai workers.dev dalam mode tenant tunggal.',
  'tenant.customDomainExamples': 'Dengan domain kustom:',
  'tenant.nakedDomainExample': 'https://example.com (issuer tanpa subdomain tenant)',
  'tenant.subdomainExample': 'https://acme.example.com (issuer dengan subdomain tenant)',
  'tenant.idRules':
    'ID tenant harus 1–63 karakter, diawali huruf kecil, dan hanya berisi huruf kecil, angka, serta tanda hubung.',
  'tenant.randomIdHint':
    'ID tenant acak mencegah nama pelanggan atau bisnis terlihat pada URL issuer.',
  'tenant.randomIdPrompt': 'Buat ID tenant acak? ({{id}})',
  'tenant.initialDisplayName': 'Tenant Awal',
  'tenant.nakedDomainPrompt': 'Gunakan domain dasar sebagai issuer untuk tenant utama?',
  'tenant.primaryTenantPrompt':
    'ID tenant utama untuk domain dasar (kosongkan untuk memakai tenant awal)',
  'tenant.singleTenantTitle': 'Konfigurasi URL Single-tenant',
  'tenant.singleTenantNote1': 'Dalam mode single-tenant:',
  'tenant.singleTenantNote2': 'URL Issuer = domain kustom API (atau fallback workers.dev)',
  'tenant.singleTenantNote3': 'Semua klien berbagi issuer yang sama',
  'tenant.organizationName': 'Nama organisasi (nama tampilan)',
  'tenant.uiDomainTitle': 'Konfigurasi Domain UI',
  'tenant.customUiDomainPrompt': 'Konfigurasikan domain UI kustom?',
  'tenant.loginUiDomain': 'Domain UI Login (contoh: login.example.com)',
  'tenant.adminUiDomain': 'Domain UI Admin (contoh: admin.example.com)',

  // User ID format
  'userId.title': 'Format ID Pengguna',
  'userId.prompt': 'Pilih format ID pengguna',
  'userId.nanoid': 'NanoID (disarankan)',
  'userId.nanoidDesc': 'ID 21 karakter yang aman untuk URL, ringkas dan aman',
  'userId.uuid': 'UUID v4',
  'userId.uuidDesc': 'UUID standar 36 karakter dengan tanda hubung',
  'userId.note': 'Catatan: Pengaturan ini tidak dapat diubah setelah pengguna dibuat.',
  'userId.selected': 'Format ID pengguna: {{format}}',

  // Standard components
  'components.title': 'Komponen Standar',
  'components.note':
    'SAML, Device Flow/CIBA, VC, Login Sosial, dan Policy Engine dipasang secara default.',
  'components.samlPrompt': 'Aktifkan dukungan SAML?',
  'components.vcPrompt': 'Aktifkan Verifiable Credentials?',
  'components.saml': 'SAML:',
  'components.vc': 'VC:',
  'components.socialLogin': 'Login Sosial:',
  'components.policyEngine': 'Policy Engine:',

  // Feature flags
  'features.title': 'Feature Flags',
  'features.queuePrompt': 'Aktifkan Cloudflare Queues? (untuk log audit)',
  'features.r2Prompt': 'Aktifkan penyimpanan objek Cloudflare R2?',
  'features.queue': 'Queue:',
  'features.r2': 'R2:',

  // OIDC settings
  'oidc.configurePrompt': 'Konfigurasikan pengaturan OIDC? (TTL token, dll.)',
  'oidc.title': 'Pengaturan OIDC',
  'oidc.accessTokenTtl': 'TTL Access Token (detik)',
  'oidc.refreshTokenTtl': 'TTL Refresh Token (detik)',
  'oidc.authCodeTtl': 'TTL Authorization Code (detik)',
  'oidc.pkceRequired': 'Wajibkan PKCE?',
  'oidc.positiveInteger': 'Silakan masukkan bilangan bulat positif',

  // Sharding settings
  'sharding.configurePrompt': 'Konfigurasikan sharding? (untuk environment beban tinggi)',
  'sharding.title': 'Pengaturan Sharding',
  'sharding.note': 'Catatan: Disarankan pangkat 2 untuk jumlah shard (4, 8, 16, 32, 64, 128)',
  'sharding.authCodeShards': 'Jumlah shard Auth Code',
  'sharding.refreshTokenShards': 'Jumlah shard Refresh Token',

  // Infrastructure
  'infra.title': 'Infrastruktur (Dibuat Otomatis)',
  'infra.workersNote': 'Workers berikut akan dideploy:',
  'infra.router': 'Router:',
  'infra.auth': 'Auth:',
  'infra.token': 'Token:',
  'infra.management': 'Management:',
  'infra.otherWorkers': '... dan worker pendukung lainnya',
  'infra.defaultEndpoints': 'Endpoint default (tanpa domain kustom):',
  'infra.api': 'API:',
  'infra.ui': 'UI:',
  'infra.workersToDeploy': 'Workers untuk dideploy: {{workers}}',
  'infra.defaultApi': 'API Default: {{url}}',

  // Completion
  'complete.title': 'Pengaturan Selesai!',
  'complete.summary': 'Penyedia OIDC Authrim Anda telah dideploy.',
  'complete.issuerUrl': 'URL Issuer: {{url}}',
  'complete.adminUrl': 'Panel Admin: {{url}}',
  'complete.uiUrl': 'UI Login: {{url}}',
  'complete.nextSteps': 'Langkah Selanjutnya:',
  'complete.nextStep1': '1. Verifikasi deployment dengan mengunjungi URL issuer',
  'complete.nextStep2': '2. Konfigurasikan klien OAuth di Panel Admin',
  'complete.nextStep3': '3. Siapkan domain kustom jika diperlukan',
  'complete.warning': 'Ingat untuk menjaga kunci Anda tetap aman dan dicadangkan!',
  'complete.success': 'Pengaturan berhasil diselesaikan!',
  'complete.urls': 'URL:',
  'complete.configLocation': 'Konfigurasi:',
  'complete.keysLocation': 'Kunci:',
  'complete.createdResources': 'Sumber Daya yang Dibuat:',
  'complete.generatedFiles': 'File yang Dihasilkan:',
  'complete.automaticStep1': '1. Terapkan skema dan deploy rilis lengkap:',
  'complete.automaticStep2':
    '2. Saat diminta, buat dan masukkan token bootstrap Cloudflare sekali pakai.',
  'complete.automaticStep2Detail':
    'Setup mendaftarkan token turunan terpisah langsung ke Control dan mencabut token bootstrap.',
  'complete.manualStep1': '1. Terapkan skema dan deploy dengan login OAuth Wrangler saat ini:',
  'complete.manualStep2':
    '2. Gunakan Setup untuk menjalankan operasi penyediaan tertunda yang diminta dari Admin.',
  'complete.manualStep2Detail':
    'Penyediaan otomatis nonaktif; tidak ada token API Cloudflare yang disimpan di Control.',

  // Resource provisioning
  'resource.provisioning': 'Menyediakan {{resource}}...',
  'resource.provisioned': '{{resource}} berhasil disediakan',
  'resource.failed': 'Gagal menyediakan {{resource}}',
  'resource.skipped': 'Dilewati {{resource}}',

  // Manage environments
  'manage.title': 'Environment yang Ada',
  'manage.loading': 'Memuat...',
  'manage.detecting': 'Mendeteksi environment...',
  'manage.detected': 'Environment yang Terdeteksi:',
  'manage.noEnvs': 'Tidak ada environment Authrim yang ditemukan.',
  'manage.selectAction': 'Pilih aksi',
  'manage.viewDetails': 'Lihat Detail',
  'manage.viewDetailsDesc': 'Tampilkan informasi sumber daya terperinci',
  'manage.deleteEnv': 'Hapus Environment',
  'manage.deleteEnvDesc': 'Hapus environment dan sumber daya',
  'manage.backToMenu': 'Kembali ke Menu Utama',
  'manage.backToMenuDesc': 'Kembali ke menu utama',
  'manage.selectEnv': 'Pilih environment',
  'manage.back': 'Kembali',
  'manage.continueManaging': 'Lanjutkan mengelola environment?',

  // Load config
  'loadConfig.title': 'Muat Konfigurasi yang Ada',
  'loadConfig.found': 'Ditemukan {{count}} konfigurasi:',
  'loadConfig.new': '(baru)',
  'loadConfig.legacy': '(legacy)',
  'loadConfig.legacyDetected': 'Struktur Legacy Terdeteksi',
  'loadConfig.legacyFiles': 'File legacy:',
  'loadConfig.newBenefits': 'Manfaat struktur baru:',
  'loadConfig.benefit1': 'Portabilitas environment (zip .authrim/prod/)',
  'loadConfig.benefit2': 'Pelacakan versi per environment',
  'loadConfig.benefit3': 'Struktur proyek yang lebih bersih',
  'loadConfig.migratePrompt': 'Apakah Anda ingin bermigrasi ke struktur baru?',
  'loadConfig.migrateOption': 'Migrasi ke struktur baru (.authrim/{env}/)',
  'loadConfig.continueOption': 'Lanjutkan dengan struktur legacy',
  'loadConfig.migrationComplete': 'Migrasi berhasil diselesaikan!',
  'loadConfig.validationPassed': 'Validasi berhasil',
  'loadConfig.validationIssues': 'Masalah validasi:',
  'loadConfig.newLocation': 'Lokasi konfigurasi baru:',
  'loadConfig.migrationFailed': 'Migrasi gagal:',
  'loadConfig.continuingLegacy': 'Melanjutkan dengan struktur legacy...',
  'loadConfig.loadThis': 'Muat konfigurasi ini',
  'loadConfig.specifyOther': 'Tentukan file lain',
  'loadConfig.noConfigFound': 'Tidak ada konfigurasi yang ditemukan di direktori saat ini.',
  'loadConfig.tip': 'Tips: Anda dapat menentukan file konfigurasi dengan:',
  'loadConfig.specifyPath': 'Tentukan path file',
  'loadConfig.enterPath': 'Masukkan path file konfigurasi',
  'loadConfig.pathRequired': 'Silakan masukkan path',
  'loadConfig.fileNotFound': 'File tidak ditemukan: {{path}}',
  'loadConfig.selectConfig': 'Pilih konfigurasi untuk dimuat',

  // Common
  'common.yes': 'Ya',
  'common.no': 'Tidak',
  'common.example': 'Contoh',
  'common.comingSoon': 'segera hadir',
  'common.continue': 'Lanjutkan',
  'common.cancel': 'Batal',
  'common.skip': 'Lewati',
  'common.back': 'Kembali',
  'common.confirm': 'Konfirmasi',
  'common.error': 'Error',
  'common.warning': 'Peringatan',
  'common.success': 'Berhasil',
  'common.info': 'Info',
  'common.loading': 'Memuat...',
  'common.saving': 'Menyimpan...',
  'common.processing': 'Memproses...',
  'common.done': 'Selesai',
  'common.required': 'Wajib',
  'common.optional': 'Opsional',

  // Errors
  'error.generic': 'Terjadi kesalahan',
  'error.network': 'Kesalahan jaringan',
  'error.timeout': 'Waktu permintaan habis',
  'error.invalidInput': 'Input tidak valid',
  'error.fileNotFound': 'File tidak ditemukan',
  'error.permissionDenied': 'Izin ditolak',
  'error.configNotFound': 'Konfigurasi tidak ditemukan',
  'error.configInvalid': 'Konfigurasi tidak valid',
  'error.deployFailed': 'Deployment gagal',
  'error.resourceCreationFailed': 'Gagal membuat sumber daya',

  // Validation
  'validation.required': 'Field ini wajib diisi',
  'validation.invalidFormat': 'Format tidak valid',
  'validation.tooShort': 'Terlalu pendek',
  'validation.tooLong': 'Terlalu panjang',
  'validation.invalidDomain': 'Domain tidak valid',
  'validation.invalidEmail': 'Alamat email tidak valid',
  'validation.invalidUrl': 'URL tidak valid',

  // Delete command
  'delete.title': 'Hapus Environment',
  'delete.prompt': 'Pilih sumber daya untuk dihapus',
  'delete.confirm': 'Apakah Anda yakin ingin menghapus "{{env}}"?',
  'delete.confirmPermanent':
    '⚠️  Ini akan menghapus semua sumber daya untuk "{{env}}" secara permanen. Lanjutkan?',
  'delete.deleting': 'Menghapus {{resource}}...',
  'delete.deleted': '{{resource}} dihapus',
  'delete.error': 'Gagal menghapus {{resource}}',
  'delete.cancelled': 'Penghapusan dibatalkan',
  'delete.noEnvFound': 'Tidak ada environment yang ditemukan',
  'delete.selectEnv': 'Pilih environment untuk dihapus',
  'delete.workers': 'Workers',
  'delete.databases': 'Database D1',
  'delete.kvNamespaces': 'KV Namespace',
  'delete.queues': 'Queue',
  'delete.r2Buckets': 'Bucket R2',
  'delete.pages': 'Proyek Pages',
  'delete.partialSuccess':
    'Resource yang dipilih telah dihapus dan status environment lainnya tetap disimpan',
  'delete.inventoryUnavailable':
    'Penghapusan tidak dimulai karena inventaris resource Cloudflare tidak dapat diverifikasi',

  // Info command
  'info.title': 'Informasi Environment',
  'info.loading': 'Memuat informasi environment...',
  'info.noResources': 'Tidak ada sumber daya yang ditemukan',
  'info.environment': 'Environment',
  'info.issuer': 'Issuer',
  'info.workers': 'Workers',
  'info.databases': 'Database',
  'info.kvNamespaces': 'KV Namespace',
  'info.queues': 'Queue',
  'info.r2Buckets': 'Bucket R2',
  'info.status': 'Status',
  'info.deployed': 'Dideploy',
  'info.notDeployed': 'Tidak dideploy',

  // Config command
  'configCmd.title': 'Konfigurasi',
  'configCmd.showing': 'Menampilkan konfigurasi',
  'configCmd.validating': 'Memvalidasi konfigurasi...',
  'configCmd.valid': 'Konfigurasi valid',
  'configCmd.invalid': 'Konfigurasi tidak valid',
  'configCmd.notFound': 'Konfigurasi tidak ditemukan',
  'configCmd.error': 'Error membaca konfigurasi',

  // Migrate command
  'migrate.title': 'Migrasi ke Struktur Baru',
  'migrate.checking': 'Memeriksa status migrasi...',
  'migrate.noLegacyFound': 'Tidak ada struktur legacy yang ditemukan',
  'migrate.legacyFound': 'Struktur legacy terdeteksi',
  'migrate.prompt': 'Migrasi ke struktur baru?',
  'migrate.migrating': 'Melakukan migrasi...',
  'migrate.success': 'Migrasi berhasil',
  'migrate.cancelled': 'Migrasi dibatalkan.',
  'migrate.error': 'Migrasi gagal',
  'migrate.dryRun': 'Dry run - tidak ada perubahan yang dibuat',
  'migrate.backup': 'Membuat backup...',
  'migrate.backupCreated': 'Backup dibuat di {{path}}',

  // Security configuration
  'security.title': 'Pengaturan Keamanan',
  'security.description':
    'Konfigurasikan pengaturan perlindungan data. Pengaturan ini tidak dapat diubah setelah data awal disimpan.',
  'security.piiEncryption': 'Enkripsi PII',
  'security.piiEncryptionEnabled': 'Enkripsi tingkat aplikasi (Direkomendasikan)',
  'security.piiEncryptionEnabledDesc':
    'Enkripsi data PII di tingkat aplikasi (direkomendasikan untuk D1)',
  'security.piiEncryptionDisabled': 'Hanya enkripsi tingkat database',
  'security.piiEncryptionDisabledDesc': 'Mengandalkan enkripsi DB terkelola (untuk Aurora, dll.)',
  'security.domainHash': 'Hash Domain Email',
  'security.domainHashEnabled': 'Aktifkan hash domain (Direkomendasikan)',
  'security.domainHashEnabledDesc': 'Hash domain email untuk privasi dalam analitik',
  'security.domainHashDisabled': 'Simpan domain dalam teks biasa',
  'security.domainHashDisabledDesc': 'Simpan domain email tanpa hash',
  'security.warning': '⚠️ Pengaturan ini tidak dapat diubah setelah data disimpan',

  // Manage command
  'manage.commandTitle': 'Manajer Environment Authrim',

  // Web UI specific
  'web.title': 'Pengaturan Authrim',
  'web.subtitle': 'Penyedia OIDC di Cloudflare Workers',
  'web.loading': 'Memuat...',
  'web.error': 'Terjadi kesalahan',
  'web.retry': 'Coba lagi',
  'web.languageSelector': 'Bahasa',
  'web.darkMode': 'Gelap',
  'web.lightMode': 'Terang',
  'web.systemMode': 'Sistem',

  // Web UI cloud platform selection
  'web.platform.title': 'Pilih platform cloud',
  'web.platform.description': 'Pilih cloud tempat Anda ingin menyiapkan Authrim.',
  'web.platform.cloudflareAction': 'Siapkan di Cloudflare',
  'web.platform.cloudflareDescription': 'Siapkan Authrim di Cloudflare Workers.',
  'web.platform.awsAction': 'Siapkan di AWS',
  'web.platform.development': 'Dalam pengembangan',
  'web.platform.awsScope': 'Saat ini hanya mendukung SAML DR',
  'web.platform.choose': 'Pilih',
  'web.platform.back': 'Kembali ke pilihan cloud',
  'web.platform.awsTitle': 'Siapkan SAML DR di AWS',
  'web.platform.awsDescription':
    'Siapkan lingkungan pemulihan SAML IdP untuk menghadapi gangguan Cloudflare.',
  'web.platform.awsGuide':
    'Perintah penyiapan AWS saat ini mendukung pemeriksaan prasyarat dan perencanaan deployment. Penyiapan melalui browser masih dalam pengembangan.',
  'web.platform.awsPrerequisites':
    'Siapkan akun AWS, wilayah, dan profil untuk masuk melalui peran khusus.',
  'web.platform.awsCommand': 'Perintah pemeriksaan prasyarat',
  'web.platform.awsCommandNote': 'Ganti ID akun dan nama profil sesuai pengaturan AWS Anda.',
  'web.platform.targetPending': 'Belum dipilih',
  'web.platform.chooseCloudflare': 'Lanjutkan ke penyiapan Cloudflare',

  // Web UI Prerequisites
  'web.prereq.title': 'Siap',
  'web.prereq.checking': 'Memeriksa...',
  'web.prereq.checkingRequirements': 'Memeriksa persyaratan sistem...',
  'web.prereq.ready': 'Siap',
  'web.prereq.wranglerInstalled': 'Wrangler terinstal',
  'web.prereq.workersPlanPaid': 'Paket berbayar Workers: ya',
  'web.prereq.workersPlanFree': 'Paket berbayar Workers: tidak (paket gratis)',
  'web.prereq.loggedInAs': 'Masuk sebagai {{email}}',

  // Web UI Top Menu
  'web.menu.title': 'Mulai',
  'web.menu.subtitle': 'Pilih opsi untuk melanjutkan:',
  'web.menu.newSetup': 'Pengaturan Baru',
  'web.menu.newSetupDesc': 'Buat deployment Authrim baru dari awal',
  'web.menu.loadConfig': 'Muat Konfigurasi',
  'web.menu.loadConfigDesc': 'Lanjutkan atau deploy ulang menggunakan konfigurasi yang ada',
  'web.menu.manageEnv': 'Kelola Environment',
  'web.menu.manageEnvDesc': 'Lihat, periksa, atau hapus environment yang ada',

  // Web UI Setup Mode
  'web.mode.title': 'Mode Pengaturan',
  'web.mode.subtitle': 'Pilih cara Anda ingin mengatur Authrim:',
  'web.mode.quick': 'Pengaturan Cepat',
  'web.mode.quickDesc': 'Mulai dalam ~5 menit',
  'web.mode.quickEnv': 'Pemilihan environment',
  'web.mode.quickDomain': 'Domain kustom opsional',
  'web.mode.quickDefault': 'Komponen default',
  'web.mode.recommended': 'Disarankan',
  'web.mode.custom': 'Pengaturan Kustom',
  'web.mode.customDesc': 'Kontrol penuh atas konfigurasi',
  'web.mode.customComp': 'Pemilihan komponen',
  'web.mode.customUrl': 'Konfigurasi URL',
  'web.mode.customAdvanced': 'Pengaturan lanjutan',

  // Web UI Load Config
  'web.loadConfig.title': 'Muat Konfigurasi',
  'web.loadConfig.subtitle': 'Pilih file authrim-config.json Anda:',
  'web.loadConfig.chooseFile': 'Pilih File',
  'web.loadConfig.preview': 'Pratinjau Konfigurasi',
  'web.loadConfig.validationFailed': 'Validasi Konfigurasi Gagal',
  'web.loadConfig.valid': 'Konfigurasi valid',
  'web.loadConfig.loadContinue': 'Muat & Lanjutkan',

  // Web UI Configuration
  'web.config.title': 'Konfigurasi',
  'web.config.components': 'Komponen',
  'web.config.apiRequired': 'API (wajib)',
  'web.config.apiDesc':
    'Endpoint Penyedia OIDC: authorize, token, userinfo, discovery, management API.',
  'web.config.saml': 'SAML IdP',
  'web.config.deviceFlow': 'Device Flow / CIBA',
  'web.config.vcSdJwt': 'VC SD-JWT',
  'web.config.loginUi': 'UI Login',
  'web.config.loginUiDesc': 'UI autentikasi siap pakai yang dideploy ke Cloudflare Workers.',
  'web.config.adminUi': 'UI Admin',
  'web.config.adminUiDesc': 'Dashboard manajemen untuk pengguna, klien, dan pengaturan.',

  // Web UI URLs
  'web.url.title': 'Konfigurasi URL',
  'web.url.apiDomain': 'Domain API',
  'web.url.apiDomainHint': 'Kosongkan untuk menggunakan subdomain workers.dev',
  'web.url.loginDomain': 'Domain UI Login',
  'web.url.loginDomainHint': 'Kosongkan untuk menggunakan subdomain workers.dev',
  'web.url.adminDomain': 'Domain UI Admin',
  'web.url.adminDomainHint': 'Kosongkan untuk menggunakan subdomain workers.dev',

  // Web UI Database
  'web.db.title': 'Konfigurasi Database',
  'web.db.coreTitle': 'Database Core',
  'web.db.coreSubtitle': '(Non-PII)',
  'web.db.coreDesc':
    'Menyimpan klien, kode otorisasi, token, sesi. Dapat direplikasi secara global.',
  'web.db.piiTitle': 'Database PII',
  'web.db.piiSubtitle': '(Informasi Identitas Pribadi)',
  'web.db.piiDesc':
    'Menyimpan profil pengguna, kredensial, PII. Harus berada dalam satu yurisdiksi untuk kepatuhan.',
  'web.db.name': 'Nama',
  'web.db.region': 'Wilayah',
  'web.db.regionAuto': 'Otomatis (terdekat)',
  'web.db.controlPlaneTitle': 'D1 Control Plane',
  'web.db.controlPlaneDesc':
    'Menginisialisasi Control Plane dan shard awal; kapasitas berikutnya dibuat otomatis saat diperlukan.',
  'web.db.controlPlaneWorkerDesc':
    'Fitur ini membantu Authrim mengelola database tenant. Resource pengelolaan yang diperlukan dibuat saat setup.',
  'web.db.controlPlaneTenantPlacement':
    'Tenant awal dimulai dengan lokasi penyimpanannya sendiri. Saat tenant bertambah, Anda dapat memilih lokasi untuk setiap tenant.',
  'web.db.controlPlaneResolverNote':
    'Authrim mengelola pembuatan database dan routing koneksi secara otomatis.',
  'web.db.automaticProvisioningTitle': 'Pembuatan database tenant otomatis',
  'web.db.automaticProvisioningOn': 'Aktif (buat otomatis)',
  'web.db.automaticProvisioningOnDesc':
    'Saat jumlah tenant atau data bertambah, Authrim membuat database yang diperlukan secara otomatis.',
  'web.db.automaticProvisioningTokenNote':
    'Control Worker khusus menyimpan dan menggunakan token API Cloudflare dengan izin terbatas yang diperlukan untuk membuat database tenant.',
  'web.db.automaticProvisioningOff': 'Nonaktif (buat dari Setup)',
  'web.db.automaticProvisioningOffDesc':
    'Database tidak dibuat secara otomatis. Buat dari alat Setup saat diperlukan.',
  'web.db.automaticProvisioningNote': 'Pemisahan data tenant tetap berlaku saat opsi ini nonaktif.',
  'web.deploy.controlCredentialsTitle': 'Koneksi Cloudflare',
  'web.deploy.bootstrapTokenTitle': 'Token Cloudflare sementara untuk penyiapan otomatis',
  'web.deploy.cloudflareLoginNote':
    'Login Dashboard Cloudflare terpisah dari Wrangler OAuth dan mungkin meminta login lagi.',
  'web.deploy.createBootstrapToken': 'Buat token Cloudflare sekali pakai',
  'web.deploy.bootstrapTokenLabel': 'Token Cloudflare sementara',
  'web.deploy.bootstrapTokenPlaceholder': 'Masukkan token Cloudflare sementara',
  'web.deploy.bootstrapTokenHelp':
    'Token ini digunakan sekali dan dicabut setelah token yang diperlukan didaftarkan.',
  'web.deploy.bootstrapTokenDescription':
    'Token sementara ini memungkinkan Authrim membuat database tenant secara otomatis. Token ini memerlukan izin untuk membuat dan mengedit token API: Account API Tokens: Write/Edit untuk token akun atau API Tokens: Write/Edit untuk token pengguna. Setup menggunakannya untuk membuat token API dengan cakupan terbatas untuk D1, Workers, KV, dan R2 sesuai kebutuhan, mendaftarkannya ke Control Worker, lalu mencabut token sementara.',
  'web.deploy.manualDnsSectionTitle': 'Pengaturan DNS',
  'web.deploy.bootstrapTokenCreateStatus':
    'Atur End Date ke {{endDate}} (UTC) di Cloudflare Dashboard, buat token sementara, lalu masukkan di bawah.',
  'web.deploy.bootstrapPopupBlocked':
    'Browser memblokir tab baru. Izinkan popup lalu pilih tombol ini lagi.',
  'web.deploy.bootstrapTokenRequired':
    'Buat dan masukkan token Cloudflare sementara sebelum deployment.',
  'web.deploy.cfBootstrapNote':
    'Setup menerbitkan token sekali pakai ini melalui login cf Anda dan mencabutnya setelah selesai.',
  'web.deploy.cfBootstrapFailed':
    'Setup tidak dapat menerbitkan token sekali pakai melalui cf. Buat token dari Dasbor Cloudflare lalu tempelkan di sini.',
  'web.envDetail.automaticProvisioningTitle': 'Provisi otomatis',
  'web.envDetail.automaticProvisioningChecking': 'Memeriksa...',
  'web.envDetail.automaticProvisioningUnavailable': 'Tidak tersedia',
  'web.envDetail.createOneTimeCloudflareToken': 'Buat token Cloudflare sekali pakai',
  'web.envDetail.oneTimeBootstrapTokenPlaceholder': 'Token bootstrap sekali pakai',
  'web.envDetail.enableAutomaticProvisioning': 'Aktifkan',
  'web.envDetail.enterOneTimeTokenThenEnable':
    'Atur End Date ke {{endDate}} (UTC), buat dan masukkan token sekali pakai, lalu pilih Aktifkan.',
  'web.envDetail.bootstrapPopupBlocked': 'Browser memblokir tab Cloudflare Dashboard.',
  'web.envDetail.enterOneTimeTokenFirst': 'Masukkan token Cloudflare sekali pakai terlebih dahulu.',
  'web.envDetail.preparingControlAuthority': 'Menyiapkan otoritas provisi Control...',
  'web.envDetail.deployingControlWorker': 'Mendeploy konfigurasi Control Worker...',
  'web.envDetail.registeringScopedCredentials': 'Mendaftarkan kredensial terbatas...',
  'web.envDetail.automaticProvisioningOn': 'Aktif',
  'web.envDetail.automaticProvisioningOff': 'Nonaktif',
  'web.envDetail.automaticProvisioningCredentialsRegistered':
    'Kredensial Control Worker terbatas telah terdaftar.',
  'web.envDetail.automaticProvisioningBlocked': 'Provisi otomatis diblokir.',
  'web.envDetail.automaticProvisioningMissing': '(kurang: {{missing}})',
  'web.envDetail.automaticProvisioningRepairHint':
    'Masukkan token sekali pakai baru untuk memperbaikinya.',
  'web.envDetail.bootstrapRetainedForRetry':
    'Cloudflare mengembalikan kesalahan sementara. Token bootstrap masih aktif; masukkan kembali token yang sama lalu pilih Aktifkan untuk melanjutkan.',
  'web.envDetail.bootstrapNotSubmittedForRetry':
    'Setup berhenti sebelum mengirim token bootstrap. Token tetap berada di kolom input dan dapat dicoba kembali.',
  'web.envDetail.revokeTokensBeforeRetry':
    'Cabut token bootstrap dan token turunan Authrim yang disebutkan di Cloudflare Dashboard sebelum mencoba lagi.',
  'web.envDetail.bootstrapRevokedPendingReset':
    'Token bootstrap telah dicabut, tetapi status tertunda tidak dapat direset.',
  'web.envDetail.bootstrapRevokedDisabled':
    'Token bootstrap telah dicabut dan provisi otomatis dikembalikan ke Nonaktif.',

  // Web UI Email
  'web.email.title': 'Penyedia Email',
  'web.email.subtitle': 'Pilih layanan email untuk reset password dan email verifikasi:',
  'web.email.none': 'Tidak ada',
  'web.email.noneDesc': 'Fitur email dinonaktifkan',
  'web.email.resend': 'Resend',
  'web.email.resendDesc': 'API email ramah developer',
  'web.email.sendgrid': 'SendGrid',
  'web.email.sendgridDesc': 'Pengiriman email yang skalabel',
  'web.email.ses': 'Amazon SES',
  'web.email.sesDesc': 'AWS Simple Email Service',
  'web.email.resendConfig': 'Konfigurasi Resend',
  'web.email.apiKey': 'API Key',
  'web.email.apiKeyPlaceholder': 're_xxxxxxxx',
  'web.email.fromAddress': 'Alamat Pengirim',
  'web.email.fromAddressPlaceholder': 'noreply@yourdomain.com',

  // Web UI Provision
  'web.provision.title': 'Buat Sumber Daya Cloudflare',
  'web.provision.ready': 'Siap untuk provisioning',
  'web.provision.desc': 'Sumber daya berikut akan dibuat di akun Cloudflare Anda:',
  'web.provision.createResources': 'Buat Sumber Daya',
  'web.provision.saveConfig': 'Simpan Konfigurasi',
  'web.provision.continueDeploy': 'Lanjutkan ke Deploy →',

  // Web UI Deploy
  'web.deploy.title': 'Deploy',
  'web.deploy.desc': 'Deploy workers dan UI ke Cloudflare:',
  'web.deploy.startDeploy': 'Mulai Deploy',
  'web.deploy.deploying': 'Mendeploy...',

  // Web UI Complete
  'web.complete.title': 'Pengaturan Selesai!',
  'web.complete.desc': 'Deployment Authrim Anda siap.',
  'web.complete.issuerUrl': 'URL Issuer',
  'web.complete.loginUrl': 'URL Login',
  'web.complete.adminUrl': 'URL Admin',
  'web.complete.saveConfig': 'Simpan Konfigurasi',
  'web.complete.backToMain': 'Kembali ke Utama',
  'web.config.saveToFileTitle': 'Simpan konfigurasi ke file',
  'web.complete.backToMainTitle': 'Kembali ke layar utama',
  'web.complete.canClose': 'Pengaturan selesai. Anda dapat menutup jendela ini dengan aman.',
  'web.complete.adminAccountTitle': 'Pengaturan Akun Admin',
  'web.complete.adminAccountImportant': 'PENTING',
  'web.complete.adminAccountDesc':
    'Daftarkan akun administrator pertama Anda dengan autentikasi Passkey:',
  'web.complete.copy': '📋 Salin',
  'web.complete.copied': '✓ Tersalin',
  'web.complete.openSetup': '🔑 Buka Pengaturan',
  'web.complete.urlWarning':
    'URL ini hanya dapat digunakan <strong>sekali</strong> dan kedaluwarsa pada <strong>{{date}}</strong>.',
  'web.complete.adminSetupUnavailable':
    'URL pengaturan tidak tersedia. Anda dapat mengonfigurasi akses admin dari UI Admin nanti.',
  'web.complete.customDomainNote':
    'ℹ️ Domain kustom: propagasi DNS mungkin membutuhkan beberapa menit hingga beberapa jam. Jika URL di atas belum dapat diakses, harap tunggu.',

  // Web UI Environment Management
  'web.env.title': 'Environment',
  'web.env.loading': 'Memuat environment...',
  'web.env.noEnvFound': 'Tidak ada environment yang ditemukan',
  'web.env.refresh': 'Segarkan',
  'web.env.adminSetup': 'Pengaturan Admin Awal',
  'web.env.adminSetupDesc': 'Klik untuk membuat akun admin untuk',
  'web.env.openSetup': 'Buka Pengaturan',
  'web.env.copyUrl': 'Salin',
  'web.env.deleteTitle': 'Hapus Environment',
  'web.env.deleteWarning': 'Resource pilihan berikut akan dihapus:',
  'web.env.confirmDelete': 'Hapus yang Dipilih',
  'web.env.cancel': 'Batal',

  // Web UI Common buttons
  'web.btn.back': 'Kembali',
  'web.btn.continue': 'Lanjutkan',
  'web.btn.cancel': 'Batal',
  'web.btn.save': 'Simpan',
  'web.btn.skip': 'Lewati',

  // Web UI Save Modal
  'web.modal.saveTitle': 'Simpan Konfigurasi?',
  'web.modal.saveDesc': 'Simpan konfigurasi ke mesin lokal Anda untuk penggunaan di masa depan.',
  'web.modal.skipSave': 'Lewati',
  'web.modal.saveConfig': 'Simpan Konfigurasi',

  // Web UI steps
  'web.step.environment': 'Environment',
  'web.step.region': 'Wilayah',
  'web.step.domain': 'Domain',
  'web.step.email': 'Email',
  'web.step.sms': 'SMS',
  'web.step.social': 'Sosial',
  'web.step.advanced': 'Lanjutan',
  'web.step.review': 'Tinjau',
  'web.step.deploy': 'Deploy',

  // Web UI forms
  'web.form.submit': 'Kirim',
  'web.form.next': 'Selanjutnya',
  'web.form.previous': 'Sebelumnya',
  'web.form.reset': 'Reset',
  'web.form.validation': 'Silakan perbaiki kesalahan di atas',

  // Web UI progress
  'web.progress.preparing': 'Menyiapkan deployment...',
  'web.progress.creatingResources': 'Membuat sumber daya Cloudflare...',
  'web.progress.generatingKeys': 'Menghasilkan kunci kriptografi...',
  'web.progress.configuringWorkers': 'Mengkonfigurasi workers...',
  'web.progress.deployingWorkers': 'Mendeploy workers...',
  'web.progress.deployingUI': 'Mendeploy UI...',
  'web.progress.runningMigrations': 'Menjalankan migrasi database...',
  'web.progress.complete': 'Deployment selesai!',
  'web.progress.failed': 'Deployment gagal',

  // Web UI Form Labels
  'web.form.envName': 'Nama Environment',
  'web.form.envNamePlaceholder': 'contoh: prod, main, tokyo, acme-dev',
  'web.form.envNameHint': 'Hanya huruf kecil, angka, dan tanda hubung',
  'web.form.envNameError':
    'Hanya huruf kecil, angka, dan tanda hubung yang diperbolehkan (harus dimulai dengan huruf)',
  'web.form.baseDomain': 'Domain Dasar (Domain API)',
  'web.form.baseDomainPlaceholder': 'oidc.example.com',
  'web.form.baseDomainHint': 'Domain kustom untuk Authrim. Kosongkan untuk menggunakan workers.dev',
  'web.form.nakedDomain': 'Kecualikan nama tenant dari URL',
  'web.form.nakedDomainHint': 'Gunakan https://example.com alih-alih https://{tenant}.example.com',
  'web.form.nakedDomainWarning':
    'Subdomain tenant memerlukan domain kustom. Workers.dev tidak mendukung subdomain wildcard.',
  'web.form.tenantId': 'ID Tenant Default',
  'web.form.tenantIdPlaceholder': 'default',
  'web.form.tenantIdHint': 'Identifier tenant pertama (huruf kecil, tanpa spasi)',
  'web.form.tenantIdWorkerNote':
    '(ID Tenant digunakan secara internal. Subdomain URL memerlukan domain kustom.)',
  'web.form.tenantDisplay': 'Nama Tampilan Tenant',
  'web.form.tenantDisplayPlaceholder': 'Perusahaan Saya',
  'web.form.tenantDisplayHint': 'Nama yang ditampilkan di halaman login dan layar persetujuan',
  'web.form.userIdFormat': 'Format ID Pengguna',
  'web.form.userIdNanoid': 'NanoID (disarankan)',
  'web.form.userIdUuid': 'UUID v4',
  'web.form.userIdExample': 'Contoh:',
  'web.form.userIdFormatHint': 'Tidak dapat diubah setelah pengguna dibuat.',
  'web.form.loginDomainPlaceholder': 'login.example.com',
  'web.form.adminDomainPlaceholder': 'admin.example.com',

  // Web UI Section Headers
  'web.section.apiDomain': 'Domain API / Issuer',
  'web.section.uiDomains': 'Domain UI (Opsional)',
  'web.section.uiDomainsHint':
    'Domain kustom untuk UI Login/Admin. Masing-masing dapat diatur secara independen. Kosongkan untuk menggunakan default Cloudflare Workers.',
  'web.section.corsHint':
    'CORS: Permintaan cross-origin dari UI Login/Admin ke API diizinkan secara otomatis.',
  'web.section.configPreview': 'Pratinjau Konfigurasi',
  'web.section.resourceNames': 'Nama Sumber Daya',

  // Web UI Preview Labels
  'web.preview.components': 'Komponen:',
  'web.preview.workers': 'Workers:',
  'web.preview.issuerUrl': 'URL Issuer:',
  'web.preview.loginUi': 'UI Login:',
  'web.preview.adminUi': 'UI Admin:',
  'web.preview.pagesUrl': 'Origin UI Login:',
  'web.preview.tenantDiscover': 'Pilihan Tenant (Pintu Masuk Umum):',
  'web.preview.adminAccess': 'Akses UI Admin:',
  'web.preview.firstTenant': '{{name}} (Tenant Utama)',
  'web.preview.otherTenants': 'Tenant Lainnya',
  'web.preview.allTenantsShared': '(dibagi oleh semua tenant)',
  'web.preview.loginUiOriginNote': '(origin deployment; login tenant memakai issuer /login)',
  'web.preview.viaApiProxy': '(diproksikan melalui domain API yang sama)',
  'web.preview.conflictWarningTitle': '⚠️ Masalah konfigurasi',
  'web.preview.conflictWarningMsg':
    'Domain kustom {{conflictUI}} sama dengan domain API ({{baseDomain}}). Karena "Hapus tenant dari URL" dinonaktifkan, permintaan API ke {{baseDomain}} (/authorize, /api/auth/*, dll.) akan mengembalikan 404 dan alur login tidak akan berfungsi.',
  'web.preview.conflictActionMsg':
    'Solusi: Aktifkan "Hapus tenant dari URL" dan tetapkan tenant pertama ({{tenantName}}) sebagai utama. Atau ubah domain {{conflictUI}} ke domain yang berbeda dari API (mis. login.{{baseDomain}}).',

  // Web UI Component Labels
  'web.comp.loginUi': 'UI Login',
  'web.comp.loginUiDesc':
    'Halaman login, registrasi, persetujuan, dan manajemen akun untuk pengguna.',
  'web.comp.adminUi': 'UI Admin',
  'web.comp.adminUiDesc':
    'Dashboard admin untuk mengelola tenant, klien, pengguna, dan pengaturan sistem.',
  'web.comp.adminUiVariant': 'Paket UI admin',
  'web.comp.adminUiLegacy': 'UI admin saat ini',
  'web.comp.adminUiLegacyDesc': 'UI admin yang digunakan saat ini, dengan semua fitur.',
  'web.comp.adminUiConsole': 'Konsol admin (pratinjau)',
  'web.comp.adminUiConsoleDesc':
    'Konsol admin yang didesain ulang. Fitur ditambahkan satu per satu; item yang belum dibangun ulang menampilkan placeholder. Menggunakan URL dan passkey administrator yang sama dengan UI admin saat ini.',

  // Web UI Domain Row Labels
  'web.domain.loginUi': 'UI Login',
  'web.domain.adminUi': 'UI Admin',

  // Web UI Database Section
  'web.db.introDesc':
    'Authrim menggunakan dua database D1 terpisah untuk mengisolasi data pribadi dari data aplikasi.',
  'web.db.regionNote': 'Catatan: Wilayah database tidak dapat diubah setelah dibuat.',
  'web.db.coreNonPii': 'Non-PII',
  'web.db.coreDataDesc': 'Menyimpan data aplikasi non-pribadi termasuk:',
  'web.db.coreData1': 'Klien OAuth dan konfigurasinya',
  'web.db.coreData2': 'Kode otorisasi dan token akses',
  'web.db.coreData3': 'Sesi pengguna dan status login',
  'web.db.coreData4': 'Pengaturan dan konfigurasi tenant',
  'web.db.coreData5': 'Log audit dan event keamanan',
  'web.db.coreHint':
    'Database ini menangani semua alur autentikasi dan harus ditempatkan dekat dengan basis pengguna utama Anda.',
  'web.db.piiLabel': 'Informasi Identitas Pribadi',
  'web.db.piiDataDesc': 'Menyimpan data pengguna pribadi termasuk:',
  'web.db.piiData1': 'Profil pengguna (nama, email, telepon)',
  'web.db.piiData2': 'Kredensial Passkey/WebAuthn',
  'web.db.piiData3': 'Preferensi dan pengaturan pengguna',
  'web.db.piiData4': 'Atribut pengguna kustom apa pun',
  'web.db.piiHint':
    'Database ini berisi data pribadi. Pertimbangkan untuk menempatkannya di wilayah yang sesuai dengan persyaratan perlindungan data Anda.',
  'web.db.locationHints': 'Petunjuk Lokasi',
  'web.db.jurisdiction': 'Yurisdiksi (Kepatuhan)',
  'web.db.autoNearest': 'Otomatis (terdekat dengan Anda)',
  'web.db.northAmericaWest': 'Amerika Utara (Barat)',
  'web.db.northAmericaEast': 'Amerika Utara (Timur)',
  'web.db.europeWest': 'Eropa (Barat)',
  'web.db.europeEast': 'Eropa (Timur)',
  'web.db.asiaPacific': 'Asia Pasifik',
  'web.db.oceania': 'Oseania',
  'web.db.euJurisdiction': 'Yurisdiksi EU (kepatuhan GDPR)',

  // Web UI Email Section
  'web.email.introDesc':
    'Digunakan untuk mengirim OTP email dan verifikasi alamat email. Anda dapat mengkonfigurasi ini nanti jika Anda mau.',
  'web.email.configureLater': 'Konfigurasikan nanti',
  'web.email.configureLaterHint': 'Lewati untuk sekarang dan konfigurasikan nanti.',
  'web.email.configureCloudflare': 'Konfigurasikan Cloudflare Email Service',
  'web.email.configureCloudflareHint':
    'Menggunakan binding native Workers Email Service. Memerlukan paket Workers Paid dan Cloudflare DNS.',
  'web.email.configureResend': 'Konfigurasikan Resend',
  'web.email.configureResendHint':
    'Siapkan pengiriman email dengan Resend (disarankan untuk produksi).',
  'web.email.cloudflareSetup': 'Cloudflare Email Service',
  'web.email.cloudflareRequirements': 'Persyaratan',
  'web.email.cloudflareRequirementPaid': 'Paket Workers Paid wajib',
  'web.email.cloudflareRequirementDns': 'Cloudflare DNS / onboarding domain wajib',
  'web.email.cloudflareRequirementManual':
    'Setup mendaftarkan domain pengirim jika zonanya ada di akun Cloudflare ini; jika tidak, Setup menampilkan langkah yang perlu dilakukan',
  'web.email.resendSetup': 'Konfigurasi Resend',
  'web.email.beforeBegin': 'Sebelum Anda mulai:',
  'web.email.step1': 'Buat akun Resend di',
  'web.email.step2': 'Tambahkan dan verifikasi domain Anda di',
  'web.email.step3': 'Buat API key di',
  'web.email.resendApiKey': 'API Key Resend',
  'web.email.resendApiKeyHint': 'API key Anda dimulai dengan "re_"',
  'web.email.resendApiKeyMissing': 'Silakan masukkan API key Resend Anda',
  'web.email.resendApiKeyConfirmInvalid':
    'API key tidak dimulai dengan "re_". Ini mungkin bukan API key Resend yang valid. Tetap lanjutkan?',
  'web.email.fromEmailAddress': 'Alamat Email Pengirim',
  'web.email.cloudflareFromHint':
    'Harus berasal dari domain yang sudah di-onboard ke Cloudflare Email Service',
  'web.email.fromEmailHint': 'Harus dari domain yang terverifikasi di akun Resend Anda',
  'web.email.fromEmailMissing': 'Silakan masukkan alamat email pengirim',
  'web.email.fromEmailInvalid': 'Silakan masukkan alamat email yang valid',
  'web.email.fromDisplayName': 'Nama Tampilan Pengirim (opsional)',
  'web.email.fromDisplayHint': 'Ditampilkan sebagai nama pengirim di klien email',
  'web.email.saveConfigFailed': 'Gagal menyimpan konfigurasi email',
  'web.email.domainVerificationTitle': 'Verifikasi Domain Diperlukan',
  'web.email.domainVerificationDesc':
    'Sebelum domain Anda diverifikasi, email hanya dapat dikirim dari onboarding@resend.dev (untuk pengujian).',
  'web.email.learnMore': 'Pelajari lebih lanjut tentang verifikasi domain →',

  // Web UI Provision Section
  'web.provision.resourcePreview': 'Nama Sumber Daya:',
  'web.provision.d1Databases': 'Database D1:',
  'web.provision.kvNamespaces': 'KV Namespace:',
  'web.provision.cryptoKeys': 'Kunci Kriptografi:',
  'web.provision.initializing': 'Menginisialisasi...',
  'web.provision.showLog': 'Tampilkan log detail',
  'web.provision.hideLog': 'Sembunyikan log detail',
  'web.provision.keysSavedTo': 'Kunci disimpan ke:',
  'web.provision.keepSafe': 'Jaga direktori ini tetap aman dan tambahkan ke .gitignore',

  // Web UI Deploy Section
  'web.deploy.readyText': 'Siap untuk mendeploy workers Authrim ke Cloudflare.',

  // Web UI Environment List
  'web.env.detectedDesc': 'Environment Authrim yang terdeteksi di akun Cloudflare Anda:',
  'web.env.noEnvsDetected': 'Tidak ada environment Authrim yang terdeteksi di akun Cloudflare ini.',
  'web.env.backToList': '← Kembali ke Daftar',
  'web.env.deleteEnv': 'Hapus Environment...',

  // Web UI Environment Detail
  'web.envDetail.title': 'Detail Environment',
  'web.envDetail.initialDeployRecoveryTitle': 'Deployment awal belum selesai',
  'web.envDetail.initialDeployRecoveryDesc':
    'Deployment sebelumnya berhenti sebelum verifikasi. Resource yang sudah dibuat akan digunakan kembali saat dilanjutkan.',
  'web.envDetail.initialDeployRecoveryAction': 'Lanjutkan deployment awal',
  'web.envDetail.initialDeployRecoveryVerified':
    'Status Cloudflare telah diverifikasi. Selesai: {{completed}}. Proses akan dilanjutkan dari {{stage}}.',
  'web.envDetail.initialDeployRecoveryStageMigrations': 'verifikasi migrasi database',
  'web.envDetail.initialDeployRecoveryStageControlPlane': 'persiapan deployment awal',
  'web.envDetail.initialDeployRecoveryStageWorkers': 'deployment Worker',
  'web.envDetail.initialDeployRecoveryStageVerification': 'verifikasi setelah deployment',
  'web.envDetail.initialDeployRecoveryResources': 'provisioning resource',
  'web.envDetail.initialDeployRecoverySchema': 'migrasi database',
  'web.envDetail.initialDeployRecoveryWorkers': 'deployment Worker',
  'web.envDetail.initialDeployRecoveryRecreate':
    'Checkpoint tersimpan tidak cocok dengan status di Cloudflare. Melanjutkan proses telah dinonaktifkan. Hapus environment yang belum selesai ini lalu buat ulang.',
  'web.envDetail.initialDeployRecoveryManifestChanged':
    'Definisi draft migration berubah setelah deployment awal dimulai. Status deployment yang tersimpan mungkin tidak lagi cocok dengan database, sehingga proses tidak dapat dilanjutkan. Hapus environment yang belum selesai ini lalu buat ulang.',
  'web.envDetail.initialDeployRecoveryBlocked':
    'Status saat ini tidak dapat diverifikasi, sehingga proses tidak dapat dilanjutkan. Periksa koneksi Cloudflare lalu periksa kembali environment ini. Jika verifikasi tetap gagal, hapus environment yang belum selesai lalu buat ulang.',
  'web.envDetail.initialDeployRecoveryTokenRequired':
    ' Kredensial deployment perlu diperbarui; token Cloudflare sekali pakai yang baru akan diminta.',
  'web.envDetail.adminNotConfigured': 'Akun Admin Belum Dikonfigurasi',
  'web.envDetail.adminNotConfiguredDesc':
    'Administrator awal belum disiapkan untuk environment ini.',
  'web.envDetail.startPasskey': 'Mulai Pengaturan Akun Admin dengan Passkey',
  'web.envDetail.setupUrlGenerated': 'URL Pengaturan Dibuat:',
  'web.envDetail.copyBtn': 'Salin',
  'web.envDetail.openSetup': 'Buka Pengaturan',
  'web.envDetail.urlValidFor':
    'URL ini berlaku selama 1 jam. Buka di browser untuk mendaftarkan akun admin pertama.',
  'web.envDetail.workers': 'Workers',
  'web.envDetail.d1Databases': 'Database D1',
  'web.envDetail.kvNamespaces': 'KV Namespace',
  'web.envDetail.queues': 'Queue',
  'web.envDetail.r2Buckets': 'Bucket R2',
  'web.envDetail.pagesProjects': 'Legacy Pages Projects',
  'web.envDetail.emailSettings': 'Pengaturan email',
  'web.envDetail.emailDesc': 'Aktifkan Cloudflare Email Service nanti untuk environment ini.',
  'web.envDetail.emailCurrentProvider': 'Provider saat ini',
  'web.envDetail.emailCurrentStatus': 'Status',
  'web.envDetail.emailCurrentFrom': 'Alamat From',
  'web.envDetail.emailConfigured': 'Terkonfigurasi',
  'web.envDetail.emailNotConfigured': 'Belum dikonfigurasi',
  'web.envDetail.emailProviderNone': 'Belum dikonfigurasi',
  'web.envDetail.emailCloudflareRequirements': 'Persyaratan',
  'web.envDetail.emailCloudflareRequirementPaid': 'Workers Paid Plan diperlukan',
  'web.envDetail.emailCloudflareRequirementDns': 'Cloudflare DNS dan onboarding domain diperlukan',
  'web.envDetail.emailCloudflareRequirementManual':
    'Setup mendaftarkan domain pengirim jika zonanya ada di akun Cloudflare ini; jika tidak, Setup menampilkan langkah yang perlu dilakukan',
  'emailSendingDomain.ready': '{{domain}} siap mengirim dengan Cloudflare Email Sending.',
  'emailSendingDomain.dnsUnchecked':
    '{{domain}} sudah terdaftar untuk pengiriman, tetapi setup tidak dapat membaca pemeriksaan DNS Cloudflare. Periksa domain di Email Sending pada dasbor Cloudflare.',
  'emailSendingDomain.created':
    'Setup telah mendaftarkan {{domain}} untuk pengiriman dengan Cloudflare Email Sending. Cloudflare menambahkan record DNS.',
  'emailSendingDomain.dnsIncomplete':
    '{{domain}} sudah terdaftar, tetapi Cloudflare melaporkan record DNS yang kurang ({{codes}}). Periksa record DNS pada zona.',
  'emailSendingDomain.createdDnsIncomplete':
    'Setup telah mendaftarkan {{domain}} untuk pengiriman, tetapi record DNS masih kurang ({{codes}}). Periksa record DNS pada zona.',
  'emailSendingDomain.disabled':
    '{{domain}} sudah terdaftar, tetapi pengiriman dinonaktifkan. Aktifkan di Email Sending pada dasbor Cloudflare.',
  'emailSendingDomain.notOnboarded':
    '{{domain}} belum didaftarkan untuk pengiriman. Setup mendaftarkannya saat deployment.',
  'emailSendingDomain.zoneNotFound':
    '{{domain}} tidak memiliki zona di akun Cloudflare ini, sehingga Setup tidak dapat mendaftarkannya. Tambahkan sendiri domain ke Email Sending di dasbor Cloudflare.',
  'emailSendingDomain.zoneNotActive':
    'Zona {{zone}} belum aktif. Selesaikan pergantian name server, lalu tambahkan {{domain}} ke Email Sending.',
  'emailSendingDomain.forbidden':
    'Kredensial Cloudflare yang sedang masuk tidak dapat membaca zona atau Email Sending, sehingga Setup tidak dapat memeriksa {{domain}}. Tambahkan sendiri domain ke Email Sending di dasbor Cloudflare.',
  'emailSendingDomain.notSignedIn':
    'Setup belum masuk ke Cloudflare, sehingga tidak dapat memeriksa {{domain}}. Masuk terlebih dahulu, atau tambahkan sendiri domain ke Email Sending di dasbor Cloudflare.',
  'emailSendingDomain.unavailable':
    'Setup tidak dapat memeriksa {{domain}} di Cloudflare. Jika perlu, tambahkan domain ke Email Sending di dasbor Cloudflare.',
  'emailSendingDomain.unavailableDetail':
    'Setup tidak dapat memeriksa {{domain}} di Cloudflare ({{detail}}). Jika perlu, tambahkan domain ke Email Sending di dasbor Cloudflare.',
  'emailSendingDomain.checking': 'Memeriksa domain pengirim...',
  'emailSendingDomain.limits': 'Kuota pengiriman: {{quota}} per {{unit}}. Mode penerima: {{mode}}.',
  'emailSendingDomain.limitsModeOnly': 'Mode penerima: {{mode}}.',
  'customDomainCheck.checking': 'Memeriksa domain kustom...',
  'customDomainCheck.attached': '{{hostname}} terpasang pada {{worker}} dan sertifikatnya aktif.',
  'customDomainCheck.attachedCertificatePending':
    '{{hostname}} terpasang pada {{worker}}, tetapi sertifikatnya belum aktif. Peringatan HTTPS dapat muncul sampai Cloudflare selesai menerbitkannya.',
  'customDomainCheck.attachedCertificateMissing':
    '{{hostname}} terpasang pada {{worker}}, tetapi tidak ada sertifikat edge yang mencakupnya. Periksa SSL/TLS > Edge Certificates untuk zona di dasbor Cloudflare.',
  'customDomainCheck.attachedCertificateUnknown':
    '{{hostname}} terpasang pada {{worker}}. Status sertifikatnya tidak dapat dibaca.',
  'customDomainCheck.available':
    '{{hostname}} dapat dipasang pada {{worker}}, dan sertifikat aktif sudah mencakupnya.',
  'customDomainCheck.availableCertificatePending':
    '{{hostname}} dapat dipasang pada {{worker}}. Sertifikat yang mencakupnya belum aktif, sehingga peringatan HTTPS dapat muncul pada awalnya.',
  'customDomainCheck.availableCertificateOnAttach':
    '{{hostname}} dapat dipasang pada {{worker}}. Cloudflare menerbitkan sertifikatnya saat domain dipasang, yang dapat memakan waktu beberapa menit.',
  'customDomainCheck.availableCertificateUnknown':
    '{{hostname}} dapat dipasang pada {{worker}}. Status sertifikat tidak dapat dibaca.',
  'customDomainCheck.attachedElsewhere':
    '{{hostname}} terpasang pada Worker lain ({{other}}), sehingga pemasangan ke {{worker}} kemungkinan gagal. Lepaskan dahulu dari {{other}} di dasbor Cloudflare, atau gunakan nama host lain.',
  'customDomainCheck.configConflict':
    'Konfigurasi memberikan {{hostname}} kepada {{worker}} dan {{other}} sekaligus. Satu nama host hanya dapat menjadi domain kustom satu Worker, sehingga salah satu deployment kemungkinan gagal. Gunakan nama host yang berbeda.',
  'customDomainCheck.routeConflict':
    'Rute dari deployment lain ({{other}}: {{pattern}}) cocok dengan {{hostname}}, sehingga permintaan ke host itu akan sampai ke {{other}}, bukan {{worker}}. Deployment tidak dimulai. Gunakan nama lingkungan atau nama host yang tidak cocok dengan rute tersebut.',
  'customDomainCheck.routeShadowsDomain':
    'Rute wildcard {{worker}} di bawah {{hostname}} juga akan cocok dengan {{otherHostname}}, domain kustom deployment lain ({{other}}), dan menjawab permintaannya. Gunakan nama lingkungan atau nama host yang akhirannya tidak sama.',
  'customDomainCheck.dnsConflict':
    '{{hostname}} sudah memiliki catatan DNS ({{types}}) yang bukan domain kustom Worker, sehingga pemasangan ke {{worker}} kemungkinan gagal. Setup tidak menggantinya: hapus dahulu di dasbor Cloudflare, atau gunakan nama host lain.',
  'customDomainCheck.zoneNotFound':
    'Tidak ada zona untuk {{hostname}} di akun Cloudflare ini, sehingga tidak dapat dipasang pada {{worker}}. Tambahkan dahulu domain ke akun ini.',
  'customDomainCheck.zoneNotActive':
    'Zona {{zone}} belum aktif, sehingga {{hostname}} tidak dapat melayani {{worker}}. Selesaikan dahulu peralihan name server.',
  'customDomainCheck.forbidden':
    'Kredensial Cloudflare yang sedang masuk tidak boleh membaca zona, catatan DNS-nya, atau domain Worker, sehingga setup tidak dapat memeriksa {{hostname}}.',
  'customDomainCheck.notSignedIn':
    'Setup belum masuk ke Cloudflare, sehingga tidak dapat memeriksa {{hostname}}.',
  'customDomainCheck.unavailable':
    'Setup tidak dapat memeriksa {{hostname}} di Cloudflare. Deployment dilanjutkan.',
  'customDomainCheck.unavailableDetail':
    'Setup tidak dapat memeriksa {{hostname}} di Cloudflare ({{detail}}). Deployment dilanjutkan.',
  'web.envDetail.emailCloudflareFromHint':
    'Jika menggunakan Cloudflare Email Service, alamat harus berasal dari domain yang sudah di-onboard di Cloudflare.',
  'web.envDetail.emailCloudflareSettingsLink': 'Pengaturan Cloudflare Email Routing',
  'web.envDetail.emailResendFromHint':
    'Jika menggunakan Resend, domain harus ditambahkan dan diverifikasi di Resend.',
  'web.envDetail.emailResendDomainsLink': 'Domain Resend',
  'web.envDetail.emailFromAddress': 'Alamat email From',
  'web.envDetail.emailFromName': 'Nama tampilan pengirim (opsional)',
  'web.envDetail.emailEnableCloudflare': 'Aktifkan Cloudflare Email Service',
  'web.envDetail.emailDeploying': 'Menerapkan...',
  'web.envDetail.emailProgress': 'Progres pengaturan email:',
  'web.envDetail.emailUpdatedSuccess': 'Cloudflare Email diaktifkan.',
  'web.envDetail.emailUpdateFailed': 'Gagal mengaktifkan Cloudflare Email.',
  'web.envDetail.emailFromMissing': 'Masukkan alamat email From.',
  'web.envDetail.emailFromInvalid': 'Masukkan alamat email yang valid.',
  'web.envDetail.emailSwitchProviderConfirm':
    'Environment ini sudah memiliki provider email lain. Beralih ke Cloudflare Email Service?',
  'web.envDetail.emailStarting': 'Memulai pengaturan Cloudflare Email...',
  'web.envDetail.emailSwitchProviderToResendConfirm':
    'Environment ini sudah memiliki provider email lain. Beralih ke Resend?',
  'web.envDetail.emailResendStarting': 'Menyimpan konfigurasi email Resend...',
  'web.envDetail.emailResendUpdatedSuccess': 'Konfigurasi email Resend disimpan.',

  // Web UI Worker Update Section
  'web.envDetail.workerUpdate': 'Perbarui semua Workers',
  'web.envDetail.workerName': 'Worker',
  'web.envDetail.deployedVersion': 'Terdeploy',
  'web.envDetail.localVersion': 'Lokal',
  'web.envDetail.updateStatus': 'Status',
  'web.envDetail.needsUpdate': 'Perbarui',
  'web.envDetail.upToDate': 'Terkini',
  'web.envDetail.notDeployed': 'Belum terdeploy',
  'web.envDetail.updateOnlyChanged': 'Perbarui hanya versi yang berubah',
  'web.envDetail.updateIncludeUiWorkers': 'Perbarui Admin UI / Login UI',
  'web.envDetail.updateAllWorkers': 'Perbarui semua Workers',
  'web.envDetail.refreshVersions': 'Segarkan',
  'web.envDetail.updateProgress': 'Progres pembaruan:',
  'web.envDetail.updatesAvailable': '{{count}} pembaruan tersedia',
  'web.envDetail.allUpToDate': 'Semua terkini',

  'web.envDetail.action': 'Tindakan',

  // Web UI Update Section
  'web.envDetail.uiUpdate': 'Perbarui UI (Worker)',
  'web.envDetail.uiUpdateDesc':
    'Perbarui Admin UI atau Login UI secara individual. Ini dideploy ke Cloudflare Workers.',
  'web.envDetail.updateNow': 'Perbarui',

  // Web UI Delete Section
  'web.delete.title': 'Hapus Environment',
  'web.delete.warning': 'Resource yang dipilih akan dihapus dari environment ini.',
  'web.delete.environment': 'Environment:',
  'web.delete.selectResources': 'Pilih sumber daya untuk dihapus:',
  'web.delete.workers': 'Workers',
  'web.delete.d1Databases': 'Database D1',
  'web.delete.kvNamespaces': 'KV Namespace',
  'web.delete.queues': 'Queue',
  'web.delete.r2Buckets': 'Bucket R2',
  'web.delete.pagesProjects': 'Legacy Pages Projects',
  'web.delete.cancelBtn': 'Batal',
  'web.delete.confirmBtn': 'Hapus yang Dipilih',

  // Web UI Save Modal
  'web.modal.saveQuestion':
    'Apakah Anda ingin menyimpan konfigurasi Anda ke file sebelum melanjutkan?',
  'web.modal.saveReason':
    'Ini memungkinkan Anda untuk melanjutkan pengaturan nanti atau menggunakan pengaturan yang sama untuk deployment lain.',
  'web.modal.skipBtn': 'Lewati',
  'web.modal.saveBtn': 'Simpan Konfigurasi',

  // Web UI Error Messages
  'web.error.wranglerNotInstalled': 'Wrangler tidak terinstal',
  'web.error.pleaseInstall': 'Silakan instal wrangler terlebih dahulu:',
  'web.error.notLoggedIn': 'Belum masuk ke Cloudflare',
  'web.error.runCommand': 'Silakan jalankan perintah ini di terminal Anda:',
  'web.error.thenRefresh': 'Kemudian segarkan halaman ini.',
  'web.error.checkingPrereq': 'Error memeriksa kesiapan:',
  'web.error.invalidJson': 'JSON tidak valid:',
  'web.error.validationFailed': 'Permintaan validasi gagal:',

  // Web UI Status Messages
  'web.status.checking': 'Memeriksa...',
  'web.status.running': 'Berjalan...',
  'web.status.deploying': 'Mendeploy...',
  'web.status.complete': 'Selesai',
  'web.status.error': 'Error',
  'web.status.scanning': 'Memindai...',
  'web.status.saving': 'Menyimpan...',
  'web.status.notDeployed': '(Tidak dideploy)',
  'web.status.startingDeploy': 'Memulai deployment...',
  'web.status.none': 'Tidak ada',
  'web.status.loading': 'Memuat...',
  'web.status.failedToLoad': 'Gagal memuat',
  'web.status.adminNotConfigured': 'Admin Belum Dikonfigurasi',
  'web.status.initializing': 'Menginisialisasi...',
  'web.status.found': '{{count}} ditemukan',
  'web.status.serverUnreachable':
    'Tidak dapat terhubung ke server Setup. Pastikan server masih berjalan di terminal Anda, mulai ulang jika perlu, lalu coba lagi.',
  'web.status.operationInProgress':
    'Operasi penyiapan lain sedang berlangsung. Tunggu hingga selesai, lalu coba lagi.',
  'web.status.warning': 'Peringatan:',

  // Web UI Button Labels (dynamic)
  'web.btn.reprovision': 'Re-provision (Hapus & Buat)',
  'web.btn.createResources': 'Buat Sumber Daya',
  'web.btn.saveConfiguration': 'Simpan Konfigurasi',

  // Quick setup specific
  'quickSetup.title': 'Pengaturan Cepat',

  // Custom setup specific
  'customSetup.title': 'Pengaturan Kustom',
  'customSetup.cancelled': 'Pengaturan dibatalkan.',

  // Web UI starting
  'webUi.starting': 'Memulai UI Web...',

  // Not translated yet: the guided AWS setup texts fall back to English (key parity is tested).
  ...awsGuidedEn,
};

export default id;

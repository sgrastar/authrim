/**
 * Texts of the guided AWS setup (`aws init`). English is the source; Japanese is written out.
 * The other locales spread the English texts (see the note in each locale file) until translated.
 */

export const awsGuidedEn = {
  'awsGuided.title': 'Authrim AWS setup',
  'awsGuided.intro':
    'This sets up Authrim in your AWS account. It creates billable AWS resources. Nothing is created before you confirm at the end of the questions.',
  'awsGuided.exitHint': 'Press Ctrl+C at any time. Run the same command again to continue.',

  'awsGuided.invalid.layer': 'The layer version must be a whole number from 1 to 99999.',
  'awsGuided.invalid.caBundle':
    'The CA bundle must be an existing file, given as an absolute path.',
  'awsGuided.ca.downloading': 'Downloading the RDS CA bundle for {{region}}...',
  'awsGuided.ca.failed.network':
    'The RDS CA bundle for {{region}} could not be downloaded. Check the network and the Region, or give a file with --ca-bundle.',
  'awsGuided.ca.failed.redirect':
    'The download was redirected, which is refused. Give a file with --ca-bundle.',
  'awsGuided.ca.failed.status':
    'AWS answered {{status}} for the RDS CA bundle. Check the Region, or give a file with --ca-bundle.',
  'awsGuided.ca.failed.size': 'The downloaded CA bundle is larger than 1 MiB and was refused.',
  'awsGuided.ca.failed.format':
    'The downloaded file is not a set of PEM certificates and was refused.',
  'awsGuided.ca.failed.existing':
    'The saved file {{path}} is not a set of PEM certificates. Remove it to download the bundle again.',
  'awsGuided.summary.principal': 'Signed in as: {{principal}}',
  'awsGuided.summary.dnsUnknown':
    'Certificates and DNS: decided in the next step (automatic when a Route 53 zone for the host is in this account, otherwise you create the records)',
  'awsGuided.summary.layer': 'Web Adapter layer version: {{layer}}',
  'awsGuided.summary.ca': 'RDS CA bundle: {{path}} (SHA-256 {{digest}})',
  'awsGuided.summary.email': 'First administrator: {{email}}',
  'awsGuided.q.name': 'Environment name (lowercase letters, digits and hyphens)',
  'awsGuided.q.profile': 'AWS CLI profile of the bootstrap administrator',
  'awsGuided.q.region': 'Region',
  'awsGuided.q.mfaSerial': 'MFA device serial number (ARN)',
  'awsGuided.q.mfaCode': 'MFA code (6 digits)',
  'awsGuided.q.host': 'Console host name (for example console.example.com)',
  'awsGuided.q.database': 'Database engine',
  'awsGuided.q.email': 'E-mail address of the first administrator',
  'awsGuided.database.rds': 'RDS PostgreSQL (default)',
  'awsGuided.database.aurora': 'Aurora PostgreSQL Serverless v2',
  'awsGuided.invalid.name':
    'Use 1 to 28 characters: lowercase letters, digits and hyphens, starting with a letter. The name must not end in -bootstrap, -access, -db, -workload, -console or a similar stack suffix.',
  'awsGuided.invalid.region': 'Enter a Region such as ap-northeast-1.',
  'awsGuided.invalid.host': 'Enter a host name such as console.example.com.',
  'awsGuided.invalid.email': 'Enter an e-mail address.',
  'awsGuided.invalid.mfaSerial': 'Enter the MFA device ARN (arn:aws:iam::...:mfa/...).',
  'awsGuided.invalid.mfaCode': 'Enter the 6-digit code.',
  'awsGuided.nothing': 'Do nothing',

  'awsGuided.status.checking': 'Reading the saved progress...',
  'awsGuided.existing.found': 'Environment "{{name}}" already has saved progress.',
  'awsGuided.existing.continue': 'Continue from here',
  'awsGuided.step.configure': 'Settings and certificates',
  'awsGuided.step.infrastructure': 'AWS resources',
  'awsGuided.step.console': 'Console',
  'awsGuided.step.signingKeys': 'Signing keys',
  'awsGuided.step.adminLink': 'Setup link issued',
  'awsGuided.step.enrolled': 'Passkey registered',
  'awsGuided.step.closed': 'Setup link closed',
  'awsGuided.step.finalized': 'Administrator access enabled',
  'awsGuided.state.done': 'done',
  'awsGuided.state.todo': 'not yet',
  'awsGuided.state.running': 'in progress',
  'awsGuided.state.blocked': 'stopped',

  'awsGuided.mfa.needed':
    'This sign-in is an IAM user, so AWS asks for a one-time MFA code. The code is used once and never saved.',
  'awsGuided.derive.checking': 'Reading the account details...',
  'awsGuided.derive.regionNeeded': 'The profile has no default Region. Enter one.',
  'awsGuided.derive.account': 'Account {{account}}, Region {{region}}',
  'awsGuided.derive.principal': 'Signed in as {{principal}}',
  'awsGuided.derive.use': 'Use this account and Region?',
  'awsGuided.derive.useYes': 'Yes, use them',
  'awsGuided.derive.changeRegion': 'Change the Region',

  'awsGuided.configure.running': 'Saving the settings and requesting certificates...',
  'awsGuided.configure.done': 'Settings saved.',
  'awsGuided.domain.auto':
    'The Route 53 zone for {{host}} is in this account. Certificates and DNS records are created automatically.',
  'awsGuided.domain.manualIntro':
    'No Route 53 zone for {{host}} was found in this account. Create these DNS records at your DNS provider:',
  'awsGuided.domain.noRecordsYet': 'The certificate records are not ready yet. Checking again...',
  'awsGuided.domain.waitCerts':
    'Waiting for the certificates to be issued (this can take several minutes after the records exist)...',
  'awsGuided.domain.certsIssued': 'Both certificates are issued.',
  'awsGuided.domain.hostRecord':
    'The console distribution now exists. Create this record so that {{host}} reaches it:',
  'awsGuided.domain.waitHost': 'Waiting for {{host}} to resolve...',
  'awsGuided.domain.colName': 'Name',
  'awsGuided.domain.colType': 'Type',
  'awsGuided.domain.colValue': 'Value',

  'awsGuided.summary.title': 'What will be created',
  'awsGuided.summary.account': 'Account / Region: {{account}} / {{region}}',
  'awsGuided.summary.name': 'Environment: {{name}}',
  'awsGuided.summary.stacks': 'CloudFormation stacks: {{stacks}}',
  'awsGuided.summary.stacksGeneric':
    'CloudFormation stacks for the roles, network, database, API and console',
  'awsGuided.summary.database': 'Database engine: {{database}}',
  'awsGuided.summary.console': 'Console: {{url}}',
  'awsGuided.summary.dnsAuto': 'DNS: records are created automatically in Route 53',
  'awsGuided.summary.dnsManual':
    'DNS: you create the DNS records yourself; they are shown in the next step',
  'awsGuided.summary.dnsAutomatic':
    'Certificates and DNS records are created automatically in the Route 53 zone {{zone}}',
  'awsGuided.summary.identities':
    'Two identities are used: your bootstrap administrator creates the roles, then a separate operator role that it assumes does the rest.',
  'awsGuided.summary.confirm': 'Create these resources now?',
  'awsGuided.summary.declined': 'Nothing was created. Run the same command to start again.',

  'awsGuided.build.runtime': 'Building the packages the setup needs...',
  'awsGuided.build.console': 'Building the console...',
  'awsGuided.build.done': 'Build finished.',
  'awsGuided.build.failed': 'The build failed. Last output:',

  'awsGuided.run.start': 'Creating the AWS resources (this takes a while)...',
  'awsGuided.run.done': 'The AWS resources and the console are ready.',
  'awsGuided.run.waiting': '{{phase}} (waiting)',
  'awsGuided.signing.running': 'Creating the signing keys...',
  'awsGuided.signing.done': 'Signing keys are ready.',

  'awsGuided.admin.email': 'E-mail address of the first administrator',
  'awsGuided.admin.issuing': 'Issuing the setup link...',
  'awsGuided.admin.boxTitle': 'First administrator',
  'awsGuided.admin.open': 'Open this link in a browser and register a passkey:',
  'awsGuided.admin.noteExpires': 'The link expires at {{time}}.',
  'awsGuided.admin.noteOnce':
    'It is shown only once and is not saved. Only one administrator can be set up this way.',
  'awsGuided.admin.noteUse': 'Use a fingerprint, face or security key when the page asks.',
  'awsGuided.admin.waiting':
    'Waiting for the passkey to be registered (link expires at {{time}})...',
  'awsGuided.admin.checking': 'Checking the passkey registration...',
  'awsGuided.admin.enrolled': 'The passkey is registered.',
  'awsGuided.admin.expired': 'The link expired before a passkey was registered.',
  'awsGuided.admin.expiredChoice': 'What now?',
  'awsGuided.admin.newLink': 'Issue a new link (the old one stops working)',
  'awsGuided.admin.existingPending':
    'A link was issued earlier. Its address was not saved, so it cannot be shown again.',
  'awsGuided.admin.waitExisting': 'Keep waiting for it',
  'awsGuided.admin.manualPrompt':
    'Register the passkey in the browser. Each check needs a new MFA code.',
  'awsGuided.admin.checkNow': 'I registered it, check now',
  'awsGuided.admin.stillPending': 'No passkey is registered yet.',
  'awsGuided.close.running': 'Closing the setup link...',
  'awsGuided.finalize.running': 'Enabling administrator access...',
  'awsGuided.finalize.done': 'Administrator access is enabled.',

  'awsGuided.final.title': 'Setup complete',
  'awsGuided.final.console': 'Console: {{url}}',
  'awsGuided.final.enabled':
    'Enabled now: sign in to the console with your passkey. Changes: {{writes}}',
  'awsGuided.final.writes.administration': 'settings and administrator management',
  'awsGuided.final.writes.settings': 'settings only',
  'awsGuided.final.writes.none': 'none (read only)',
  'awsGuided.final.enabledUnknown': 'Enabled now: sign in to the console with your passkey.',
  'awsGuided.final.writesIgnored':
    '--writes ({{requested}}) has no effect: this environment is already finalized with {{actual}}.',
  'awsGuided.existing.writes': 'Admin API changes',
  'awsGuided.final.state': 'Local state: {{path}}',
  'awsGuided.final.status':
    'Run the same command again at any time to see the status: pnpm run setup aws init --name {{name}}',

  'awsGuided.resume.hint':
    'Stopped. Run "pnpm run setup aws init --name {{name}}" to continue where you left off.',
  'awsGuided.retry.login':
    'Sign in again with the AWS CLI (for example: aws login --profile {{profile}}), then choose:',
  'awsGuided.retry.again': 'Try again',
  'awsGuided.blocked.login':
    'The AWS CLI is not signed in or the session expired. Sign in again, then run the same command.',
  'awsGuided.blocked.access':
    'AWS denied the request. Check that the profile has administrator rights and that the MFA code was correct and fresh.',
  'awsGuided.blocked.mfa': 'AWS needs a new MFA code for this step.',
  'awsGuided.blocked.timeout':
    'The setup waited too long for AWS (two hours). Check the AWS console, then run the same command.',
  'awsGuided.blocked.inputs':
    'The saved plan no longer matches the settings or the source files. Use the same answers and the same source as before, or choose a new environment name.',
  'awsGuided.blocked.consoleBuild':
    'The console is not built. Run "pnpm --filter @authrim/ar-admin-console run build:node", then run the same command.',
  'awsGuided.blocked.dnsConflict':
    'A DNS record with a different value already exists for the console host. Remove or fix it, then run the same command.',
  'awsGuided.blocked.cli': 'The AWS CLI was not found. Install it, then run the same command.',
  'awsGuided.blocked.answers':
    'This environment name was set up with other answers. Use the same answers, or choose a new name.',
  'awsGuided.blocked.locked':
    'Another setup run is using this environment. Wait for it to end, then run the same command.',
  'awsGuided.blocked.staleLock':
    'An earlier setup run ended without releasing its lock, and a request to AWS may still have been in progress. Check the stacks in the AWS console before running again.',
  'awsGuided.blocked.cliHistory':
    'The AWS CLI profile records command history (cli_history = enabled), which would save secrets on this computer. Turn it off for this profile ("aws configure set cli_history disabled --profile <name>"), then run the same command.',
  'awsGuided.blocked.interrupted': 'Stopped. Run the same command to continue.',
  'awsGuided.blocked.zoneAmbiguous':
    'More than one public Route 53 zone matches the console host, so the right one cannot be chosen safely. Remove the duplicate zone, then run the same command.',
  'awsGuided.blocked.processFailed':
    'The setup engine could not run. Check Node.js and the source folder.',
  'awsGuided.blocked.generic': 'The setup stopped with the code {{code}}.',
  'awsGuided.sourceMissing':
    'The setup engine was not found. Run this from the Authrim repository root, or pass --source.',

  'awsGuided.phase.domain': 'Checking the domain',
  'awsGuided.phase.bootstrap': 'Creating the setup roles',
  'awsGuided.phase.foundation': 'Creating the network and storage',
  'awsGuided.phase.access': 'Creating the access rules',
  'awsGuided.phase.endpoint': 'Creating the private endpoints',
  'awsGuided.phase.access-bind': 'Binding the access rules',
  'awsGuided.phase.prepare': 'Preparing the programs',
  'awsGuided.phase.upload': 'Uploading the programs',
  'awsGuided.phase.database': 'Creating the database',
  'awsGuided.phase.initialize': 'Initializing the database',
  'awsGuided.phase.restore': 'Loading the initial data',
  'awsGuided.phase.verify': 'Verifying the database',
  'awsGuided.phase.sp-prepare': 'Preparing the SAML service provider',
  'awsGuided.phase.manifest': 'Writing the deployment manifest',
  'awsGuided.phase.certificates': 'Waiting for the certificates',
  'awsGuided.phase.runtime-bind': 'Binding the runtime',
  'awsGuided.phase.workload': 'Creating the API',
  'awsGuided.phase.complete': 'Finishing',
  'awsGuided.phase.console-bind': 'Creating the console roles',
  'awsGuided.phase.console-package': 'Packaging the console',
  'awsGuided.phase.console-upload': 'Uploading the console',
  'awsGuided.phase.console': 'Creating the console',
  'awsGuided.phase.console-static': 'Publishing the console files',
  'awsGuided.phase.console-dns': 'Setting up the console DNS',
  'awsGuided.phase.console-ready': 'Waiting for the console to answer',

  'menu.aws': 'AWS setup',
  'menu.awsDesc': 'Guided setup of Authrim on AWS',
} as const;

export type AwsGuidedKey = keyof typeof awsGuidedEn;

export const awsGuidedJa: Record<AwsGuidedKey, string> = {
  'awsGuided.title': 'Authrim AWSセットアップ',
  'awsGuided.intro':
    'AWSアカウントにAuthrimを作ります。料金がかかるAWSのリソースを作りますが、質問が終わったあとの確認でOKを選ぶまでは作りません。',
  'awsGuided.exitHint':
    'Ctrl+Cでいつでも止められます。同じコマンドをもう一度実行すると続きから始まります。',

  'awsGuided.invalid.layer': 'レイヤーのバージョンは、1〜99999の整数にしてください。',
  'awsGuided.invalid.caBundle': 'CA証明書は、実在するファイルを絶対パスで指定してください。',
  'awsGuided.ca.downloading': '{{region}} のRDS CA証明書をダウンロードしています...',
  'awsGuided.ca.failed.network':
    '{{region}} のRDS CA証明書をダウンロードできませんでした。ネットワークとリージョンを確かめるか、--ca-bundle でファイルを指定してください。',
  'awsGuided.ca.failed.redirect':
    'ダウンロードが別の場所へ転送されたため、受け付けませんでした。--ca-bundle でファイルを指定してください。',
  'awsGuided.ca.failed.status':
    'RDS CA証明書の取得で、AWSが {{status}} を返しました。リージョンを確かめるか、--ca-bundle でファイルを指定してください。',
  'awsGuided.ca.failed.size': 'ダウンロードしたCA証明書が1 MiBを超えるため、受け付けませんでした。',
  'awsGuided.ca.failed.format':
    'ダウンロードしたファイルがPEM形式の証明書ではないため、受け付けませんでした。',
  'awsGuided.ca.failed.existing':
    '保存済みのファイル {{path}} がPEM形式の証明書ではありません。消すと、もう一度ダウンロードします。',
  'awsGuided.summary.principal': 'ログイン中: {{principal}}',
  'awsGuided.summary.dnsUnknown':
    '証明書とDNS: 次の手順で決まります（ホストのRoute 53のゾーンがこのアカウントにあれば自動、なければレコードをあなたが作ります）',
  'awsGuided.summary.layer': 'Web Adapterレイヤーのバージョン: {{layer}}',
  'awsGuided.summary.ca': 'RDS CA証明書: {{path}}（SHA-256 {{digest}}）',
  'awsGuided.summary.email': '最初の管理者: {{email}}',
  'awsGuided.q.name': '環境名（小文字の英字・数字・ハイフン）',
  'awsGuided.q.profile': '最初に使う管理者のAWS CLIプロファイル',
  'awsGuided.q.region': 'リージョン',
  'awsGuided.q.mfaSerial': 'MFAデバイスのシリアル番号（ARN）',
  'awsGuided.q.mfaCode': 'MFAコード（6桁）',
  'awsGuided.q.host': 'コンソールのホスト名（例: console.example.com）',
  'awsGuided.q.database': 'データベースの種類',
  'awsGuided.q.email': '最初の管理者のメールアドレス',
  'awsGuided.database.rds': 'RDS PostgreSQL（標準）',
  'awsGuided.database.aurora': 'Aurora PostgreSQL Serverless v2',
  'awsGuided.invalid.name':
    '1〜28文字で、小文字の英字・数字・ハイフンのみ。先頭は英字にしてください。末尾を -bootstrap、-access、-db、-workload、-console などのスタック用の語にすることはできません。',
  'awsGuided.invalid.region': 'ap-northeast-1 のようなリージョン名を入力してください。',
  'awsGuided.invalid.host': 'console.example.com のようなホスト名を入力してください。',
  'awsGuided.invalid.email': 'メールアドレスを入力してください。',
  'awsGuided.invalid.mfaSerial': 'MFAデバイスのARN（arn:aws:iam::...:mfa/...）を入力してください。',
  'awsGuided.invalid.mfaCode': '6桁のコードを入力してください。',
  'awsGuided.nothing': '何もしない',

  'awsGuided.status.checking': '保存された進み具合を読み取っています...',
  'awsGuided.existing.found': '環境「{{name}}」には、途中までの記録があります。',
  'awsGuided.existing.continue': 'ここから続ける',
  'awsGuided.step.configure': '設定と証明書',
  'awsGuided.step.infrastructure': 'AWSのリソース',
  'awsGuided.step.console': 'コンソール',
  'awsGuided.step.signingKeys': '署名キー',
  'awsGuided.step.adminLink': 'セットアップ用リンクの発行',
  'awsGuided.step.enrolled': 'パスキーの登録',
  'awsGuided.step.closed': 'セットアップ用リンクの終了',
  'awsGuided.step.finalized': '管理者の操作の有効化',
  'awsGuided.state.done': '完了',
  'awsGuided.state.todo': 'まだ',
  'awsGuided.state.running': '作業中',
  'awsGuided.state.blocked': '停止中',

  'awsGuided.mfa.needed':
    'このログインはIAMユーザーなので、AWSが一度きりのMFAコードを求めます。コードは1回だけ使い、保存しません。',
  'awsGuided.derive.checking': 'アカウントの情報を読み取っています...',
  'awsGuided.derive.regionNeeded': 'プロファイルにリージョンの設定がありません。入力してください。',
  'awsGuided.derive.account': 'アカウント {{account}}、リージョン {{region}}',
  'awsGuided.derive.principal': 'ログイン中: {{principal}}',
  'awsGuided.derive.use': 'このアカウントとリージョンを使いますか？',
  'awsGuided.derive.useYes': 'はい、使います',
  'awsGuided.derive.changeRegion': 'リージョンを変える',

  'awsGuided.configure.running': '設定を保存し、証明書を申請しています...',
  'awsGuided.configure.done': '設定を保存しました。',
  'awsGuided.domain.auto':
    '{{host}} のRoute 53のゾーンが、このアカウントにあります。証明書とDNSレコードは自動で作ります。',
  'awsGuided.domain.manualIntro':
    '{{host}} のRoute 53のゾーンが、このアカウントに見つかりません。DNSの管理先で、次のレコードを作ってください。',
  'awsGuided.domain.noRecordsYet': '証明書用のレコードがまだ出ていません。もう一度確認します...',
  'awsGuided.domain.waitCerts':
    '証明書の発行を待っています（レコードを作ってから数分かかることがあります）...',
  'awsGuided.domain.certsIssued': '2つの証明書が発行されました。',
  'awsGuided.domain.hostRecord':
    'コンソールの配信先ができました。{{host}} がそこへ向かうよう、次のレコードを作ってください。',
  'awsGuided.domain.waitHost': '{{host}} の名前解決を待っています...',
  'awsGuided.domain.colName': '名前',
  'awsGuided.domain.colType': '種類',
  'awsGuided.domain.colValue': '値',

  'awsGuided.summary.title': '作るもの',
  'awsGuided.summary.account': 'アカウント / リージョン: {{account}} / {{region}}',
  'awsGuided.summary.name': '環境名: {{name}}',
  'awsGuided.summary.stacks': 'CloudFormationのスタック: {{stacks}}',
  'awsGuided.summary.stacksGeneric':
    'ロール・ネットワーク・データベース・API・コンソールのCloudFormationスタック',
  'awsGuided.summary.database': 'データベース: {{database}}',
  'awsGuided.summary.console': 'コンソール: {{url}}',
  'awsGuided.summary.dnsAuto': 'DNS: Route 53にレコードを自動で作ります',
  'awsGuided.summary.dnsManual': 'DNS: DNSレコードはあなたが作ります。次の手順で内容を示します',
  'awsGuided.summary.dnsAutomatic':
    '証明書とDNSレコードは、Route 53のゾーン {{zone}} に自動で作ります',
  'awsGuided.summary.identities':
    '2つの権限を使います。最初の管理者がロールを作り、そのあとは、その管理者が引き受ける別の運用ロールが残りを行います。',
  'awsGuided.summary.confirm': 'これらを今から作りますか？',
  'awsGuided.summary.declined':
    '何も作っていません。やり直すときは、同じコマンドを実行してください。',

  'awsGuided.build.runtime': 'セットアップに必要なパッケージをビルドしています...',
  'awsGuided.build.console': 'コンソールをビルドしています...',
  'awsGuided.build.done': 'ビルドが終わりました。',
  'awsGuided.build.failed': 'ビルドに失敗しました。最後の出力:',

  'awsGuided.run.start': 'AWSのリソースを作っています（時間がかかります）...',
  'awsGuided.run.done': 'AWSのリソースとコンソールができました。',
  'awsGuided.run.waiting': '{{phase}}（待機中）',
  'awsGuided.signing.running': '署名キーを作っています...',
  'awsGuided.signing.done': '署名キーができました。',

  'awsGuided.admin.email': '最初の管理者のメールアドレス',
  'awsGuided.admin.issuing': 'セットアップ用リンクを発行しています...',
  'awsGuided.admin.boxTitle': '最初の管理者',
  'awsGuided.admin.open': '次のリンクをブラウザーで開き、パスキーを登録してください。',
  'awsGuided.admin.noteExpires': 'リンクの期限: {{time}}',
  'awsGuided.admin.noteOnce':
    'リンクが表示されるのは今回だけで、保存もしません。この方法で作れる管理者は1人だけです。',
  'awsGuided.admin.noteUse':
    '画面の案内に従い、指紋・顔・セキュリティキーのいずれかを使ってください。',
  'awsGuided.admin.waiting': 'パスキーの登録を待っています（リンクの期限: {{time}}）...',
  'awsGuided.admin.checking': 'パスキーの登録を確認しています...',
  'awsGuided.admin.enrolled': 'パスキーが登録されました。',
  'awsGuided.admin.expired': 'パスキーが登録される前に、リンクの期限が切れました。',
  'awsGuided.admin.expiredChoice': 'どうしますか？',
  'awsGuided.admin.newLink': '新しいリンクを発行する（古いリンクは使えなくなります）',
  'awsGuided.admin.existingPending':
    '以前にリンクを発行しています。リンクは保存していないので、もう一度は表示できません。',
  'awsGuided.admin.waitExisting': 'そのリンクの登録を待つ',
  'awsGuided.admin.manualPrompt':
    'ブラウザーでパスキーを登録してください。確認のたびに新しいMFAコードが必要です。',
  'awsGuided.admin.checkNow': '登録したので、確認する',
  'awsGuided.admin.stillPending': 'パスキーは、まだ登録されていません。',
  'awsGuided.close.running': 'セットアップ用リンクを終了しています...',
  'awsGuided.finalize.running': '管理者の操作を有効にしています...',
  'awsGuided.finalize.done': '管理者の操作が有効になりました。',

  'awsGuided.final.title': 'セットアップが終わりました',
  'awsGuided.final.console': 'コンソール: {{url}}',
  'awsGuided.final.enabled':
    '使えるようになったこと: パスキーでコンソールにログインできます。変更できる範囲: {{writes}}',
  'awsGuided.final.writes.administration': '設定の変更と管理者の管理',
  'awsGuided.final.writes.settings': '設定の変更のみ',
  'awsGuided.final.writes.none': 'なし（閲覧のみ）',
  'awsGuided.final.enabledUnknown':
    '使えるようになったこと: パスキーでコンソールにログインできます。',
  'awsGuided.final.writesIgnored':
    '--writes（{{requested}}）は効きません。この環境はすでに {{actual}} で仕上げ済みです。',
  'awsGuided.existing.writes': '管理APIでの変更',
  'awsGuided.final.state': '手元の記録: {{path}}',
  'awsGuided.final.status':
    '状態は、同じコマンドをいつでも実行すると確認できます: pnpm run setup aws init --name {{name}}',

  'awsGuided.resume.hint':
    '止まりました。続きは「pnpm run setup aws init --name {{name}}」で再開できます。',
  'awsGuided.retry.login':
    'AWS CLIでもう一度ログインしてください（例: aws login --profile {{profile}}）。そのあとで選んでください。',
  'awsGuided.retry.again': 'もう一度試す',
  'awsGuided.blocked.login':
    'AWS CLIにログインしていないか、期限が切れました。ログインし直して、同じコマンドを実行してください。',
  'awsGuided.blocked.access':
    'AWSが操作を拒否しました。プロファイルに管理者の権限があるか、MFAコードが正しく新しいかを確かめてください。',
  'awsGuided.blocked.mfa': 'この手順には、新しいMFAコードが必要です。',
  'awsGuided.blocked.timeout':
    'AWSの処理を待つ時間（2時間）を超えました。AWSの画面で状況を確かめてから、同じコマンドを実行してください。',
  'awsGuided.blocked.inputs':
    '保存した計画が、今の設定またはソースと合いません。前と同じ答えと同じソースで実行するか、新しい環境名にしてください。',
  'awsGuided.blocked.consoleBuild':
    'コンソールがビルドされていません。「pnpm --filter @authrim/ar-admin-console run build:node」を実行してから、同じコマンドを実行してください。',
  'awsGuided.blocked.dnsConflict':
    'コンソールのホスト名に、値の違うDNSレコードがすでにあります。消すか直してから、同じコマンドを実行してください。',
  'awsGuided.blocked.cli': 'AWS CLIが見つかりません。入れてから、同じコマンドを実行してください。',
  'awsGuided.blocked.answers':
    'この環境名は、別の答えで設定済みです。前と同じ答えにするか、新しい名前にしてください。',
  'awsGuided.blocked.locked':
    '別のセットアップがこの環境を使っています。終わるのを待ってから、同じコマンドを実行してください。',
  'awsGuided.blocked.staleLock':
    '前回のセットアップがロックを残したまま終わりました。AWSへの要求が途中だった可能性があります。AWSのコンソールでスタックの状態を確かめてから、もう一度実行してください。',
  'awsGuided.blocked.cliHistory':
    'AWS CLIのプロファイルでコマンド履歴の記録が有効です(cli_history = enabled)。このままでは秘密の値がこのコンピューターに保存されます。このプロファイルで無効にしてから(「aws configure set cli_history disabled --profile <名前>」)、同じコマンドを実行してください。',
  'awsGuided.blocked.interrupted': '中断しました。同じコマンドで続きから再開できます。',
  'awsGuided.blocked.zoneAmbiguous':
    'コンソールのホスト名に合うRoute 53の公開ゾーンが複数あり、安全に選べません。重複したゾーンを消してから、同じコマンドを実行してください。',
  'awsGuided.blocked.processFailed':
    'セットアップの処理を実行できませんでした。Node.jsとソースの場所を確かめてください。',
  'awsGuided.blocked.generic': 'セットアップがコード {{code}} で止まりました。',
  'awsGuided.sourceMissing':
    'セットアップの処理が見つかりません。Authrimのリポジトリ直下で実行するか、--source で場所を指定してください。',

  'awsGuided.phase.domain': 'ドメインを確認中',
  'awsGuided.phase.bootstrap': 'セットアップ用のロールを作成中',
  'awsGuided.phase.foundation': 'ネットワークと保管先を作成中',
  'awsGuided.phase.access': 'アクセスの規則を作成中',
  'awsGuided.phase.endpoint': '内部の接続口を作成中',
  'awsGuided.phase.access-bind': 'アクセスの規則を結び付け中',
  'awsGuided.phase.prepare': 'プログラムを準備中',
  'awsGuided.phase.upload': 'プログラムをアップロード中',
  'awsGuided.phase.database': 'データベースを作成中',
  'awsGuided.phase.initialize': 'データベースを初期化中',
  'awsGuided.phase.restore': '初期データを読み込み中',
  'awsGuided.phase.verify': 'データベースを検証中',
  'awsGuided.phase.sp-prepare': 'SAMLの接続先を準備中',
  'awsGuided.phase.manifest': '構成の記録を作成中',
  'awsGuided.phase.certificates': '証明書の発行を待機中',
  'awsGuided.phase.runtime-bind': '実行環境を結び付け中',
  'awsGuided.phase.workload': 'APIを作成中',
  'awsGuided.phase.complete': '仕上げ中',
  'awsGuided.phase.console-bind': 'コンソール用のロールを作成中',
  'awsGuided.phase.console-package': 'コンソールをまとめ中',
  'awsGuided.phase.console-upload': 'コンソールをアップロード中',
  'awsGuided.phase.console': 'コンソールを作成中',
  'awsGuided.phase.console-static': 'コンソールのファイルを公開中',
  'awsGuided.phase.console-dns': 'コンソールのDNSを設定中',
  'awsGuided.phase.console-ready': 'コンソールの応答を待機中',

  'menu.aws': 'AWSのセットアップ',
  'menu.awsDesc': 'AWSにAuthrimを作る案内つきのセットアップ',
};

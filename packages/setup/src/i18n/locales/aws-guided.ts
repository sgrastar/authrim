/**
 * Texts of the guided AWS setup (`aws init` and the web wizard's AWS path, `awsWeb.*`). English is
 * the source; Japanese is written out.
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
  'awsGuided.q.issuerHost':
    'Issuer host name: the sign-in address applications use (Enter keeps the console host)',
  'awsGuided.q.loginHost': 'Login screen host name (Enter keeps the issuer host)',
  'awsGuided.hosts.permanent':
    'The host choice is permanent for this environment: the hosts cannot be changed after the setup.',
  'awsGuided.hosts.drTwin': 'A disaster-recovery twin of this environment must use the same hosts.',
  'awsGuided.q.database': 'Database engine',
  'awsGuided.q.email': 'E-mail address of the first administrator',
  'awsGuided.database.rds': 'RDS PostgreSQL (default)',
  'awsGuided.database.aurora': 'Aurora PostgreSQL Serverless v2',
  'awsGuided.q.databaseClass': 'Database size',
  'awsGuided.databaseClass.option': '{{databaseClass}}: {{n}} requests served at the same time',
  'awsGuided.databaseClass.default':
    '{{databaseClass}} (default): {{n}} requests served at the same time',
  'awsGuided.summary.capacity':
    'Database size: {{databaseClass}} ({{n}} requests at once; API rate {{rate}}/s, burst {{burst}}; console and login screen {{ui}} each)',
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
  'awsGuided.step.tenant': 'Sign-in side ready',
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
  'awsGuided.domain.certsIssued': 'The certificates are issued.',
  'awsGuided.domain.hostRecord':
    'The console distribution now exists. Create this record so that {{host}} reaches it:',
  'awsGuided.domain.hostRecords':
    'The distributions now exist. Create these records so that each host reaches its distribution:',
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
  'awsGuided.summary.issuer': 'Issuer: {{url}}',
  'awsGuided.summary.login': 'Login screen: {{url}}',
  'awsGuided.tenant.running': 'Preparing and enabling the sign-in side...',
  'awsGuided.tenant.done': 'The sign-in side is ready.',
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
  'awsGuided.final.writes.clients':
    'settings, administrators, tenant details, and applications (add, edit, delete, issue a new secret)',
  'awsGuided.final.writes.directory':
    'settings, administrators, tenant details, and editing applications (no adding or deleting them)',
  'awsGuided.final.writes.administration': 'settings and administrator management',
  'awsGuided.final.writes.settings': 'settings only',
  'awsGuided.final.writes.none': 'none (read only)',
  'awsGuided.final.writes.users':
    'settings, administrators, tenant details, applications (add, edit, delete, issue a new secret), and users (add, edit, suspend, lock, activate, delete)',
  'awsGuided.final.writes.tenants':
    'settings, administrators, tenants (create, edit, switch), applications (add, edit, delete, issue a new secret), and users (add, edit, suspend, lock, activate, delete)',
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
    'The saved plan no longer matches the settings or the source files. Use the same answers and the same source as before, or choose a new environment name. If the only change is a fix to a setup script or to a template that was not deployed yet, run "node packages/ar-runtime-aws/scripts/setup-guided.mjs adopt-source --name <name>", then run the same command.',
  'awsGuided.blocked.adoptionRefused':
    'The source change cannot be taken into this environment: it touches more than the setup scripts and the templates that were not deployed yet (the differences are listed in the answer). Restore those files, or start with a new environment name.',
  'awsGuided.blocked.consoleBuild':
    'The console is not built. Run "pnpm --filter @authrim/ar-admin-console run build:node", then run the same command.',
  'awsGuided.blocked.loginUiBuild':
    'The login screen could not be built for this environment. Remove any .env file from packages/ar-login-ui, run "pnpm install", then run the same command.',
  'awsGuided.blocked.secretConflict':
    'A secret with the name this setup would create (<name>-db-input, <name>-console-origin-verify or <name>-login-ui-secret) already exists in Secrets Manager, but this setup did not write it, or it is scheduled for deletion. The setup stopped without reading, using or changing it. Check in the AWS console what the secret belongs to. If it is left from an earlier attempt with this environment name and nothing uses it, delete it and wait until the name is free (a secret scheduled for deletion keeps its name until its recovery window ends); otherwise start with a new environment name. Then run the same command.',
  'awsGuided.blocked.packageBuildLocked':
    'Another setup run in this checkout is building the console or the login screen. Wait for it to end, then run the same command.',
  'awsGuided.blocked.packageBuildLockStale':
    'An earlier setup run in this checkout ended while building the console or the login screen, and left its lock (.authrim/package-build.lock). Make sure no other setup is running in this checkout, remove that file, then run the same command.',
  'awsGuided.blocked.dnsConflict':
    'A DNS record with a different value already exists for the console host. Remove or fix it, then run the same command.',
  'awsGuided.blocked.cli': 'The AWS CLI was not found. Install it, then run the same command.',
  'awsGuided.blocked.answers':
    'This environment name was set up with other answers. Use the same answers, or choose a new name.',
  'awsGuided.blocked.principalUnsupported':
    'This AWS profile is signed in as the account root user or as a federated user, which the setup cannot use. Use a profile of an IAM user or an IAM role.',
  'awsGuided.blocked.principalChanged':
    'The AWS profile now signs in as a different IAM user or role from the one in the summary. Nothing was created. Check the profile, then start again and confirm the new summary.',
  'awsGuided.blocked.accountChanged':
    'The AWS profile now signs in to a different account from the one in the summary. Nothing was created. Check the profile, then start again and confirm the new summary.',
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
  'awsGuided.blocked.usersNewEnvironment':
    'Managing users (add, edit, suspend, lock, activate, delete) can be enabled only in an environment created by this version of the setup. This environment was set up before that existed: create a new environment to use it.',
  'awsGuided.blocked.writesDowngrade':
    'This environment was finished with user management (add, edit, suspend, lock, activate, delete), which cannot be narrowed afterwards. Run the same command with --writes users.',
  'awsGuided.blocked.hostLayout':
    'This host layout is not supported: an environment serves one tenant only. Choose other hosts for a new environment.',
  'awsGuided.blocked.predatesOidc':
    'This environment was created by an earlier version of the setup, which had no issuer or login hosts. It cannot be updated: create a new environment.',
  'awsGuided.blocked.predatesTemplateStore':
    'This environment was created by an earlier version of the setup, which did not keep its CloudFormation templates in a bucket. It cannot be continued or updated: create a new environment.',
  'awsGuided.blocked.predatesEgressRelay':
    'This environment was created by an earlier version of the setup, which had no way to reach external identity providers such as Google. It cannot be continued or updated: create a new environment.',
  'awsGuided.blocked.tenantNotReady':
    'The sign-in side of the environment did not become ready (code {{code}}). The administrator console is not affected. Run the same command to try again; if it repeats, report the code.',
  'awsGuided.blocked.addressMismatch':
    'The environment is built, but these public addresses do not answer as they should. The administrator console may still work. Run the same command to check them again; if it repeats, report the addresses below.',
  'awsGuided.address.served': '{{url}}: should be available, but answered {{status}}',
  'awsGuided.address.refused': '{{url}}: should not be available (404), but answered {{status}}',
  'awsGuided.address.waiting': '{{url}}: was not ready yet, and still answered {{status}}',
  'awsGuided.address.noAnswer': '{{url}}: was not ready yet, and gave no answer',
  'awsGuided.blocked.generic': 'The setup stopped with the code {{code}}.',
  'awsGuided.sourceMissing':
    'The setup engine was not found. Run this from the Authrim repository root, or pass --source.',

  'awsGuided.phase.domain': 'Checking the domain',
  'awsGuided.phase.templates': 'Creating the template bucket and uploading the templates',
  'awsGuided.phase.bootstrap': 'Creating the setup roles',
  'awsGuided.phase.foundation': 'Creating the network and storage',
  'awsGuided.phase.access': 'Creating the access rules',
  'awsGuided.phase.endpoint': 'Creating the private endpoints',
  'awsGuided.phase.access-bind': 'Binding the access rules',
  'awsGuided.phase.prepare': 'Preparing the programs',
  'awsGuided.phase.upload': 'Uploading the programs',
  'awsGuided.phase.relay': 'Preparing the connection to external sign-in services',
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
  'awsGuided.phase.login-ui-bind': 'Creating the login screen roles',
  'awsGuided.phase.login-ui-package': 'Checking the login screen package',
  'awsGuided.phase.login-ui-upload': 'Uploading the login screen',
  'awsGuided.phase.login-ui': 'Creating the login screen',
  'awsGuided.phase.login-ui-static': 'Publishing the login screen files',
  'awsGuided.phase.console-dns': 'Setting up the console DNS',
  'awsGuided.phase.console-ready': 'Waiting for the console to answer',
  'awsGuided.phase.edge': 'Creating the public host distributions',
  'awsGuided.phase.hosts-dns': 'Setting up the DNS of the other hosts',
  'awsGuided.phase.tenant-bootstrap': 'Preparing the sign-in side',
  'awsGuided.phase.tenant-enable': 'Enabling the sign-in side',
  'awsGuided.phase.tenant-ready': 'Waiting for the sign-in side to answer',
  'awsGuided.phase.address-check': 'Checking the public addresses',

  'awsWeb.platformDescription': 'Build a new Authrim environment in your AWS account.',
  'awsWeb.stepKicker': 'AWS setup — Step',
  'awsWeb.step.1.label': 'Prepare',
  'awsWeb.step.1.title': 'Prepare AWS',
  'awsWeb.step.1.aside':
    'Check the AWS CLI profile that builds the environment. Nothing is created in this step.',
  'awsWeb.step.2.label': 'Start',
  'awsWeb.step.2.title': 'New or saved environment',
  'awsWeb.step.2.aside':
    'Build a new environment, or continue one whose setup stopped partway on this computer.',
  'awsWeb.step.3.label': 'Basic',
  'awsWeb.step.3.title': 'Environment name and Region',
  'awsWeb.step.3.aside':
    'The environment name starts the name of every AWS resource of this environment. It cannot be changed later.',
  'awsWeb.step.4.label': 'Domain',
  'awsWeb.step.4.title': 'Host names',
  'awsWeb.step.4.aside':
    'The administrator console, the issuer and the login screen are served at these host names. With their Route 53 zones in this account, certificates and DNS records are created automatically.',
  'awsWeb.step.5.label': 'Database',
  'awsWeb.step.5.title': 'Database engine',
  'awsWeb.step.5.aside': 'Choose the PostgreSQL engine the environment runs on.',
  'awsWeb.step.6.label': 'Administrator',
  'awsWeb.step.6.title': 'First administrator',
  'awsWeb.step.6.aside':
    'After the build, a one-time link is shown here. This person opens it and registers a passkey.',
  'awsWeb.step.7.label': 'Review',
  'awsWeb.step.7.title': 'Review and build',
  'awsWeb.step.7.aside': 'Nothing is created in AWS before you confirm on this page.',
  'awsWeb.step.8.label': 'Build',
  'awsWeb.step.8.title': 'Creating the AWS resources',
  'awsWeb.step.8.aside':
    'This takes about 40 minutes. Closing this tab does not stop it; open the setup page again to follow it.',
  'awsWeb.step.9.label': 'Complete',
  'awsWeb.step.9.title': 'First administrator and finish',
  'awsWeb.step.9.aside':
    'Issue the one-time link, register the passkey, and the setup enables administrator access.',

  'awsWeb.prereq.profileHelp':
    'A profile that is already signed in on this computer. Passwords, access keys and MFA codes are never entered on this page.',
  'awsWeb.prereq.check': 'Check the profile',
  'awsWeb.signIn.title': 'Sign in to AWS in your terminal',
  'awsWeb.signIn.body':
    'AWS needs a new sign-in for this profile. Run this command in your terminal, then choose Try again. Nothing is typed into this page.',
  'awsWeb.start.newTitle': 'New environment',
  'awsWeb.start.newDesc': 'Build a new Authrim environment in this AWS account.',
  'awsWeb.start.resumeTitle': 'Saved environment',
  'awsWeb.start.resumeDesc':
    'Continue an environment whose setup stopped partway, from the progress saved on this computer.',
  'awsWeb.start.read': 'Read its progress',
  'awsWeb.start.notFound': 'No saved progress was found for "{{name}}" on this computer.',
  'awsWeb.basic.exists':
    'Environment "{{name}}" already has saved progress. Continue it from the start screen, or choose another name.',
  'awsWeb.start.differs':
    'Environment "{{name}}" was already set up with settings other than the ones in this summary. Nothing was changed. Open it from "Saved environment" on the start screen to see its saved settings and continue it, or choose another name.',
  'awsWeb.review.inputsLost':
    'This page no longer knows the answers for the new environment. Enter them again, then review and confirm.',
  'awsWeb.prereq.profile': 'AWS CLI profile used for the build',
  'awsWeb.prereq.customProfile': 'Enter another profile name...',
  'awsWeb.prereq.customProfileLabel': 'Profile name',
  'awsWeb.blocked.generic': 'The setup stopped.',
  'awsWeb.domain.check': 'Look for the Route 53 zone',
  'awsWeb.domain.checkFirst': 'Look for the Route 53 zone of this host name first.',
  'awsWeb.email.help':
    'The address of the administrator account. The setup does not send any e-mail: the link is shown on this page.',
  'awsWeb.review.loading': 'Preparing the summary (the RDS CA bundle is downloaded once)...',
  'awsWeb.review.confirm': 'Create these resources',
  'awsWeb.review.confirmRequired':
    'Review what will be created and confirm it before the build continues.',
  'awsWeb.phase.ca': 'Checking the RDS CA bundle...',
  'awsWeb.phase.awaitingAdmin': 'The AWS resources and the console are ready.',
  'awsWeb.phase.tenant': 'Preparing and enabling the sign-in side...',
  'awsWeb.hosts.title': 'Before you continue',
  'awsWeb.hosts.help':
    'The console, the issuer (the sign-in address applications use) and the login screen may share one host or use their own.',
  'awsWeb.hosts.issuer': 'Issuer',
  'awsWeb.hosts.login': 'Login screen',
  'awsWeb.hosts.sameAsConsole': 'Leave empty to use the console host.',
  'awsWeb.hosts.sameAsIssuer': 'Leave empty to use the issuer host.',
  'awsWeb.stop': 'Stop',
  'awsWeb.stopping':
    'Stopping. The request to AWS that is in progress is allowed to finish. Choose Stop again only if it must end now: AWS may then be left in the middle of a change.',
  'awsWeb.stopped': 'Stopped. Choose Try again to continue where it stopped.',
  'awsWeb.code': 'Code: {{code}}',
  'awsWeb.next': 'Continue',
  'awsWeb.admin.issue': 'Issue the setup link',
  'awsWeb.admin.linkLabel': 'Setup link',
  'awsWeb.error.request':
    'The request did not complete. Check that the setup server is still running, then try again.',
  'awsWeb.error.running':
    'Another AWS setup step is running in this setup server. Wait for it to end.',
  'awsWeb.error.input': 'Check the highlighted value.',
  'awsWeb.review.required':
    'The details changed after the review. Check the summary again, then confirm.',
  'awsWeb.error.shuttingDown': 'The setup server is stopping. Start it again to continue.',
  'awsWeb.failed.buildRuntime':
    'The build of the packages the setup needs failed. Run "pnpm -w exec turbo run build --filter=@authrim/ar-runtime-aws^..." in a terminal to see why, then choose Try again.',
  'awsWeb.failed.buildConsole':
    'The console build failed. Run "pnpm --filter @authrim/ar-admin-console run build:node" in a terminal to see why, then choose Try again.',
  'awsWeb.failed.generic': 'The setup stopped unexpectedly. Choose Try again to continue.',
  'awsWeb.ca.failed.network':
    'The RDS CA bundle for {{region}} could not be downloaded. Check the network and the Region, then try again.',
  'awsWeb.ca.failed.redirect':
    'The download of the RDS CA bundle was redirected, which is refused.',
  'awsWeb.ca.failed.status': 'AWS answered {{status}} for the RDS CA bundle. Check the Region.',
  'awsWeb.ca.failed.size': 'The downloaded CA bundle is larger than 1 MiB and was refused.',
  'awsWeb.ca.failed.format':
    'The downloaded file is not a set of PEM certificates and was refused.',
  'awsWeb.ca.failed.existing':
    'The saved file {{path}} is not a set of PEM certificates. Remove it to download the bundle again.',
  'awsWeb.blocked.login':
    'The AWS CLI is not signed in or the session expired. Sign in again in your terminal, then choose Try again.',
  'awsWeb.blocked.timeout':
    'The setup waited too long for AWS (two hours). Check the AWS console, then choose Try again.',
  'awsWeb.blocked.consoleBuild':
    'The console is not built. Run "pnpm --filter @authrim/ar-admin-console run build:node" in a terminal, then choose Try again.',
  'awsWeb.blocked.loginUiBuild':
    'The login screen could not be built for this environment. Remove any .env file from packages/ar-login-ui, run "pnpm install" in a terminal, then choose Try again.',
  'awsWeb.blocked.secretConflict':
    'A secret with the name this setup would create (<name>-db-input, <name>-console-origin-verify or <name>-login-ui-secret) already exists in Secrets Manager, but this setup did not write it, or it is scheduled for deletion. The setup stopped without reading, using or changing it. Check in the AWS console what the secret belongs to. If it is left from an earlier attempt with this environment name and nothing uses it, delete it and wait until the name is free (a secret scheduled for deletion keeps its name until its recovery window ends); otherwise start with a new environment name. Then choose Try again.',
  'awsWeb.blocked.packageBuildLocked':
    'Another setup run in this checkout is building the console or the login screen. Wait for it to end, then choose Try again.',
  'awsWeb.blocked.packageBuildLockStale':
    'An earlier setup run in this checkout ended while building the console or the login screen, and left its lock (.authrim/package-build.lock). Make sure no other setup is running in this checkout, remove that file, then choose Try again.',
  'awsWeb.blocked.dnsConflict':
    'A DNS record with a different value already exists for the console host. Remove or fix it, then choose Try again.',
  'awsWeb.blocked.cli': 'The AWS CLI was not found. Install it, then choose Try again.',
  'awsWeb.blocked.locked':
    'Another setup run is using this environment. Wait for it to end, then choose Try again.',
  'awsWeb.blocked.staleLock':
    'An earlier setup run ended without releasing its lock, and a request to AWS may still have been in progress. Check the stacks in the AWS console before trying again.',
  'awsWeb.blocked.cliHistory':
    'The AWS CLI profile records command history (cli_history = enabled), which would save secrets on this computer. Turn it off for this profile ("aws configure set cli_history disabled --profile <name>"), then choose Try again.',
  'awsWeb.blocked.interrupted': 'Stopped. Choose Try again to continue.',
  'awsWeb.blocked.zoneAmbiguous':
    'More than one public Route 53 zone matches the console host, so the right one cannot be chosen safely. Remove the duplicate zone, then choose Try again.',
  'awsWeb.blocked.processFailed':
    'The setup engine could not run. Check Node.js and the source folder.',
  'awsWeb.blocked.sourceMissing':
    'The setup engine was not found. Start the setup from the Authrim repository root.',
  'awsWeb.blocked.tenantNotReady':
    'The sign-in side of the environment did not become ready. The administrator console is not affected. Choose Try again; if it repeats, report the code below.',
  'awsWeb.blocked.addressMismatch':
    'The environment is built, but these public addresses do not answer as they should. The administrator console may still work. Choose Try again to check them again; if it repeats, report the addresses below.',

  'awsWeb.run.heading': 'Building on AWS',
  'awsWeb.log.title': 'Setup log',
  'awsWeb.stageState.todo': 'Not started',
  'awsWeb.stageState.running': 'Running',
  'awsWeb.stageState.waiting': 'Waiting',
  'awsWeb.stageState.done': 'Done',
  'awsWeb.stageState.failed': 'Failed',
  'awsWeb.stageState.stopped': 'Stopped',
  'awsWeb.stage.domain': 'Domain check',
  'awsWeb.stage.templates': 'Template bucket',
  'awsWeb.stage.bootstrap': 'Setup roles',
  'awsWeb.stage.foundation': 'Network and storage',
  'awsWeb.stage.access': 'Access rules',
  'awsWeb.stage.endpoint': 'Private endpoints',
  'awsWeb.stage.access-bind': 'Access rule binding',
  'awsWeb.stage.prepare': 'Program preparation',
  'awsWeb.stage.upload': 'Program upload',
  'awsWeb.stage.relay': 'Connection to external sign-in services',
  'awsWeb.stage.database': 'Database',
  'awsWeb.stage.initialize': 'Database initialization',
  'awsWeb.stage.restore': 'Initial data',
  'awsWeb.stage.verify': 'Database check',
  'awsWeb.stage.sp-prepare': 'SAML service provider',
  'awsWeb.stage.manifest': 'Deployment record',
  'awsWeb.stage.certificates': 'Certificates',
  'awsWeb.stage.runtime-bind': 'Runtime binding',
  'awsWeb.stage.workload': 'API',
  'awsWeb.stage.complete': 'API completion',
  'awsWeb.stage.console-bind': 'Console roles',
  'awsWeb.stage.console-package': 'Console package',
  'awsWeb.stage.console-upload': 'Console upload',
  'awsWeb.stage.console': 'Console',
  'awsWeb.stage.console-static': 'Console files',
  'awsWeb.stage.login-ui-bind': 'Login screen roles',
  'awsWeb.stage.login-ui-package': 'Login screen package',
  'awsWeb.stage.login-ui-upload': 'Login screen upload',
  'awsWeb.stage.login-ui': 'Login screen',
  'awsWeb.stage.login-ui-static': 'Login screen files',
  'awsWeb.stage.console-dns': 'Console DNS',
  'awsWeb.stage.console-ready': 'Console response check',
  'awsWeb.stage.edge': 'Host distributions',
  'awsWeb.stage.hosts-dns': 'Other hosts DNS',
  'awsWeb.stage.tenant-bootstrap': 'Sign-in preparation',
  'awsWeb.stage.tenant-enable': 'Sign-in activation',
  'awsWeb.stage.tenant-ready': 'Sign-in response check',
  'awsWeb.stage.address-check': 'Public address check',
  'awsWeb.summary.account': 'Account',
  'awsWeb.summary.region': 'Region',
  'awsWeb.summary.principal': 'Signed in as',
  'awsWeb.summary.name': 'Environment',
  'awsWeb.summary.stacks': 'CloudFormation stacks',
  'awsWeb.summary.stacksGeneric': 'For the roles, network, database, API and console',
  'awsWeb.summary.database': 'Database engine',
  'awsWeb.summary.capacity': 'Database size',
  'awsWeb.summary.capacityValue':
    '{{databaseClass}} ({{n}} requests at once; API rate {{rate}}/s, burst {{burst}}; console and login screen {{ui}} each)',
  'awsWeb.summary.console': 'Console',
  'awsWeb.summary.issuer': 'Issuer',
  'awsWeb.summary.login': 'Login screen',
  'awsWeb.summary.dns': 'Certificates and DNS',
  'awsWeb.summary.dns.automatic': 'Created automatically in the Route 53 zone {{zone}}',
  'awsWeb.summary.dns.auto': 'Records are created automatically in Route 53',
  'awsWeb.summary.dns.manual': 'You create the records yourself; they are shown in the next step',
  'awsWeb.summary.dns.unknown':
    'Decided in the next step: automatic when a Route 53 zone for the host is in this account, otherwise you create the records',
  'awsWeb.summary.layer': 'Web Adapter layer version',
  'awsWeb.summary.caPath': 'RDS CA bundle',
  'awsWeb.summary.caDigest': 'SHA-256 of the CA bundle',
  'awsWeb.summary.email': 'First administrator',
  'awsWeb.summary.writes': 'What the console can change',
  'awsWeb.admin.emailFixed':
    'A setup link was already issued for this address. AWS accepts only this address for the first administrator, so it cannot be changed here.',
  'awsWeb.admin.dnsPending':
    'The DNS record of {{host}} has not reached this computer yet, so the link would not open here. This can take up to about 15 minutes. The wizard keeps checking and issues the link as soon as the name resolves.',
  'awsWeb.admin.issueAnyway': 'Issue the link anyway',
  'awsWeb.admin.finishingTitle': 'Finishing the setup',
  'awsWeb.admin.keepOpen': 'Do not close this window yet',
  'awsWeb.admin.finishing':
    'The passkey is registered. The setup is now closing the link and enabling administrator access. This takes a few minutes; until then the console may answer with errors.',
  'awsWeb.blocked.adminPendingConflict':
    'The first administrator was already started with another e-mail address. Issue the link again with that address.',
  'awsWeb.blocked.adminClosed':
    'The first administrator has already registered a passkey, so no new setup link can be issued. Sign in to the console with that passkey.',
  'awsWeb.blocked.adminHasPasskey':
    'The administrator with this e-mail address already has a passkey. Sign in to the console with it.',
  'awsWeb.blocked.adminInactive':
    'The administrator account with this e-mail address is disabled, so no setup link can be issued for it.',
  'awsWeb.blocked.adminNotEnrolled':
    'No passkey is registered yet. Open the setup link and register one, or issue a new link.',
  'awsWeb.blocked.adminSetupState':
    'The database of this environment is not ready for the first administrator. Choose Try again to continue the build; if this repeats, report the code below.',
  'awsWeb.blocked.consoleNotReady':
    'The console is not ready yet, so the setup link would not open. Choose Try again to finish building it.',
  'awsWeb.blocked.notConfigured':
    'No saved settings were found for this environment on this computer. Start it again from the start screen.',
  'awsWeb.blocked.regionRequired':
    'The AWS CLI profile has no default Region. Enter the Region in the first step, then continue.',
  'awsWeb.blocked.runIncomplete':
    'The AWS resources are not complete yet. Choose Try again to continue the build.',
  'awsWeb.blocked.finalizeStarted':
    'Administrator access is already being enabled. Choose Try again to let it finish.',
  'awsWeb.blocked.certificate':
    'A certificate for the console host could not be requested or issued. Check the certificate in AWS Certificate Manager (and any CAA record of the domain), then choose Try again.',
  'awsWeb.blocked.unexpectedAws':
    'AWS returned an answer the setup did not expect, so it stopped without changing anything more. Check the stacks in the AWS console, then choose Try again.',
  'awsWeb.blocked.localState':
    'The setup files of this environment on this computer (.authrim/aws/<name>) are not as the setup left them. Do not edit them by hand; restore them, or start with a new environment name.',
  'awsWeb.blocked.internal':
    'The setup engine refused the request because of an internal error. Update the source and try again; if it repeats, report the code below.',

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
  'awsGuided.q.issuerHost':
    'Issuerのホスト名: アプリがサインインに使うアドレス（Enterでコンソールと同じホスト）',
  'awsGuided.q.loginHost': 'ログイン画面のホスト名（EnterでIssuerと同じホスト）',
  'awsGuided.hosts.permanent':
    'ホストの選択はこの環境では変えられません。セットアップのあとでホストを変更することはできません。',
  'awsGuided.hosts.drTwin':
    'この環境の災害対策用の環境（DRツイン）も、同じホストを使う必要があります。',
  'awsGuided.q.database': 'データベースの種類',
  'awsGuided.q.email': '最初の管理者のメールアドレス',
  'awsGuided.database.rds': 'RDS PostgreSQL（標準）',
  'awsGuided.database.aurora': 'Aurora PostgreSQL Serverless v2',
  'awsGuided.q.databaseClass': 'データベースのサイズ',
  'awsGuided.databaseClass.option': '{{databaseClass}}: 同時に{{n}}件のリクエストを処理',
  'awsGuided.databaseClass.default': '{{databaseClass}}（標準）: 同時に{{n}}件のリクエストを処理',
  'awsGuided.summary.capacity':
    'データベースのサイズ: {{databaseClass}}（同時{{n}}件、APIは毎秒{{rate}}件・瞬間最大{{burst}}件、コンソールとログイン画面は各{{ui}}）',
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
  'awsGuided.step.tenant': 'サインイン側の準備',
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
  'awsGuided.domain.certsIssued': '証明書が発行されました。',
  'awsGuided.domain.hostRecord':
    'コンソールの配信先ができました。{{host}} がそこへ向かうよう、次のレコードを作ってください。',
  'awsGuided.domain.hostRecords':
    '配信先ができました。各ホストがそれぞれの配信先へ向かうよう、次のレコードを作ってください。',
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
  'awsGuided.summary.issuer': 'Issuer: {{url}}',
  'awsGuided.summary.login': 'ログイン画面: {{url}}',
  'awsGuided.tenant.running': 'サインイン側を準備して有効にしています...',
  'awsGuided.tenant.done': 'サインイン側の準備ができました。',
  'awsGuided.summary.dnsAuto': 'DNS: Route 53にレコードを自動で作ります',
  'awsGuided.summary.dnsManual': 'DNS: DNSレコードはあなたが作ります。次の手順で内容を示します',
  'awsGuided.summary.dnsAutomatic':
    '証明書とDNSレコードは、Route 53のゾーン {{zone}} に自動で作ります',
  'awsGuided.summary.identities':
    'AWSの権限を2つ使います。いまログインしているAWSの利用者がロールを作り、そのあとは、その利用者が引き受ける別の運用ロールが残りを行います。',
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
  'awsGuided.final.writes.clients':
    '設定の変更、管理者の管理、テナント情報の編集、アプリケーションの追加・編集・削除とシークレットの再発行',
  'awsGuided.final.writes.directory':
    '設定の変更、管理者の管理、テナント情報の編集、アプリケーションの編集とシークレットの再発行（追加と削除はできません）',
  'awsGuided.final.writes.administration': '設定の変更と管理者の管理',
  'awsGuided.final.writes.settings': '設定の変更のみ',
  'awsGuided.final.writes.none': 'なし（閲覧のみ）',
  'awsGuided.final.writes.users':
    '設定の変更、管理者の管理、テナント情報の編集、アプリケーションの追加・編集・削除とシークレットの再発行、ユーザーの追加・編集・停止・ロック・再開・削除',
  'awsGuided.final.writes.tenants':
    '設定の変更、管理者の管理、テナントの作成・編集・切り替え、アプリケーションの追加・編集・削除とシークレットの再発行、ユーザーの追加・編集・停止・ロック・再開・削除',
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
    '保存した計画が、今の設定またはソースと合いません。前と同じ答えと同じソースで実行するか、新しい環境名にしてください。変えたのが、セットアップのスクリプトか、まだ配備していないテンプレートの修正だけなら、「node packages/ar-runtime-aws/scripts/setup-guided.mjs adopt-source --name <環境名>」を実行してから、同じコマンドを実行してください。',
  'awsGuided.blocked.adoptionRefused':
    'このソースの変更は、この環境には取り込めません。セットアップのスクリプトと、まだ配備していないテンプレート以外にも差があります（差のある場所は、応答に並んでいます）。そのファイルを元に戻すか、新しい環境名で始めてください。',
  'awsGuided.blocked.consoleBuild':
    'コンソールがビルドされていません。「pnpm --filter @authrim/ar-admin-console run build:node」を実行してから、同じコマンドを実行してください。',
  'awsGuided.blocked.loginUiBuild':
    'この環境用のログイン画面をビルドできませんでした。packages/ar-login-ui に .env ファイルがあれば取り除き、「pnpm install」を実行してから、同じコマンドを実行してください。',
  'awsGuided.blocked.secretConflict':
    'このセットアップが作るはずの名前（<環境名>-db-input、<環境名>-console-origin-verify、<環境名>-login-ui-secret）のシークレットがSecrets Managerにすでにありますが、このセットアップが書いたものではないか、削除が予定されています。セットアップは読まず、使わず、変えずに止めました。AWSのコンソールで、そのシークレットが何に使われているかを確かめてください。同じ環境名で以前に試したときの残りで、何にも使われていなければ、削除して名前が空くのを待ってください（削除が予定されたシークレットは、復旧期間が終わるまで名前を使い続けます）。そうでなければ、新しい環境名で始めてください。そのあと、同じコマンドを実行してください。',
  'awsGuided.blocked.packageBuildLocked':
    'このチェックアウトで別のセットアップがコンソールかログイン画面をビルドしています。終わるのを待ってから、同じコマンドを実行してください。',
  'awsGuided.blocked.packageBuildLockStale':
    'このチェックアウトで以前のセットアップが、コンソールかログイン画面のビルド中に終わり、ロック（.authrim/package-build.lock）を残しました。このチェックアウトでほかのセットアップが動いていないことを確かめ、そのファイルを消してから、同じコマンドを実行してください。',
  'awsGuided.blocked.dnsConflict':
    'コンソールのホスト名に、値の違うDNSレコードがすでにあります。消すか直してから、同じコマンドを実行してください。',
  'awsGuided.blocked.cli': 'AWS CLIが見つかりません。入れてから、同じコマンドを実行してください。',
  'awsGuided.blocked.answers':
    'この環境名は、別の答えで設定済みです。前と同じ答えにするか、新しい名前にしてください。',
  'awsGuided.blocked.principalUnsupported':
    'このAWSプロファイルは、アカウントのルートユーザーかフェデレーションユーザーとしてサインインしています。これはセットアップに使えません。IAMユーザーかIAMロールのプロファイルを使ってください。',
  'awsGuided.blocked.principalChanged':
    'AWSプロファイルのサインイン先が、確認したIAMユーザーやロールとは別のものに変わっています。何も作成していません。プロファイルを確かめてから、もう一度始めて新しい内容を確認してください。',
  'awsGuided.blocked.accountChanged':
    'AWSプロファイルのサインイン先が、確認したアカウントと別のアカウントに変わっています。何も作成していません。プロファイルを確かめてから、もう一度始めて新しい内容を確認してください。',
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
  'awsGuided.blocked.usersNewEnvironment':
    'ユーザーの管理（追加・編集・停止・ロック・再開・削除）は、このバージョンのセットアップで作った環境でだけ有効にできます。この環境はそれより前に作られたため、使うには新しい環境を作ってください。',
  'awsGuided.blocked.writesDowngrade':
    'この環境はユーザーの管理（追加・編集・停止・ロック・再開・削除）ができる状態で仕上げ済みのため、あとから範囲を狭められません。--writes users を付けて同じコマンドを実行してください。',
  'awsGuided.blocked.hostLayout':
    'このホストの組み合わせには対応していません。1つの環境が扱えるテナントは1つだけです。別のホストで新しい環境を作ってください。',
  'awsGuided.blocked.predatesOidc':
    'この環境は、Issuerやログインのホストがなかったころのセットアップで作られました。更新はできないため、新しい環境を作ってください。',
  'awsGuided.blocked.predatesTemplateStore':
    'この環境は、CloudFormationのテンプレートをバケットに置く前のセットアップで作られました。続きの実行も更新もできないため、新しい環境を作ってください。',
  'awsGuided.blocked.predatesEgressRelay':
    'この環境は、Googleなどの外部サインインサービスへ接続する機能ができる前のセットアップで作られました。続きの実行も更新もできないため、新しい環境を作ってください。',
  'awsGuided.blocked.tenantNotReady':
    '環境のサインイン側の準備ができませんでした（コード {{code}}）。管理コンソールには影響ありません。同じコマンドをもう一度実行してください。繰り返す場合はこのコードを報告してください。',
  'awsGuided.blocked.addressMismatch':
    '環境は作成できましたが、次の公開アドレスが想定どおりに応答しません。管理コンソールは使える場合があります。同じコマンドを実行すると、もう一度確認します。繰り返す場合は下のアドレスを報告してください。',
  'awsGuided.address.served': '{{url}}: 表示できるはずですが、{{status}} が返りました',
  'awsGuided.address.refused': '{{url}}: 提供していないはず（404）ですが、{{status}} が返りました',
  'awsGuided.address.waiting': '{{url}}: まだ準備ができておらず、最後まで {{status}} が返りました',
  'awsGuided.address.noAnswer': '{{url}}: まだ準備ができておらず、最後まで応答がありませんでした',
  'awsGuided.blocked.generic': 'セットアップがコード {{code}} で止まりました。',
  'awsGuided.sourceMissing':
    'セットアップの処理が見つかりません。Authrimのリポジトリ直下で実行するか、--source で場所を指定してください。',

  'awsGuided.phase.domain': 'ドメインを確認中',
  'awsGuided.phase.templates': 'テンプレート用のバケットを作り、テンプレートをアップロード中',
  'awsGuided.phase.bootstrap': 'セットアップ用のロールを作成中',
  'awsGuided.phase.foundation': 'ネットワークと保管先を作成中',
  'awsGuided.phase.access': 'アクセスの規則を作成中',
  'awsGuided.phase.endpoint': '内部の接続口を作成中',
  'awsGuided.phase.access-bind': 'アクセスの規則を結び付け中',
  'awsGuided.phase.prepare': 'プログラムを準備中',
  'awsGuided.phase.upload': 'プログラムをアップロード中',
  'awsGuided.phase.relay': '外部サインインサービスへの接続を準備中',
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
  'awsGuided.phase.login-ui-bind': 'ログイン画面のロールを作成中',
  'awsGuided.phase.login-ui-package': 'ログイン画面のパッケージを確認中',
  'awsGuided.phase.login-ui-upload': 'ログイン画面をアップロード中',
  'awsGuided.phase.login-ui': 'ログイン画面を作成中',
  'awsGuided.phase.login-ui-static': 'ログイン画面のファイルを公開中',
  'awsGuided.phase.console-dns': 'コンソールのDNSを設定中',
  'awsGuided.phase.console-ready': 'コンソールの応答を待機中',
  'awsGuided.phase.edge': '公開ホストの配信を作成中',
  'awsGuided.phase.hosts-dns': 'ほかのホストのDNSを設定中',
  'awsGuided.phase.tenant-bootstrap': 'サインイン側を準備中',
  'awsGuided.phase.tenant-enable': 'サインイン側を有効化中',
  'awsGuided.phase.tenant-ready': 'サインイン側の応答を待機中',
  'awsGuided.phase.address-check': '公開アドレスを確認中',

  'awsWeb.platformDescription': 'AWSアカウントに、新しいAuthrim環境を作ります。',
  'awsWeb.stepKicker': 'AWSセットアップ — ステップ',
  'awsWeb.step.1.label': '準備',
  'awsWeb.step.1.title': 'AWSの準備',
  'awsWeb.step.1.aside':
    '環境を作るのに使うAWS CLIのプロファイルを確認します。この手順では何も作りません。',
  'awsWeb.step.2.label': '開始',
  'awsWeb.step.2.title': '新しい環境か、途中の環境か',
  'awsWeb.step.2.aside':
    '新しい環境を作るか、このコンピューターで途中まで進んだ環境の続きをするかを選びます。',
  'awsWeb.step.3.label': '基本設定',
  'awsWeb.step.3.title': '環境名とリージョン',
  'awsWeb.step.3.aside':
    '環境名は、この環境で作るAWSのリソース名の先頭に付きます。あとから変えられません。',
  'awsWeb.step.4.label': 'ドメイン',
  'awsWeb.step.4.title': 'ホスト名',
  'awsWeb.step.4.aside':
    '管理コンソール、Issuer、ログイン画面はこれらのホスト名で公開します。このアカウントにRoute 53のゾーンがあれば、証明書とDNSレコードは自動で作ります。',
  'awsWeb.step.5.label': 'DB',
  'awsWeb.step.5.title': 'データベースの種類',
  'awsWeb.step.5.aside': '環境で使うPostgreSQLの種類を選びます。',
  'awsWeb.step.6.label': '管理者',
  'awsWeb.step.6.title': '最初の管理者',
  'awsWeb.step.6.aside':
    '構築が終わると、一度だけ使えるリンクをこの画面に表示します。この人がリンクを開き、パスキーを登録します。',
  'awsWeb.step.7.label': '確認',
  'awsWeb.step.7.title': '内容の確認と構築',
  'awsWeb.step.7.aside': 'この画面で確定するまで、AWSには何も作りません。',
  'awsWeb.step.8.label': '構築',
  'awsWeb.step.8.title': 'AWSのリソースを作成中',
  'awsWeb.step.8.aside':
    '終わるまで40分ほどかかります。このタブを閉じても止まりません。セットアップの画面を開き直すと、続きを確認できます。',
  'awsWeb.step.9.label': '完了',
  'awsWeb.step.9.title': '最初の管理者と仕上げ',
  'awsWeb.step.9.aside':
    '一度だけ使えるリンクを発行してパスキーを登録すると、セットアップが管理者の操作を有効にします。',

  'awsWeb.prereq.profileHelp':
    'このコンピューターでログイン済みのプロファイルを使います。パスワード・アクセスキー・MFAコードをこの画面に入力することはありません。',
  'awsWeb.prereq.check': 'プロファイルを確認する',
  'awsWeb.signIn.title': 'ターミナルでAWSにログインしてください',
  'awsWeb.signIn.body':
    'このプロファイルで、AWSへのログインをやり直す必要があります。ターミナルで次のコマンドを実行してから「もう一度試す」を選んでください。この画面には何も入力しません。',
  'awsWeb.start.newTitle': '新しい環境',
  'awsWeb.start.newDesc': 'このAWSアカウントに、新しいAuthrim環境を作ります。',
  'awsWeb.start.resumeTitle': '途中の環境',
  'awsWeb.start.resumeDesc':
    'セットアップが途中で止まった環境の続きを、このコンピューターに保存された記録から進めます。',
  'awsWeb.start.read': '記録を読み込む',
  'awsWeb.start.notFound': '「{{name}}」の記録は、このコンピューターに見つかりません。',
  'awsWeb.basic.exists':
    '環境「{{name}}」には、途中までの記録があります。開始の画面から続きを進めるか、別の名前にしてください。',
  'awsWeb.start.differs':
    '環境「{{name}}」は、この確認内容とは別の設定ですでに作られています。何も変更していません。開始の画面の「途中の環境」から開くと、保存されている設定を確かめて続きを進められます。別の名前にすることもできます。',
  'awsWeb.review.inputsLost':
    'このページでは新しい環境の入力内容が分からなくなりました。もう一度入力してから、内容を確認して確定してください。',
  'awsWeb.prereq.profile': '構築に使うAWS CLIのプロファイル',
  'awsWeb.prereq.customProfile': 'ほかのプロファイル名を入力...',
  'awsWeb.prereq.customProfileLabel': 'プロファイル名',
  'awsWeb.blocked.generic': 'セットアップが止まりました。',
  'awsWeb.domain.check': 'Route 53のゾーンを探す',
  'awsWeb.domain.checkFirst': '先に、このホスト名のRoute 53のゾーンを探してください。',
  'awsWeb.email.help':
    '管理者アカウントのメールアドレスです。セットアップがメールを送ることはなく、リンクはこの画面に表示します。',
  'awsWeb.review.loading': '内容をまとめています（RDS CA証明書を一度だけダウンロードします）...',
  'awsWeb.review.confirm': 'これらを作る',
  'awsWeb.review.confirmRequired': '作るものを確認して確定してから、構築を続けてください。',
  'awsWeb.phase.ca': 'RDS CA証明書を確認しています...',
  'awsWeb.phase.awaitingAdmin': 'AWSのリソースとコンソールができました。',
  'awsWeb.phase.tenant': 'サインイン側を準備して有効にしています...',
  'awsWeb.hosts.title': '続ける前に',
  'awsWeb.hosts.help':
    'コンソール、Issuer（アプリがサインインに使うアドレス）、ログイン画面は、1つのホストを共有することも、それぞれ別のホストにすることもできます。',
  'awsWeb.hosts.issuer': 'Issuer',
  'awsWeb.hosts.login': 'ログイン画面',
  'awsWeb.hosts.sameAsConsole': '空欄ならコンソールと同じホストを使います。',
  'awsWeb.hosts.sameAsIssuer': '空欄ならIssuerと同じホストを使います。',
  'awsWeb.stop': '止める',
  'awsWeb.stopping':
    '止めています。AWSへの要求で処理中のものは、終わるまで待ちます。すぐに終わらせる必要があるときだけ、もう一度「止める」を選んでください。その場合、AWSの変更が途中のまま残ることがあります。',
  'awsWeb.stopped': '止まりました。「もう一度試す」を選ぶと、止まったところから続けます。',
  'awsWeb.code': 'コード: {{code}}',
  'awsWeb.next': '次へ',
  'awsWeb.admin.issue': 'セットアップ用リンクを発行する',
  'awsWeb.admin.linkLabel': 'セットアップ用リンク',
  'awsWeb.error.request':
    '要求が完了しませんでした。セットアップのサーバーが動いているかを確かめてから、もう一度試してください。',
  'awsWeb.error.running':
    'このセットアップのサーバーで、別のAWSセットアップの処理が動いています。終わるまで待ってください。',
  'awsWeb.error.input': '印の付いた値を確かめてください。',
  'awsWeb.review.required':
    '確認のあとで内容が変わりました。もう一度内容を確かめてから確定してください。',
  'awsWeb.error.shuttingDown':
    'セットアップのサーバーが停止中です。起動し直してから続けてください。',
  'awsWeb.failed.buildRuntime':
    'セットアップに必要なパッケージのビルドに失敗しました。ターミナルで「pnpm -w exec turbo run build --filter=@authrim/ar-runtime-aws^...」を実行して原因を確かめてから、「もう一度試す」を選んでください。',
  'awsWeb.failed.buildConsole':
    'コンソールのビルドに失敗しました。ターミナルで「pnpm --filter @authrim/ar-admin-console run build:node」を実行して原因を確かめてから、「もう一度試す」を選んでください。',
  'awsWeb.failed.generic':
    'セットアップが思わぬところで止まりました。「もう一度試す」を選ぶと続けます。',
  'awsWeb.ca.failed.network':
    '{{region}} のRDS CA証明書をダウンロードできませんでした。ネットワークとリージョンを確かめてから、もう一度試してください。',
  'awsWeb.ca.failed.redirect':
    'RDS CA証明書のダウンロードが別の場所へ転送されたため、受け付けませんでした。',
  'awsWeb.ca.failed.status':
    'RDS CA証明書の取得で、AWSが {{status}} を返しました。リージョンを確かめてください。',
  'awsWeb.ca.failed.size': 'ダウンロードしたCA証明書が1 MiBを超えるため、受け付けませんでした。',
  'awsWeb.ca.failed.format':
    'ダウンロードしたファイルがPEM形式の証明書ではないため、受け付けませんでした。',
  'awsWeb.ca.failed.existing':
    '保存済みのファイル {{path}} がPEM形式の証明書ではありません。消すと、もう一度ダウンロードします。',
  'awsWeb.blocked.login':
    'AWS CLIにログインしていないか、期限が切れました。ターミナルでログインし直してから、「もう一度試す」を選んでください。',
  'awsWeb.blocked.timeout':
    'AWSの処理を待つ時間（2時間）を超えました。AWSの画面で状況を確かめてから、「もう一度試す」を選んでください。',
  'awsWeb.blocked.consoleBuild':
    'コンソールがビルドされていません。ターミナルで「pnpm --filter @authrim/ar-admin-console run build:node」を実行してから、「もう一度試す」を選んでください。',
  'awsWeb.blocked.loginUiBuild':
    'この環境用のログイン画面をビルドできませんでした。packages/ar-login-ui に .env ファイルがあれば取り除き、ターミナルで「pnpm install」を実行してから、「もう一度試す」を選んでください。',
  'awsWeb.blocked.secretConflict':
    'このセットアップが作るはずの名前（<環境名>-db-input、<環境名>-console-origin-verify、<環境名>-login-ui-secret）のシークレットがSecrets Managerにすでにありますが、このセットアップが書いたものではないか、削除が予定されています。セットアップは読まず、使わず、変えずに止めました。AWSのコンソールで、そのシークレットが何に使われているかを確かめてください。同じ環境名で以前に試したときの残りで、何にも使われていなければ、削除して名前が空くのを待ってください（削除が予定されたシークレットは、復旧期間が終わるまで名前を使い続けます）。そうでなければ、新しい環境名で始めてください。そのあと、「もう一度試す」を選んでください。',
  'awsWeb.blocked.packageBuildLocked':
    'このチェックアウトで別のセットアップがコンソールかログイン画面をビルドしています。終わるのを待ってから、「もう一度試す」を選んでください。',
  'awsWeb.blocked.packageBuildLockStale':
    'このチェックアウトで以前のセットアップが、コンソールかログイン画面のビルド中に終わり、ロック（.authrim/package-build.lock）を残しました。このチェックアウトでほかのセットアップが動いていないことを確かめ、そのファイルを消してから、「もう一度試す」を選んでください。',
  'awsWeb.blocked.dnsConflict':
    'コンソールのホスト名に、値の違うDNSレコードがすでにあります。消すか直してから、「もう一度試す」を選んでください。',
  'awsWeb.blocked.cli': 'AWS CLIが見つかりません。入れてから、「もう一度試す」を選んでください。',
  'awsWeb.blocked.locked':
    '別のセットアップがこの環境を使っています。終わるのを待ってから、「もう一度試す」を選んでください。',
  'awsWeb.blocked.staleLock':
    '前回のセットアップがロックを残したまま終わりました。AWSへの要求が途中だった可能性があります。AWSのコンソールでスタックの状態を確かめてから、もう一度試してください。',
  'awsWeb.blocked.cliHistory':
    'AWS CLIのプロファイルでコマンド履歴の記録が有効です(cli_history = enabled)。このままでは秘密の値がこのコンピューターに保存されます。このプロファイルで無効にしてから(「aws configure set cli_history disabled --profile <名前>」)、「もう一度試す」を選んでください。',
  'awsWeb.blocked.interrupted': '中断しました。「もう一度試す」を選ぶと続けます。',
  'awsWeb.blocked.zoneAmbiguous':
    'コンソールのホスト名に合うRoute 53の公開ゾーンが複数あり、安全に選べません。重複したゾーンを消してから、「もう一度試す」を選んでください。',
  'awsWeb.blocked.processFailed':
    'セットアップの処理を実行できませんでした。Node.jsとソースの場所を確かめてください。',
  'awsWeb.blocked.sourceMissing':
    'セットアップの処理が見つかりません。Authrimのリポジトリ直下からセットアップを始めてください。',
  'awsWeb.blocked.tenantNotReady':
    '環境のサインイン側の準備ができませんでした。管理コンソールには影響ありません。「もう一度試す」を選んでください。繰り返す場合は下のコードを報告してください。',
  'awsWeb.blocked.addressMismatch':
    '環境は作成できましたが、次の公開アドレスが想定どおりに応答しません。管理コンソールは使える場合があります。「もう一度試す」を選ぶと、もう一度確認します。繰り返す場合は下のアドレスを報告してください。',

  'awsWeb.run.heading': 'リソースを作成中',
  'awsWeb.log.title': 'セットアップのログ',
  'awsWeb.stageState.todo': '未実行',
  'awsWeb.stageState.running': '実行中',
  'awsWeb.stageState.waiting': '待機中',
  'awsWeb.stageState.done': '終了',
  'awsWeb.stageState.failed': '失敗',
  'awsWeb.stageState.stopped': '停止',
  'awsWeb.stage.domain': 'ドメインの確認',
  'awsWeb.stage.templates': 'テンプレート用のバケット',
  'awsWeb.stage.bootstrap': 'セットアップ用のロール',
  'awsWeb.stage.foundation': 'ネットワークと保管先',
  'awsWeb.stage.access': 'アクセスの規則',
  'awsWeb.stage.endpoint': '内部の接続口',
  'awsWeb.stage.access-bind': 'アクセスの規則の結び付け',
  'awsWeb.stage.prepare': 'プログラムの準備',
  'awsWeb.stage.upload': 'プログラムのアップロード',
  'awsWeb.stage.relay': '外部サインインサービスへの接続',
  'awsWeb.stage.database': 'データベース',
  'awsWeb.stage.initialize': 'データベースの初期化',
  'awsWeb.stage.restore': '初期データ',
  'awsWeb.stage.verify': 'データベースの検証',
  'awsWeb.stage.sp-prepare': 'SAMLの接続先',
  'awsWeb.stage.manifest': '構成の記録',
  'awsWeb.stage.certificates': '証明書',
  'awsWeb.stage.runtime-bind': '実行環境の結び付け',
  'awsWeb.stage.workload': 'API',
  'awsWeb.stage.complete': 'APIの仕上げ',
  'awsWeb.stage.console-bind': 'コンソール用のロール',
  'awsWeb.stage.console-package': 'コンソールのパッケージ',
  'awsWeb.stage.console-upload': 'コンソールのアップロード',
  'awsWeb.stage.console': 'コンソール',
  'awsWeb.stage.console-static': 'コンソールのファイル',
  'awsWeb.stage.login-ui-bind': 'ログイン画面のロール',
  'awsWeb.stage.login-ui-package': 'ログイン画面のパッケージ',
  'awsWeb.stage.login-ui-upload': 'ログイン画面のアップロード',
  'awsWeb.stage.login-ui': 'ログイン画面',
  'awsWeb.stage.login-ui-static': 'ログイン画面のファイル',
  'awsWeb.stage.console-dns': 'コンソールのDNS',
  'awsWeb.stage.console-ready': 'コンソールの応答確認',
  'awsWeb.stage.edge': 'ホストの配信',
  'awsWeb.stage.hosts-dns': 'ほかのホストのDNS',
  'awsWeb.stage.tenant-bootstrap': 'サインインの準備',
  'awsWeb.stage.tenant-enable': 'サインインの有効化',
  'awsWeb.stage.tenant-ready': 'サインインの応答確認',
  'awsWeb.stage.address-check': '公開アドレスの確認',
  'awsWeb.summary.account': 'アカウント',
  'awsWeb.summary.region': 'リージョン',
  'awsWeb.summary.principal': 'ログイン中',
  'awsWeb.summary.name': '環境名',
  'awsWeb.summary.stacks': 'CloudFormationのスタック',
  'awsWeb.summary.stacksGeneric': 'ロール・ネットワーク・データベース・API・コンソール用',
  'awsWeb.summary.database': 'データベース',
  'awsWeb.summary.capacity': 'データベースのサイズ',
  'awsWeb.summary.capacityValue':
    '{{databaseClass}}（同時{{n}}件、APIは毎秒{{rate}}件・瞬間最大{{burst}}件、コンソールとログイン画面は各{{ui}}）',
  'awsWeb.summary.console': 'コンソール',
  'awsWeb.summary.issuer': 'Issuer',
  'awsWeb.summary.login': 'ログイン画面',
  'awsWeb.summary.dns': '証明書とDNS',
  'awsWeb.summary.dns.automatic': 'Route 53のゾーン {{zone}} に自動で作ります',
  'awsWeb.summary.dns.auto': 'Route 53にレコードを自動で作ります',
  'awsWeb.summary.dns.manual': 'レコードはあなたが作ります。内容は次の手順で示します',
  'awsWeb.summary.dns.unknown':
    '次の手順で決まります。ホストのRoute 53のゾーンがこのアカウントにあれば自動、なければレコードをあなたが作ります',
  'awsWeb.summary.layer': 'Web Adapterレイヤーのバージョン',
  'awsWeb.summary.caPath': 'RDS CA証明書',
  'awsWeb.summary.caDigest': 'CA証明書のSHA-256',
  'awsWeb.summary.email': '最初の管理者',
  'awsWeb.summary.writes': 'コンソールで変更できること',
  'awsWeb.admin.emailFixed':
    'このアドレスでセットアップ用リンクを発行済みです。最初の管理者としてAWSが受け付けるのはこのアドレスだけなので、ここでは変更できません。',
  'awsWeb.admin.dnsPending':
    '{{host}} のDNSレコードが、まだこのコンピューターに届いていません。今リンクを開いても表示されません。届くまで最大15分ほどかかることがあります。このまま確認を続け、名前が引けるようになったらリンクを発行します。',
  'awsWeb.admin.issueAnyway': 'このままリンクを発行する',
  'awsWeb.admin.finishingTitle': 'セットアップの仕上げ中',
  'awsWeb.admin.keepOpen': 'この画面は、まだ閉じないでください',
  'awsWeb.admin.finishing':
    'パスキーが登録されました。いま、セットアップ用リンクを閉じて管理者の操作を有効にしています。数分かかり、その間はコンソールがエラーを返すことがあります。',
  'awsWeb.blocked.adminPendingConflict':
    '最初の管理者の登録は、別のメールアドレスですでに始まっています。そのアドレスでリンクを発行し直してください。',
  'awsWeb.blocked.adminClosed':
    '最初の管理者はすでにパスキーを登録しているので、新しいセットアップ用リンクは発行できません。そのパスキーでコンソールにログインしてください。',
  'awsWeb.blocked.adminHasPasskey':
    'このメールアドレスの管理者は、すでにパスキーを持っています。そのパスキーでコンソールにログインしてください。',
  'awsWeb.blocked.adminInactive':
    'このメールアドレスの管理者アカウントは無効になっているため、セットアップ用リンクを発行できません。',
  'awsWeb.blocked.adminNotEnrolled':
    'パスキーがまだ登録されていません。セットアップ用リンクを開いて登録するか、新しいリンクを発行してください。',
  'awsWeb.blocked.adminSetupState':
    'この環境のデータベースが、最初の管理者を登録できる状態になっていません。「もう一度試す」で構築を続けてください。繰り返すときは、下のコードを添えて報告してください。',
  'awsWeb.blocked.consoleNotReady':
    'コンソールの準備がまだ終わっていないため、セットアップ用リンクを開けません。「もう一度試す」で構築を最後まで進めてください。',
  'awsWeb.blocked.notConfigured':
    'この環境の保存済みの設定が、このコンピューターに見つかりません。開始の画面からやり直してください。',
  'awsWeb.blocked.regionRequired':
    'AWS CLIのプロファイルにリージョンの設定がありません。最初の手順でリージョンを入力してから続けてください。',
  'awsWeb.blocked.runIncomplete':
    'AWSのリソースがまだ揃っていません。「もう一度試す」で構築を続けてください。',
  'awsWeb.blocked.finalizeStarted':
    '管理者の操作を有効にする処理が、すでに始まっています。「もう一度試す」で最後まで進めてください。',
  'awsWeb.blocked.certificate':
    'コンソールのホスト名の証明書を申請または発行できませんでした。AWS Certificate Managerで証明書の状態（とドメインのCAAレコード）を確かめてから、「もう一度試す」を選んでください。',
  'awsWeb.blocked.unexpectedAws':
    'AWSから想定外の応答があったため、これ以上は何も変えずに止めました。AWSのコンソールでスタックの状態を確かめてから、「もう一度試す」を選んでください。',
  'awsWeb.blocked.localState':
    'このコンピューターにあるこの環境のセットアップ用ファイル（.authrim/aws/<環境名>）が、セットアップが残した状態と違います。手で編集せずに元に戻すか、新しい環境名で始めてください。',
  'awsWeb.blocked.internal':
    'セットアップの処理が内部のエラーで要求を断りました。ソースを更新してから、もう一度試してください。繰り返すときは、下のコードを添えて報告してください。',

  'menu.aws': 'AWSのセットアップ',
  'menu.awsDesc': 'AWSにAuthrimを作る案内つきのセットアップ',
};

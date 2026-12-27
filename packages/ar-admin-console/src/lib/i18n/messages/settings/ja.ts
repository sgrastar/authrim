/**
 * Settings pages: the console's words for Settings API settings (`set.k.<key>`), their pages
 * and sections, and the shared settings-page wording. Spread into `../ja.ts`.
 */
export const jaSettings = {
	'set.page.team': '管理者ユーザー',
	'set.page.general': '全般',
	'set.section.environmentBanner': '環境バナー',
	'set.section.environmentBanner.desc':
		'ログイン画面と管理コンソールの上部に、この環境についての案内を表示します。全テナントに適用されます。変更できるのはプラットフォーム管理者だけです。',
	'set.k.environment_banner.enabled': '環境バナーを表示する',
	'set.k.environment_banner.enabled.desc':
		'ログイン画面と管理コンソールの上部に、この環境についての案内を表示します。',
	'set.k.environment_banner.text': 'バナーの文言',
	'set.k.environment_banner.text.desc':
		'バナーに表示する文章です。200 文字までのテキストで、HTML は使えません（例: ステージング環境です。）。言語ごとの文言がない言語では、これを表示します。',
	'set.k.environment_banner.text_localizations': '言語ごとの文言',
	'set.k.environment_banner.text_localizations.desc':
		'言語ごとの文言を JSON テキストで指定します（例: {"ja": "ステージング環境です。", "en": "This is the staging environment."}）。16 言語まで、各 200 文字までで、必須の言語はありません。',
	'set.k.environment_banner.noindex': '検索エンジンに載せない（ログイン画面）',
	'set.k.environment_banner.noindex.desc':
		'オンにすると、ログイン画面が検索エンジンに載らないようにします。バナーを表示するかどうかとは関係なく働きます。',
	'set.section.loginEntryPlatform': 'テナント自身のアドレスを開いたとき',
	'set.section.loginEntryPlatform.desc':
		'テナント自身のアドレスを開いた人に、最初にテナントを探す画面を見せるかどうかです。全テナントに適用されます。変更できるのはプラットフォーム管理者だけです。',
	'set.k.login-entry.mode': 'ログイン画面の入口',
	'set.k.login-entry.mode.desc':
		'「テナントのアドレスだけ」にすると、テナント探しをやめます。あとから作ったテナントも含め、どのテナントのアドレスでも、そのテナントのログイン画面がそのまま開きます。共通のログインアドレスには、テナント探しの画面が残ります。変更は数分以内にログイン画面へ届きます。',
	'set.k.login-entry.mode.tenant_only': 'テナントのアドレスだけ',
	'set.k.login-entry.mode.discovery_optional': 'テナント探しを使えるようにする',
	'set.k.login-entry.mode.discovery_required': 'テナント探しを必須にする',
	'set.k.login-entry.require_common_discovery_before_login': '先にテナントを探させる',
	'set.k.login-entry.require_common_discovery_before_login.desc':
		'オンにすると、テナントのログイン画面を開いた人を、先に共通のテナント探しの画面へ送ります。入口が「テナントのアドレスだけ」のときは働きません。',
	'set.k.login-entry.redirect_tenant_discover_to_common_entry':
		'テナント探しの画面を共通のものにする',
	'set.k.login-entry.redirect_tenant_discover_to_common_entry.desc':
		'オンにすると、テナント自身のアドレスで開いたテナント探しの画面を、共通のログインアドレスへ移します。入口が「テナントのアドレスだけ」のときは働きません。',
	'set.section.tenantFinding': 'テナントの探し方',
	'set.section.tenantFinding.desc':
		'共通の入口に来た人がテナントを探す方法と、候補が 1 つ・複数のときの振る舞いです。全テナントに適用され、変更できるのはプラットフォーム管理者だけです。',
	'set.section.tenantFinding.advanced':
		'共通のログインアドレスの扱い、テナントが 1 つのときの省略、メールでの判定方式',
	'set.section.discoveryScreen': 'テナント探しの画面',
	'set.section.discoveryScreen.desc':
		'共通の入口のテナント探しの画面の見た目と文言です。空欄の項目はログイン画面の値か既定の文言を使います。',
	'set.section.discoveryScreen.advanced': '見出しの上の短い文、ブラウザのタブに出る題名',
	'set.k.login-entry.discovery_methods': 'テナントの探し方',
	'set.k.login-entry.discovery_methods.desc':
		'テナント探しの画面で人が使える方法です。少なくとも 1 つは必要です。',
	'set.k.login-entry.selection_policy': '候補が見つかったときの振る舞い',
	'set.k.login-entry.selection_policy.desc':
		'メールアドレスなどからテナントの候補が見つかったあと、そのまま進めるか、人に選ばせるかです。',
	'set.k.login-entry.selection_policy.auto_if_single': '1 つならそのまま進む',
	'set.k.login-entry.selection_policy.always_select': '必ず選ばせる',
	'set.k.login-entry.selection_policy.select_if_multiple': '複数のときだけ選ばせる',
	'set.k.login-entry.selection_policy.manual_only': '自動では決めない（人が入力・選択）',
	'set.k.login-entry.allow_manual_tenant_entry': 'テナントを手で入力できるようにする',
	'set.k.login-entry.allow_manual_tenant_entry.desc':
		'オンにすると、自動でテナントが見つからなかったときに、人がテナントを入力して進めます。',
	'set.k.login-entry.remember_last_tenant': '前回のテナントを覚える',
	'set.k.login-entry.remember_last_tenant.desc':
		'オンにすると、そのブラウザで最後に判定したテナントを覚えておき、次回はそこから始めます。',
	'set.k.login-entry.redirect_default_login_to_discovery':
		'共通のログインアドレスはテナント探しへ送る',
	'set.k.login-entry.redirect_default_login_to_discovery.desc':
		'オンにすると、共通の入口の /login を開いた人をテナント探しの画面へ送ります。オフにすると、共通の /login はそのまま表示されます。',
	'set.k.login-entry.skip_discovery_if_only_one_tenant': 'テナントが 1 つなら探しを飛ばす',
	'set.k.login-entry.skip_discovery_if_only_one_tenant.desc':
		'オンにすると、有効なテナントがちょうど 1 つのとき、共通のテナント探しの画面を飛ばして、そのテナントのログイン画面へ進めます。',
	'set.k.login-entry.email_resolution_policy': 'メールでの判定方式',
	'set.k.login-entry.email_resolution_policy.desc':
		'メールアドレスからテナントを見つける方法です。「メールアドレスの完全一致」が探し方としてオンのときだけ働きます。',
	'set.k.login-entry.email_resolution_policy.exact_email_only': 'メールアドレスの完全一致だけ',
	'set.k.login-entry.email_resolution_policy.disabled': '使わない',
	'set.k.login-entry.override_enabled': 'テナントごとの上書きを有効にする',
	'set.k.login-entry.override_enabled.desc':
		'テナントに設定したとき、そのテナントのアドレスでは共通の入口の振る舞いではなく、テナント自身の値を使います。プラットフォームでは意味を持ちません。',
	'set.k.tenant-discovery-ui.override_enabled': 'テナントごとの画面の上書きを有効にする',
	'set.k.tenant-discovery-ui.override_enabled.desc':
		'テナントに設定したとき、そのテナントで表示するテナント探しの画面に、テナント自身の文言と見た目を使います。プラットフォームでは意味を持ちません。',
	'set.k.tenant-discovery-ui.inherit_from_login_ui': 'ログイン画面の見た目を引き継ぐ',
	'set.k.tenant-discovery-ui.inherit_from_login_ui.desc':
		'オンにすると、テナント自身のアドレスで開いたテナント探しの画面は、空欄の項目にそのテナントのログイン画面のテーマ・ブランド名・ロゴを使います。共通の入口にはログイン画面の設定がないため、空欄は既定の見た目になります。',
	'set.k.tenant-discovery-ui.theme': 'テーマ',
	'set.k.tenant-discovery-ui.theme.desc':
		'テナント探しの画面の配色です。空欄なら引き継ぎか既定です。',
	'set.k.tenant-discovery-ui.theme.': '引き継ぐ／既定',
	'set.k.tenant-discovery-ui.theme.light': 'ライト',
	'set.k.tenant-discovery-ui.theme.dark': 'ダーク',
	'set.k.tenant-discovery-ui.theme.auto': '端末の設定に合わせる',
	'set.k.tenant-discovery-ui.brand_name': 'ブランド名',
	'set.k.tenant-discovery-ui.brand_name.desc': '画面に表示するサービスやブランドの名前です。',
	'set.k.tenant-discovery-ui.logo_url': 'ロゴの URL',
	'set.k.tenant-discovery-ui.logo_url.desc': '画面に表示するロゴ画像のアドレスです（https）。',
	'set.k.tenant-discovery-ui.page_title': 'ブラウザのタブの題名',
	'set.k.tenant-discovery-ui.page_title.desc': 'ブラウザのタブや履歴に出る題名です。',
	'set.k.tenant-discovery-ui.kicker_text': '見出しの上の短い文',
	'set.k.tenant-discovery-ui.kicker_text.desc': '見出しの上に小さく出る一言です。',
	'set.k.tenant-discovery-ui.title_text': '見出し',
	'set.k.tenant-discovery-ui.title_text.desc': 'テナント探しの画面の大きな見出しです。',
	'set.k.tenant-discovery-ui.subtitle_text': '説明文',
	'set.k.tenant-discovery-ui.subtitle_text.desc': '見出しの下に出る説明です。',
	'settings.notice.discoveryManualOnly.title': 'テナントを入力・選択する手段がありません',
	'settings.notice.discoveryManualOnly.body':
		'「自動では決めない」はメールアドレスからテナントを選びません。テナントコード、テナントスラッグ、一覧から選ぶのどれかをオンにしないと、誰もテナントに入れません。',
	'set.section.adminSignIn': '管理者のログイン',
	'set.section.adminSignIn.desc':
		'このテナントの管理者が、ログインしたままでいられる時間と、操作の前に求める確認です。',
	'set.section.adminSecondFactorPlatform': '全テナント共通の管理者の第2要素',
	'set.section.adminSignInPlatform': '全テナント共通の管理者ログイン',
	'set.section.adminSignInPlatform.desc':
		'すべてのテナントの管理者に適用されます。変更できるのはプラットフォーム管理者だけです。',
	'set.section.adminInvitationsPlatform': '管理者の招待コードの受け渡し',
	'set.section.adminInvitationsPlatform.desc':
		'管理者の招待コードを、メールではなくマシンに渡すかどうかです。全テナントに適用されます。変更できるのはプラットフォーム管理者だけです。',
	'set.k.admin_invitations.code_handoff_enabled': '招待コードを信頼するマシンに渡す',
	'set.k.admin_invitations.code_handoff_enabled.desc':
		'オンにすると、専用の権限を持つマシン用の認証情報が、管理者の招待を作り、そのコードをメールではなく API の応答で受け取れます。このとき、招待された人のメールアドレスは確認済みとして扱いません。このコンソールから作る招待は、これまでどおりメールで届きます。オンにするときは追加の本人確認（ステップアップ）が必要で、オフにするときは不要です。',
	'set.section.machineAccessPlatform': '保護するテナントへのマシンアクセス',
	'set.section.machineAccessPlatform.desc':
		'「すべてのテナント」に届くマシン用の認証情報が、それだけでは届かないテナントです。全テナントに適用されます。変更できるのはプラットフォーム管理者だけです。',
	'set.k.machine_access.all_scope_excluded_tenants':
		'「すべてのテナント」のマシン認証情報が届かないテナント',
	'set.k.machine_access.all_scope_excluded_tenants.desc':
		'テナント ID をカンマで区切って入力します（例: 主テナントの default）。「すべてのテナント」に届くマシン用の認証情報は、ここに挙げたテナントでは拒否されます。認証情報自体がそのテナントを名前で指定している場合だけ使えます。ほかのテナントの作成や削除、セットアップツール、このコンソール、ログイン中の管理者には影響しません。空欄（初期値）なら何も変わりません。一覧からテナントを外すときは追加の本人確認（ステップアップ）が必要で、追加するときは不要です。テナントを挙げた時点から、マシンアクセスの管理も厳しくなります（このようなマシンはプラットフォーム用のプリンシパルを扱えなくなります）。',
	'settings.notice.codeHandoff.title': 'コードがメールなしで渡されます',
	'settings.notice.codeHandoff.body':
		'権限を持つマシンが、登録コードを直接受け取ります。自動化で使わないときは、オフにしてください。',
	'settings.stepUpCancelled': '本人確認を中止しました。保存されていない変更が残っています。',
	'set.k.session.ttl.admin_passkey': 'パスキーでログインした管理者のログイン時間',
	'set.k.session.ttl.admin_passkey.desc':
		'管理者がパスキーでログインしてから、もう一度ログインを求めるまでの時間です。',
	'set.k.security.admin_step_up_overrides': '操作ごとの追加確認の引き上げ',
	'set.k.security.admin_step_up_overrides.desc':
		'組み込みのレベルより強い確認を求める操作と、その確認方法です。組み込みのレベルより下げることはできません。2 人承認は、強い本人確認に加えて別の管理者の承認が必要です。',
	'set.k.security.admin_second_factor_allowed_kinds': '2 つ目の要素として使える種類',
	'set.k.security.admin_second_factor_allowed_kinds.desc':
		'管理者が重要な操作（L2）の確認に使える 2 つ目の要素の種類です。セキュリティキーと Keyring は常に使えます。認証アプリを許すと、キーを持たない管理者も L2 を満たせますが、コードを入力させられてしまうおそれがあるため、安全性は下がります。許可を広げる変更には、追加の確認が要ります。',
	'set.kind.hardware': 'セキュリティキー・Keyring',
	'set.kind.hardware.desc': '端末に固定された鍵です。常に使えます。',
	'set.kind.totp': '認証アプリ',
	'set.kind.totp.desc':
		'6 桁のコードを使います。フィッシングに弱いため、キーを持てない管理者のためにだけ許可してください。',
	'set.section.adminSignInMethods': '管理者ログインで使用するログイン方式',
	'set.section.adminSignInMethods.desc':
		'管理コンソールのログイン画面に出す方式です。全テナントに適用されます。変更できるのはプラットフォーム管理者だけです。',
	'set.k.security.admin_sign_in_methods': 'ログイン方式',
	'set.k.security.admin_sign_in_methods.desc':
		'パスキーは常に使えます。VC（ウォレット）をオンにすると、ログイン画面に「このデバイスのウォレットを開く」が現れ、管理者クレデンシャルの提示でログインできます。オフのあいだは、ボタンが出ないだけでなく API もウォレットでのログインを拒否します。',
	'set.method.passkey': 'パスキー',
	'set.method.passkey.desc': '登録済みのパスキーで本人確認します。常に使えます。',
	'set.method.vc': 'VC（ウォレット）',
	'set.method.vc.desc':
		'ウォレットに入れた管理者クレデンシャルを提示してログインします。実装途中のため、初期値はオフです。',
	'set.k.security.admin_step_up_enforced': '管理操作の追加確認を求める',
	'set.k.security.admin_step_up_enforced.desc':
		'オフにすると、重要な管理操作の前のパスキーと 2 要素目の確認を省きます。移行作業のあいだだけオフにしてください。オフにする操作にも L2 の確認が必要です。',
	'set.k.security.admin_keyring_dc_api': 'Keyring をブラウザーから提示する',
	'set.k.security.admin_keyring_dc_api.desc':
		'対応するブラウザーでは、QR コードの代わりに Digital Credentials API で Keyring の証明書を提示できるようにします。',
	'set.k.security.admin_last_resort_reenroll_window_seconds': '最終手段の復旧後に再登録できる期間',
	'set.k.security.admin_last_resort_reenroll_window_seconds.desc':
		'最終手段の復旧で管理者の第 2 要素を取り消した後、パスキーだけで最初の第 2 要素を登録し直せる期間です。',
	'settings.json.object': 'JSON のオブジェクト（{ } で囲んだ形）を入力してください。',
	'set.page.sessionProfiles': 'セッションプロフィール',
	'set.page.logout': 'ログアウト',
	'set.page.signingKeys': '署名鍵',
	'set.section.idTokenSigning': 'ID トークンの署名',
	'set.section.idTokenSigning.desc':
		'ID トークンを署名するアルゴリズムと、アプリが自分で選べるかどうか。',

	'set.section.signIn': 'ログインの長さ',
	'set.section.signIn.desc': '利用者が Authrim にログインしたままでいられる時間です。',
	'set.section.signIn.advanced': 'ログイン方法ごとの長さと、指定できる範囲',
	'set.section.appTokens': 'アプリに渡すトークン',
	'set.section.appTokens.desc': 'アプリがログイン状態を使い続けるためのトークンの有効期間です。',
	'set.section.appTokens.advanced': 'ID トークンと、リフレッシュトークンの更新のしかた',
	'set.section.logout': 'ログアウトの通知',
	'set.section.logout.desc':
		'利用者がログアウトしたとき、アプリへ知らせる（バックチャネルログアウト）ときの動きです。',
	'set.section.logout.advanced': '届かなかったときの扱いと、再送',

	'set.k.session.default_ttl': 'ログインを保つ時間',
	'set.k.session.default_ttl.desc':
		'外部の IdP や SAML でのログインなど、方法ごとの時間がないログインで、もう一度ログインが必要になるまでの時間です。パスキーやメールのコードなどの時間は、詳細設定で指定します。',
	'set.k.session.refresh_default': '使っている間はログインを延長する',
	'set.k.session.refresh_default.desc':
		'アプリが延長を求めたとき（/api/sessions/refresh）、その時点から数え直してログインを延ばします。オフにすると延長しません。延長しても、ログインを保つ時間の上限は超えません。',
	'set.k.oauth.sso_enabled': 'アプリ間でログインを共有する（シングルサインオン）',
	'set.k.oauth.sso_enabled.desc':
		'一度ログインすれば、このテナントのほかのアプリにもログインし直さずに入れます。オフにすると、アプリごとにログインが必要です。',
	'set.k.session.ttl.passkey': 'パスキーでログインしたとき',
	'set.k.session.ttl.email_code': 'メールのコードでログインしたとき',
	'set.k.session.ttl.directory_password': 'ディレクトリのパスワードでログインしたとき',
	'set.k.session.ttl.direct_auth': 'Direct Auth でログインしたとき',
	'set.k.session.ttl.did': 'DID でログインしたとき',
	'set.k.session.ttl.guest': 'ゲストとしてログインしたとき',
	'set.k.session.ttl.passkey_registration': 'パスキーを登録した直後',
	'set.k.session.max_ttl': 'ログインを保つ時間の上限',
	'set.k.session.max_ttl.desc':
		'ログインしてから、延長を含めてログインを保てるいちばん長い時間です。方法ごとの時間がこれより長くても、ここで打ち切ります。',

	'set.k.oauth.access_token_expiry': 'アクセストークンの有効期間',
	'set.k.oauth.access_token_expiry.desc':
		'アプリが API を呼ぶときに使うトークンです。短いほど、漏れたときの影響が小さくなります。',
	'set.k.oauth.refresh_token_expiry': 'リフレッシュトークンの有効期間',
	'set.k.oauth.refresh_token_expiry.desc':
		'アプリが、利用者にログインし直してもらわずに、新しいアクセストークンを受け取れる期間です。',
	'set.k.oauth.id_token_expiry': 'ID トークンの有効期間',
	'set.k.oauth.id_token_expiry.desc': 'ログインした人をアプリに伝えるトークンです。',
	'set.k.oauth.refresh_token_rotation': '使うたびに新しいリフレッシュトークンに替える',
	'set.k.oauth.id_token_signing_alg': 'ID トークンの署名アルゴリズム',
	'set.k.oauth.id_token_signing_alg.desc':
		'自分でアルゴリズムを選ばないアプリの ID トークンを、このアルゴリズムで署名します。',
	'set.k.oauth.id_token_signing_alg_client_override': 'アプリごとのアルゴリズムを認める',
	'set.k.oauth.id_token_signing_alg_client_override.desc':
		'オフにすると、すべての ID トークンをテナントのアルゴリズムで署名し、ほかのアルゴリズムでのアプリ登録を拒否します。',
	'set.k.security.fapi_enabled': 'FAPI 2.0 を適用',
	'set.k.security.fapi_enabled.desc':
		'テナントのすべてのアプリに FAPI 2.0 セキュリティプロファイルを適用します。',
	'set.page.tokens': 'トークンとプロトコル',
	'set.section.authRequests': '認可リクエスト',
	'set.section.authRequests.desc': 'アプリがログインを求めるときのリクエストに求めることです。',
	'set.section.authRequests.advanced': 'request object の署名と暗号化',
	'set.section.redirectUris': 'リダイレクト URI',
	'set.section.redirectUris.desc': 'ログインのあとにアプリへ戻る先として認めるアドレスです。',
	'set.section.senderConstrained': '送信者に結び付けたトークン',
	'set.section.senderConstrained.desc': 'トークンを、受け取ったアプリの鍵に結び付けます。',
	'set.section.senderConstrained.advanced': 'FAPI での DPoP と nonce',
	'set.section.fapi': 'FAPI',
	'set.section.fapi.desc': '金融グレードのセキュリティプロファイル（FAPI 2.0）です。',
	'set.section.fapi.advanced': 'FAPI の細かな要件',
	'set.section.tokenExchange': 'トークン交換',
	'set.section.tokenExchange.desc':
		'アプリが持っているトークンを、別のトークンに交換することです。',
	'set.section.tokenExchange.advanced': '委任となりすまし',
	'set.k.security.pkce_required': 'PKCE を必須にする',
	'set.k.security.pkce_required.desc':
		'認可コードを使うすべてのリクエストに PKCE（S256）を求めます。アプリ側で必須にもできますが、テナントの必須を外すことはできません。',
	'set.k.security.par_required': 'PAR を必須にする',
	'set.k.security.par_required.desc':
		'認可リクエストを、先にサーバー間で送る（Pushed Authorization Request）ことを求めます。',
	'set.k.oauth.state_required': 'state パラメーターを必須にする',
	'set.k.oauth.state_required.desc': 'CSRF 対策の state を持たない認可リクエストを拒否します。',
	'set.k.oauth.prompt_create_enabled': 'prompt=create で新規登録画面を開く',
	'set.k.oauth.prompt_create_enabled.desc':
		'アプリが新規登録を求める認可リクエスト（prompt=create）を受けたとき、ログイン画面ではなく新規登録画面を開きます。新規登録に使える方法（パスキー、メールコード、認証アプリ）が有効なときだけ働き、無効なときは通常どおりログインします。オンにすると、Discovery の prompt_values_supported に create が載ります。',
	'set.k.security.require_signed_request_object': '署名済みの request object を必須にする',
	'set.k.security.require_signed_request_object.desc':
		'アプリが署名した request object で認可リクエストを送ることを求めます。',
	'set.k.security.require_encrypted_request_object': '暗号化した request object を必須にする',
	'set.k.security.require_encrypted_request_object.desc':
		'このテナントの暗号化用の鍵（JWKS の use=enc）で暗号化した request object で、認可リクエストを送ることを求めます。アプリの対応が必要です。',
	'set.k.security.allow_unsigned_request_object': '署名のない request object を認める（開発用）',
	'set.k.security.allow_unsigned_request_object.desc':
		'本番環境では、この設定にかかわらず認めません。',
	'set.k.security.https_redirect_only': 'リダイレクト URI を HTTPS に限る',
	'set.k.security.https_redirect_only.desc':
		'ネイティブアプリのループバック（localhost など）は http でも使えます。オフにすると、Web アプリもループバックで http を使えます（開発用）。',
	'set.k.security.dpop_bound_access_tokens': 'アクセストークンを DPoP に結び付ける',
	'set.k.security.dpop_bound_access_tokens.desc':
		'トークンを受け取るときに DPoP の証明を求め、漏れたトークンを他人が使えないようにします。アプリの対応が必要です。',
	'set.k.security.dpop_required': 'FAPI での DPoP',
	'set.k.security.dpop_required.desc': 'FAPI を適用しているときに DPoP を求めるかどうかです。',
	'set.k.security.dpop_required.with_fapi': 'FAPI のとき求める',
	'set.k.security.dpop_required.always': '常に求める',
	'set.k.security.dpop_required.never': '求めない',
	'set.k.security.dpop_nonce_enabled': 'DPoP のサーバー nonce を使う',
	'set.k.security.dpop_nonce_enabled.desc':
		'DPoP の証明に、サーバーが渡した nonce を含めることを求め、使い回しを防ぎます。',
	'set.k.security.fapi_strict_dpop': 'DPoP を厳密に検証する',
	'set.k.security.fapi_strict_dpop.desc': '認可リクエストの DPoP 証明が正しくなければ拒否します。',
	'set.k.security.fapi_allow_public_clients': '公開クライアントを認める',
	'set.k.security.fapi_allow_public_clients.desc':
		'FAPI の適用中も、秘密を持たないアプリ（ブラウザやモバイル）を認めます。',
	'set.k.security.fapi_require_private_key_jwt': 'private_key_jwt を必須にする',
	'set.k.security.fapi_require_private_key_jwt.desc':
		'アプリの認証方式を private_key_jwt に限ります。',
	'set.k.security.require_jarm': '認可レスポンスの署名（JARM）を必須にする',
	'set.k.tokens.exchange_enabled': 'トークン交換を使う',
	'set.k.tokens.exchange_enabled.desc':
		'アプリが持っているトークンを、別のトークンに交換できるようにします（RFC 8693）。',
	'set.k.tokens.exchange_delegation_enabled': '委任を認める',
	'set.k.tokens.exchange_delegation_enabled.desc':
		'アプリが利用者に代わって、別のサービス向けのトークンを受け取れるようにします。オフの間は、委任モード（既定）のアプリがトークン交換を断られます。アプリごとの委任モードで、さらに絞れます。',
	'set.k.tokens.exchange_impersonation_enabled': 'なりすましを認める',
	'set.k.tokens.exchange_impersonation_enabled.desc':
		'アプリが、利用者そのものとして振る舞うトークンを受け取れるようにします。なりすましモードのアプリは、オフの間トークン交換を断られます。安全上の影響が大きいので、必要なときだけオンにしてください。',
	'set.page.protection': '攻撃対策',
	'set.section.emailSending': 'メール送信の回数制限',
	'set.section.emailSending.desc':
		'ログインコードなどのメールを、同じ宛先へ続けて送れる回数を制限します。迷惑メールの送信に使われるのを防ぎます。',
	'set.k.rate_limit.email_max_requests': '期間内に送れる回数',
	'set.k.rate_limit.email_max_requests.desc':
		'同じメールアドレス（またはユーザー）へ、ログイン・登録・再認証・ディレクトリ移行のコードを送れる回数です。アカウント探索のコードには別の上限があります。',
	'set.k.rate_limit.email_window': '回数を数える期間',
	'set.k.rate_limit.email_window.desc':
		'上の回数を数える期間です（5 分から 60 分）。この期間が過ぎると、また送れます。',
	'set.section.failedSignIns': '認証の失敗が続いたとき',
	'set.section.failedSignIns.desc':
		'パスワードの誤りが続いたアカウントを、しばらくロックします。パスワードを総当たりで当てられるのを防ぎます。',
	'set.k.rate_limit.auth_max_failed_attempts': 'ロックするまでの失敗回数',
	'set.k.rate_limit.auth_max_failed_attempts.desc':
		'15 分の間にパスワード（ディレクトリでのログイン）を誤った回数がこの回数に達すると、その 15 分が終わるまでアカウントをロックします（3 回から 20 回）。',
	'set.section.totpAttempts': '認証アプリの試行回数',
	'set.section.totpAttempts.desc':
		'認証アプリでのログインを始められる回数を制限します。何度も試してコードを当てられるのを防ぎます。',
	'set.k.rate_limit.totp_max_requests': '期間内に試せる回数',
	'set.k.rate_limit.totp_max_requests.desc':
		'同じアカウント名について、同じネットワークアドレスから認証アプリのログイン（と再認証）を始められる回数と、登録時にコードを確認できる回数です。1 回始めるごとにコードを 1 回入力できます。',
	'set.k.rate_limit.totp_window': '回数を数える期間',
	'set.k.rate_limit.totp_window.desc':
		'上の回数を数える期間です（1 分から 60 分）。この期間が過ぎると、また試せます。',
	'set.k.rate_limit.email_tenant_hourly_max': 'テナントごとのメール送信数の上限（1時間）',
	'set.k.rate_limit.email_tenant_hourly_max.desc':
		'1 つのテナントが 1 時間に送れるメールの数です（セキュリティ通知や招待も含みます）。上限を超えると、そのテナントからのメール送信は次の時間帯まで断られます。0 にすると、この上限は無効になります。プラットフォーム設定で、既定は 2000 です。',
	'set.k.rate_limit.email_deployment_hourly_max': '環境全体のメール送信数の上限（1時間）',
	'set.k.rate_limit.email_deployment_hourly_max.desc':
		'この環境全体で 1 時間に送れるメールの数です（プラットフォーム自身のメールも含みます）。上限を超えると、メール送信は次の時間帯まで断られます。0 にすると、この上限は無効になります。プラットフォーム設定で、既定は 20000 です。',
	'set.section.introspection': 'トークンのイントロスペクション',
	'set.section.introspection.desc':
		'Resource Server がトークンの有効性を問い合わせたときの答えです。',
	'set.k.tokens.introspection_extended_claims': 'Resource Server ごとの追加クレームを返す',
	'set.k.tokens.introspection_extended_claims.desc':
		'オフ: 答えには基本のクレーム（active、scope、client_id、sub、exp など）だけを入れ、Resource Server のプロファイルとアイデンティティマッピングは使いません。オン: Resource Server のプロファイルが許したクレームも加えます。',
	'set.section.scim': 'SCIM プロビジョニング',
	'set.section.scim.desc': 'SCIM で外部のシステムがユーザーを同期するためのトークンです。',
	'set.section.scim.advanced': '有効期限の上限',
	'set.k.federation.scim_token_default_expiry': 'SCIM トークンの既定の有効期限',
	'set.k.federation.scim_token_default_expiry.desc':
		'有効期限を指定せずに SCIM トークンを作ったときの有効期間です。上限より長くはなりません。発行済みのトークンは変わりません。',
	'set.k.federation.scim_token_max_expiry': 'SCIM トークンの有効期限の上限',
	'set.k.federation.scim_token_max_expiry.desc':
		'これより長い有効期限の SCIM トークンは作れません（最長 1 年）。発行済みのトークンは変わりません。',
	'set.k.assurance.scim_max_ial': 'SCIM が申告できる本人確認レベル（IAL）の上限',
	'set.k.assurance.scim_max_ial.desc':
		'外部システムが SCIM でユーザーについて申告できる本人確認レベルの上限です。1 が IAL1（本人確認なし）、2 が IAL2、3 が IAL3 です。これを超える申告のリクエストは拒否され、何も変更されません。初期値は 1 で、上げるまで SCIM は IAL2 / IAL3 を申告できません。下げても、すでに記録されたレベルは取り消されません。管理者が記録するレベル、組織が作るアカウントに付くレベル、CSV 取り込みは、この上限の対象外です。',
	'set.page.enterprise': 'SAML',
	'set.saml.tab.general': 'SAML 全般',
	'set.saml.tab.tenant': 'このテナントの SAML',
	'set.section.samlService': 'SAML の利用',
	'set.section.samlService.desc':
		'オフにすると、このテナントは SAML の要求とメタデータの公開をすべて断ります。登録済みのプロバイダーは消えません。',
	'set.k.federation.saml_enabled': 'SAML を使う',
	'set.k.federation.saml_enabled.desc':
		'オフの間、SAML の IdP・SP のエンドポイントとメタデータは 403 を返します（ヘルスチェックと管理 API は使えます）。オンに戻せば、登録済みのプロバイダーがそのまま使えます。反映まで 1 分ほどかかることがあります。',
	'set.section.samlLifetimes': '有効期間',
	'set.section.samlLifetimes.desc': 'SAML のアサーションとリクエストが有効な時間です。',
	'set.section.samlLifetimes.advanced': 'リクエストの有効期間',
	'set.k.federation.saml_assertion_ttl': 'アサーションの有効期間',
	'set.k.federation.saml_assertion_ttl.desc':
		'Authrim が発行する SAML アサーションが有効な時間です（60〜600 秒）。サービスプロバイダー側に固有の有効期間があるときは、そちらを優先します。変更後に発行するアサーションから反映されます。',
	'set.k.federation.saml_request_ttl': 'リクエストの有効期間',
	'set.k.federation.saml_request_ttl.desc':
		'ログイン・ログアウトの SAML リクエストが有効な時間です（60〜600 秒）。受け付けるリクエストの古さの上限と、送ったリクエストを応答と突き合わせるために保持する時間に使います。新しく出すリクエストの保持時間は変更後から反映されます。受け付けるリクエストの古さは、進行中のログインの再開時にも現在の値で確認するので、短くすると、すでに始まっているログインが断られることがあります。',
	'set.section.samlProviderDefaults': '新しいプロバイダーの既定',
	'set.section.samlProviderDefaults.desc':
		'SAML プロバイダーを追加するときや、メタデータを取り込むときに、ほかに指定がなければ使う値です。既存のプロバイダーは変わりません。',
	'set.section.samlProviderDefaults.advanced': 'バインディング',
	'set.k.federation.saml_nameid_format': 'NameID の形式',
	'set.k.federation.saml_nameid_format.desc':
		'メタデータにも指定がないときの NameID の形式です。プロバイダーのプロファイル（strict など）が形式を決めているときは、そちらを優先します。persistent はサービスごとに別の識別子になるので、利用者のプライバシーを守れます。',
	'set.k.federation.saml_nameid_format.emailAddress': 'メールアドレス',
	'set.k.federation.saml_nameid_format.persistent': '永続的な識別子（persistent）',
	'set.k.federation.saml_nameid_format.transient': '一時的な識別子（transient）',
	'set.k.federation.saml_nameid_format.unspecified': '指定なし（unspecified）',
	'set.k.federation.saml_sso_binding': 'ログインのバインディング',
	'set.k.federation.saml_sso_binding.desc':
		'外部の ID プロバイダーを追加するとき、メタデータが両方のバインディングを示している場合や、指定がない場合に使うバインディングです。HTTP-Redirect は署名付きのリクエストを送り、HTTP-POST は署名なしで送ります。',
	'set.k.federation.saml_sso_binding.HTTP-POST': 'HTTP-POST',
	'set.k.federation.saml_sso_binding.HTTP-Redirect': 'HTTP-Redirect',
	'set.k.federation.saml_slo_binding': 'ログアウトのバインディング',
	'set.k.federation.saml_slo_binding.desc':
		'ログアウト要求のバインディングの既定です。メタデータが両方を示している場合や、指定がない場合に使います。legacy プロファイルのように、プロファイルが決めているときはそちらを優先します。',
	'set.k.federation.saml_slo_binding.HTTP-POST': 'HTTP-POST',
	'set.k.federation.saml_slo_binding.HTTP-Redirect': 'HTTP-Redirect',
	'set.section.samlInstitution': '機関',
	'set.section.samlInstitution.desc':
		'このテナントが表す機関です。利用者の識別子を発行するドメイン（スコープ）と、機関の名前を設定します。変更できるのはプラットフォームだけで、テナントの管理者は閲覧のみです。設定するまで、SAML のアサーションとメタデータは変わりません。',
	'set.k.institution.scopes': 'スコープ',
	'set.k.institution.scopes.desc':
		'ドメイン名をカンマで区切って指定します。先頭が既定です（例: example.ac.jp,med.example.ac.jp）。小文字で、ワイルドカードは使えず、20 件までです。設定すると、SAML のアサーションに載る eduPersonScopedAffiliation と eduPersonPrincipalName は、これらのドメインのものだけになります。別のドメインの値は送らず、監査ログに記録します。ドメインのない値には既定のドメインを付けます。メタデータにも載り（shibmd:Scope）、サービスプロバイダーには既定のドメインを schacHomeOrganization として渡せます。サービスプロバイダーはメタデータを最長 1 日保持するため、使われている間は変更を避けてください。OIDC には影響しません。',
	'set.k.institution.display_names': '名前',
	'set.k.institution.display_names.desc':
		'機関の名前を言語ごとに JSON テキストで指定します。ja と en は必須です（例: {"ja": "例大学", "en": "Example University"}）。設定すると、SAML のメタデータの機関名になり、サービスプロバイダーには英語の名前を組織名（o）として渡せます。OIDC には影響しません。',
	'set.k.oauth.id_token_signing_alg.RS256': 'RS256',
	'set.k.oauth.id_token_signing_alg.ES256': 'ES256',
	'set.k.oauth.id_token_signing_alg.PS256': 'PS256',
	'set.k.oauth.refresh_token_rotation.desc':
		'使ったトークンは無効になります。漏れたトークンの使い回しを防ぐため、オンのままにしておくことをおすすめします。',
	'set.k.oauth.refresh_token_sliding_window_enabled': '使うたびに有効期間を延ばす',
	'set.k.oauth.refresh_token_sliding_window_enabled.desc':
		'リフレッシュトークンを使うたびに、有効期間を数え直します。',
	'set.k.oauth.refresh_token_absolute_expiry_enabled': '延ばしても超えない上限を設ける',
	'set.k.oauth.refresh_token_absolute_expiry_enabled.desc':
		'最初に発行してからの期間に上限を設けます。上限を過ぎると、利用者はログインし直します。',
	'set.k.oauth.refresh_token_absolute_expiry': '上限（最初の発行から）',
	'set.k.oauth.offline_access_required': 'offline_access を求めたアプリにだけ発行する',
	'set.k.oauth.offline_access_required.desc':
		'オフにすると、スコープに関係なくリフレッシュトークンを発行します。',
	'set.k.oauth.refresh_id_token_reissue': '更新のときに ID トークンも発行し直す',

	'set.k.session.backchannel_on_failure': '届かなかったときの扱い',
	'set.k.session.backchannel_on_failure.desc':
		'再送しても通知が届かなかったときに、どうするかです。',
	'set.k.session.backchannel_on_failure.ignore': '何もしない',
	'set.k.session.backchannel_on_failure.log': 'ログに残す',
	'set.k.session.backchannel_on_failure.error': 'エラーにする',
	'set.k.session.backchannel_retry_max_attempts': '再送の回数',
	'set.k.session.backchannel_logout_token_exp': 'ログアウトトークンの有効期間',
	'set.k.session.backchannel_request_timeout_ms': 'アプリの応答を待つ時間',
	'set.k.session.backchannel_retry_initial_delay_ms': '最初の再送までの時間',
	'set.k.session.backchannel_retry_max_delay_ms': '再送の間隔の上限',
	'set.k.session.backchannel_retry_backoff_multiplier': '再送の間隔を延ばす倍率',

	'set.k.identity_mapping.oidc_default_set_id': '既定のマッピング（OIDC）',
	'set.k.identity_mapping.oidc_default_set_id.desc':
		'この範囲のアプリが自分のマッピングを選んでいないときに使う、マッピングの ID です。未設定のときは既定なしで、マッピングは適用されません。テナントで none を指定すると、プラットフォームの既定も使いません。有効なマッピングだけを指定できます。自分のマッピングを指定していないアプリには、ID トークン、UserInfo、同意画面のすべてでこの値が使われます（アプリ側で none を指定すると適用されません）。指定したマッピングが使えない状態（削除済み、無効、不正）のときは、修正するか値を消すまで、該当するアプリはサインインできません。',

	'set.k.bulk_apply.max_tenants_per_request': '一括適用：1 回のテナント数',
	'set.k.bulk_apply.max_tenants_per_request.desc':
		'一括適用の 1 回のリクエストで指定できるテナント数の上限です。同じテナントを重ねて指定しても 1 件と数えます。テナントごとにサブリクエストと実行時間がかかるため、1 回で扱える数には限りがあり、大きな作業は何回かに分けて送ります。1 から 100 の範囲に収めます。プラットフォーム設定で、既定は 25 です。',

	'set.k.bulk_apply.max_keys_per_request': '一括適用：1 回の設定数',
	'set.k.bulk_apply.max_keys_per_request.desc':
		'一括適用の 1 回のリクエストに含められる設定（設定または解除するキー。カテゴリをまたいだ合計）の上限です。1 から 100 の範囲に収めます。プラットフォーム設定で、既定は 20 です。',

	'set.k.tenant_backup.boundary_deadline': 'バックアップのスナップショットの猶予',
	'set.k.tenant_backup.boundary_deadline.desc':
		'テナントのバックアップがスナップショットを取るあいだ、テナントへの書き込みを止めてよい最長の時間です。書き込みが止まるのはスナップショットを取り終えるまで（ふつうは数秒）です。この長さが効くのは、バックアップが途中で止まったときで、そのときは時間切れまで書き込みが止まります。バックアップが backup_boundary_not_held で失敗するときに長くします。プラットフォーム設定で、既定は 5 秒です。',
	'set.k.tenant_backup.boundary_deadline.5s': '5 秒',
	'set.k.tenant_backup.boundary_deadline.15s': '15 秒',
	'set.k.tenant_backup.boundary_deadline.60s': '60 秒',
	'set.k.tenant_backup.export_notice_ttl': 'バックアップから裏の処理への予告',
	'set.k.tenant_backup.export_notice_ttl.desc':
		'テナントのバックアップは、スナップショットを取る前に、裏の処理（定期的なログの保守などの定期ジョブ）に書き込みを休むよう予告します。スナップショットがそれらの書き込みを待たずに済むようにするためです。利用者からのリクエストは止まりません。これは、バックアップが予告を更新しなくなったときに予告が続く長さです。そのテナントの裏の処理と、環境全体の裏の処理は、最長でこの時間だけ待ちます。オフにすると予告しません。プラットフォーム設定で、既定は 2 分です。',
	'set.k.tenant_backup.export_notice_ttl.off': 'オフ',
	'set.k.tenant_backup.export_notice_ttl.1m': '1 分',
	'set.k.tenant_backup.export_notice_ttl.2m': '2 分',
	'set.k.tenant_backup.export_notice_ttl.5m': '5 分',
	'set.k.tenant_backup.export_notice_ttl.10m': '10 分',
	'set.k.tenant_backup.export_notice_max_wait': 'バックアップが裏の処理を待つ長さ',
	'set.k.tenant_backup.export_notice_max_wait.desc':
		'予告の後、すでに始まっていた裏の処理の書き込みが終わるのを、テナントのバックアップが待つ最長の時間です。過ぎたら、予告がないときと同じようにスナップショットを取ります。プラットフォーム設定で、既定は 2 分です。',
	'set.k.tenant_backup.export_notice_max_wait.30s': '30 秒',
	'set.k.tenant_backup.export_notice_max_wait.1m': '1 分',
	'set.k.tenant_backup.export_notice_max_wait.2m': '2 分',
	'set.k.tenant_backup.export_notice_max_wait.5m': '5 分',

	'set.k.tenant_capabilities.webhooks': 'テナントに Webhook を許可する',
	'set.k.tenant_capabilities.webhooks.desc':
		'オフにすると、テナントは Admin API で Webhook を管理できなくなり、テナントの Webhook は配信されません。オフの間に発生したイベントは破棄され、後から配信されません。送信待ちのアカウント Webhook イベントは、処理されるたびに期限が来たものから破棄され、システムログ（webhook.outbox.dropped）に記録されます。オンに戻した時点でまだ送信待ちに残っているイベントは配信されます。プラットフォーム管理者は Admin API では対象外です。変更は最大で約 1 分で反映されます。既定はオンです。',

	'set.k.tenant_capabilities.dynamic_client_registration':
		'テナントに動的クライアント登録を許可する',
	'set.k.tenant_capabilities.dynamic_client_registration.desc':
		'オフにすると、公開のクライアント登録（POST /register）、クライアント構成エンドポイント、初期アクセストークンが拒否され、ディスカバリーは登録エンドポイントを公開しなくなります。テナントは動的クライアント登録の設定も変更できなくなります。既定はオンです。',

	'set.k.tenant_capabilities.external_plugins': 'テナントに外部プラグインを許可する',
	'set.k.tenant_capabilities.external_plugins.desc':
		'オフにすると、外部プラグインはテナントでは一切実行されず、外部プラグインを有効にすることは誰にもできません（プラットフォーム管理者も同じです）。テナントは認証情報やプラグイン設定も変更できません。プラットフォーム管理者は認証情報や設定を管理できますが、テナントでは何も実行されません。組み込みプラグイン（メール通知、CAPTCHA、TOTP）は影響を受けません。実行の停止は定期処理で順に反映されるため、テナント数によっては数分以上かかります。テナントのバックアップ復元では、外部プラグインの導入内容は復元されません。既定はオンです。',

	'set.k.tenant_capabilities.bulk_jobs': 'テナントに一括ジョブを許可する',
	'set.k.tenant_capabilities.bulk_jobs.desc':
		'オフにすると、テナントもプラットフォーム管理者も一括ジョブ（ユーザーのインポート、一括更新、レポート生成、組織メンバーの一括操作）を作成できません。待機中のジョブは開始されずにブロック済みとして終了し、オンに戻した後で作り直す必要があります。既存のジョブと結果は引き続き読めます。既定はオンです。',

	'set.k.tenant_capabilities.admin_sent_email': 'テナントの管理者によるメール送信を許可する',
	'set.k.tenant_capabilities.admin_sent_email.desc':
		'オフにすると、テナントの管理者が依頼に応じてこのサービスからメールを送信させることはできなくなります。対象は、ユーザー向けのメール送信、メールアドレスを指定したサインアップ招待、メールで届ける管理者招待（作成と再送）、メールプラグインのテストメールです。コードを API レスポンスで受け渡す管理者招待（code_delivery が response）はメールを送らないため対象外です。エンドユーザー自身の操作によるメール（サインインコード、確認メールなど）も対象外です。プラットフォーム管理者は Admin API では対象外です。既定はオンです。',

	'set.k.tenant_capabilities.machine_credentials':
		'テナントの管理者によるマシン認証情報の発行を許可する',
	'set.k.tenant_capabilities.machine_credentials.desc':
		'オフにすると、テナントの管理者は新しい長期のマシン認証情報を発行できなくなります。対象は、マシンアクセスのプリンシパルと認証情報の作成・ローテーション・再有効化（権限、テナント、有効期間の変更を含む）、SCIM トークンの作成、Check API キーの作成とローテーションです。一覧の取得、失効、無効化、削除はできます。すでに発行された認証情報は、失効するか期限が切れるまで使えます。プラットフォーム管理者は Admin API では対象外です。既定はオンです。',

	'set.k.tenant_capabilities.email_provider_config':
		'テナントの管理者によるメールプロバイダー変更を許可する',
	'set.k.tenant_capabilities.email_provider_config.desc':
		'オフにすると、テナントの管理者はテナントのメールの送信経路（プロバイダーと送信元）を変更できなくなります。対象は、テナントのメール設定（プロバイダーの順序）と、組み込みのメール通知プラグインの設定・リセット・有効化です。参照と、通知プラグインの無効化はできます。プラットフォーム管理者は Admin API では対象外です。既定はオンです。',

	'set.k.tenant_capabilities.directory_connectors': 'ディレクトリ連携の設定',
	'set.k.tenant_capabilities.directory_connectors.desc':
		'オフにすると、テナントの管理者は、サービスが自分で選んだエンドポイントへ接続することになる設定ができなくなります。対象は、ディレクトリコネクタ設定の保存（コネクタの削除、ディレクトリサインインのオフ、保存済みコネクタをそのまま残す変更を除く）、コネクタのシークレットの発行とローテーション、コネクタの接続確認です。参照はできます。すでに設定済みのコネクタは引き続き使われます。プラットフォーム管理者は Admin API では対象外です。テナントのバックアップ復元でも、プラットフォーム管理者が依頼した場合を除き、ディレクトリコネクタの設定は復元されません。既定はオンです。',

	'set.k.tenant_capabilities.external_identity_providers': '外部IdPの設定',
	'set.k.tenant_capabilities.external_identity_providers.desc':
		'オフにすると、テナントの管理者は外部 IdP を追加・変更できなくなります。対象は、作成、更新、OIDC ディスカバリー、プロバイダーへの動的クライアント登録です。参照と削除はできます。すでに設定済みの外部 IdP は引き続き使われます。プラットフォーム管理者は Admin API では対象外です。テナントのバックアップ復元でも、プラットフォーム管理者が依頼した場合を除き、外部 IdP は復元されません。既定はオンです。',

	'set.k.tenant_capabilities.saml_metadata_url': 'URLからのSAMLメタデータ取得',
	'set.k.tenant_capabilities.saml_metadata_url.desc':
		'オフにすると、テナントの管理者は、自分で指定した URL から SAML メタデータを取得させること、および取得用の URL を新しく保存・変更することができなくなります。対象は、URL を使うメタデータのプレビュー・インポート・更新と証明書のプレビュー、新しい URL や変更した URL を持つ SAML プロバイダーとフェデレーションソースの保存です。メタデータ XML の貼り付け、保存済みの URL を残す変更、URL の消去、参照、削除はできます。すでに保存されている URL からの自動更新は続きます。プラットフォーム管理者は Admin API では対象外です。テナントのバックアップ復元でも、プラットフォーム管理者が依頼した場合を除き、メタデータ URL を持つプロバイダーとソースは復元されません。既定はオンです。',

	'set.k.identity_mapping.reference_scan_tenant_limit': 'マッピング利用検索：テナント数',
	'set.k.identity_mapping.reference_scan_tenant_limit.desc':
		'プラットフォームが所有するマッピングの利用箇所を探すときに、アプリを読み取るテナントの最大数です。テナント 1 件ごとにデータベースを 1 回読みます。これより多いテナントがあるとき、残りは「未確認」として報告され、そのセットの削除や無効化は拒否されます。1〜1000 の範囲で指定します。プラットフォーム設定で、既定は 200 です。',

	'set.k.identity_mapping.reference_scan_row_limit': 'マッピング利用検索：1 か所あたりの行数',
	'set.k.identity_mapping.reference_scan_row_limit.desc':
		'マッピングの利用箇所を探すときに、1 か所（テナントの既定、1 テナントのアプリ、1 テナントの SAML プロバイダー）から読み取る最大行数です。これを超える場所は途中で打ち切られ、件数は下限値として返されます。10〜5000 の範囲で指定します。プラットフォーム設定で、既定は 500 です。',

	'set.k.identity_mapping.reference_scan_concurrency': 'マッピング利用検索：同時読み取り数',
	'set.k.identity_mapping.reference_scan_concurrency.desc':
		'プラットフォームが所有するマッピングの利用箇所を探すときに、同時に読み取るテナントの数です。1〜16 の範囲で指定します。プラットフォーム設定で、既定は 8 です。',

	'set.k.identity_mapping.reference_display_limit': 'マッピング利用状況：表示する参照数',
	'set.k.identity_mapping.reference_display_limit.desc':
		'利用状況の応答と、削除が拒否されたときの応答に一覧として載せる参照の数です。件数そのものは常に全体の数を返します。1〜100 の範囲で指定します。プラットフォーム設定で、既定は 20 です。',

	'settings.advanced': '詳細設定',
	'settings.setHere': '上書きしている設定数: {n}',
	'settings.readOnly.title': '閲覧のみ',
	'settings.readOnly.body':
		'この設定を変更する権限がありません。変更が必要なときは、変更できる管理者に依頼してください。',
	'settings.rejected': 'この値は保存できませんでした（{reason}）',
	'settings.partial': '一部の設定を保存できませんでした。印の付いた項目を確認してください。',
	'settings.setHereOption': '上書き設定する',
	'settings.defaultFrom.platform': 'プラットフォーム既定値: {value}',
	'settings.defaultFrom.tenant': 'テナント既定値: {value}',
	'settings.locked.platform': 'プラットフォーム設定による固定値',
	'settings.inDevelopment': '開発中：変更してもまだ有効になりません',
	'settings.locked.tenant': 'テナント設定による固定値',
	'settings.badge.locked': '上書き不可',
	'settings.badge.here': '上書き中',
	'settings.badge.inDevelopment': '開発中',
	'settings.notice.idTokenAlgorithm.title': 'OpenID Connect Discovery の仕様から外れます',
	'settings.notice.idTokenAlgorithm.body':
		'すべての ID トークンを RS256 以外で署名し、アプリが RS256 を選べないため、Discovery に RS256 が載らなくなります。OpenID Connect Discovery は RS256 を求めています。Discovery そのものは引き続き使えます。',
	'settings.notice.fapi.title': 'FAPI 2.0 の要件が適用されます',
	'settings.notice.fapi.body':
		'PAR を使わない認可要求など、FAPI 2.0 が認めない要求は受け付けなくなります。FAPI に対応していないアプリは動かない場合があります。Discovery は引き続き仕様どおり使えます。',
	'settings.notice.exchangeCeilings.title': 'トークン交換を断られるアプリがあります',
	'settings.notice.exchangeCeilings.body':
		'トークン交換は使えますが、委任を認めていないので、委任モード（新しいアプリの既定）のアプリは断られます。それらのアプリで使うには「委任を認める」をオンにしてください。',
	'settings.notice.samlDisabled.title': 'SAML を使うアプリや外部 IdP が動かなくなります',
	'settings.notice.samlDisabled.body':
		'SAML をオフにすると、SAML でサインインするアプリ（サービスプロバイダー）と、外部の SAML IdP を使ったサインインは、エラーになります。登録済みのプロバイダーは残るので、オンに戻せばそのまま使えます。',
	'settings.notice.samlPostBinding.title': 'HTTP-POST ではログイン要求に署名が付きません',
	'settings.notice.samlPostBinding.body':
		'新しい ID プロバイダーへのログイン要求を HTTP-POST で送ると、リクエストに署名は付きません。署名付きで送れる HTTP-Redirect が既定です。IdP が POST しか受け付けないときだけ選んでください。',
	'settings.value.on': 'オン',
	'settings.value.off': 'オフ',
	'settings.value.empty': '（なし）',
	'settings.conflict.title': 'ほかの管理者が先に保存しました',
	'settings.conflict.body': 'このページを開いた後に、ほかの管理者が次の設定を変更しました。',
	'settings.conflict.reload': '最新の値を読み込む',
	'settings.conflict.reload.desc': 'あなたの変更は破棄されます。',
	'settings.conflict.overwrite': '自分の変更で上書きする',
	'settings.conflict.overwrite.desc': 'あなたが変えた設定だけを、最新の値の上に保存します。',

	'inherit.usingDeployment': 'デプロイ時の設定を使用中',
	'inherit.sourceBuiltIn': 'Authrim',

	'access.none.title': 'このページを見る権限がありません',
	'access.none.body': 'ほかのページを開くか、権限を持つ管理者に依頼してください。',
	'load.error.title': '読み込めませんでした',
	'load.error.body': 'しばらくしてから、もう一度お試しください。',
	'load.retry': 'もう一度読み込む',

	'persona.label': '管理者の種類',
	'persona.platform': 'プラットフォーム管理者',
	'persona.platform.desc': 'インストール全体（すべてのテナントとプラットフォーム）を管理します。',
	'persona.tenant': 'テナント管理者',
	'persona.tenant.desc': '1つのテナントの利用者・アプリ・設定を管理します。',
	'persona.support': 'サポート担当（限定）',
	'persona.support.desc':
		'利用者の手助け（ロックの解除、サインアウト）だけを行います。設定は見えません。',
	'persona.viewer': '閲覧担当（限定）',
	'persona.viewer.desc': '利用者・アプリ・設定を見るだけで、変更はできません。',
	// The platform's Default methods and the profile switches (platform profile pages).
	'set.k.authentication-methods.passkey.signup_enabled': 'パスキー：新規登録',
	'set.k.authentication-methods.passkey.login_enabled': 'パスキー：ログイン',
	'set.k.authentication-methods.passkey.reauth_enabled': 'パスキー：再認証',
	'set.k.authentication-methods.passkey.account_link_enabled': 'パスキー：アカウント連携',
	'set.k.authentication-methods.email_otp.signup_enabled': 'メールのワンタイムコード：新規登録',
	'set.k.authentication-methods.email_otp.login_enabled': 'メールのワンタイムコード：ログイン',
	'set.k.authentication-methods.email_otp.reauth_enabled': 'メールのワンタイムコード：再認証',
	'set.k.authentication-methods.email_otp.account_link_enabled':
		'メールのワンタイムコード：アカウント連携',
	'set.k.authentication-methods.totp.signup_enabled': '認証アプリ(TOTP)：新規登録',
	'set.k.authentication-methods.totp.login_enabled': '認証アプリ(TOTP)：ログイン',
	'set.k.authentication-methods.totp.reauth_enabled': '認証アプリ(TOTP)：再認証',
	'set.k.authentication-methods.totp.account_link_enabled': '認証アプリ(TOTP)：アカウント連携',
	'set.k.authentication-methods.did.login_enabled': 'DID：ログイン',
	'set.k.authentication-methods.directory_password.enabled': 'Directory Password：ログイン',
	'set.k.authentication-methods.guest.login_enabled': 'ゲストログインを許可',
	'set.k.authentication-methods.passkey.guest_upgrade_enabled': 'パスキーでアカウントに移行',
	'set.k.authentication-methods.email_otp.guest_upgrade_enabled':
		'メールのワンタイムコードでアカウントに移行',
	'set.k.authentication-methods.totp.preset': '認証アプリのプリセット',
	'set.k.authentication-methods.totp.preset.compatible': '互換性重視',
	'set.k.authentication-methods.totp.preset.strong': '強固',
	'set.k.authentication-methods.totp.default_acr': '認証アプリでサインインしたときの ACR',
	'set.k.profiles.method.tenant_change_allowed':
		'テナントがプラットフォームの方式プロフィールを変更できる',
	'set.k.profiles.method.tenant_create_allowed': 'テナントが独自の方式プロフィールを作れる',
	'set.k.profiles.method.default_locked': '方式の Default をロックする（テナントの値を使わない）',
	'set.k.profiles.session.tenant_change_allowed':
		'テナントがプラットフォームのセッションプロフィールを変更できる',
	'set.k.profiles.session.tenant_create_allowed': 'テナントが独自のセッションプロフィールを作れる',
	'set.k.profiles.session.default_locked':
		'セッションの Default をロックする（テナントの値を使わない）',
	'set.section.stepUpApproval': '2 人承認',
	'set.section.stepUpApproval.desc':
		'承認できるロールの管理者がほかにいない操作は、強い本人確認だけで実行できます。2 人承認を使っている間は、管理者の停止やロールの取り消しなど、承認者を減らす操作と、本人確認の設定を緩める操作にも 2 人承認が必要です。',
	'set.section.stepUpApproval.show': '設定を表示',
	'set.k.security.admin_step_up_l3_applies_to_roles': '2 人承認が必要なロール',
	'set.k.security.admin_step_up_l3_include_top_rank': '最上位の管理者にも適用する',
	'set.k.security.admin_step_up_l3_include_top_rank.desc':
		'適用すると、最上位の管理者は同じ順位の別の管理者の承認が必要です。',
	'set.k.security.admin_step_up_l3_approver_rank': '承認できる順位',
	'set.k.security.admin_step_up_l3_approver_rank.higher_only': '上位のロールのみ',
	'set.k.security.admin_step_up_l3_approver_rank.peers_allowed': '同格も可',
	'set.k.security.admin_step_up_l3_approver_rank.desc':
		'最上位の管理者は、「上位のロールのみ」でも別の最上位の管理者が承認できます。',
	'set.k.security.admin_step_up_l3_approver_scope': '承認できる範囲',
	'set.k.security.admin_step_up_l3_approver_scope.tenant': 'テナント全体',
	'set.k.security.admin_step_up_l3_approver_scope.operator_groups': '操作する管理者と同じグループ',
	'set.k.security.admin_step_up_l3_approver_scope.desc':
		'最上位の管理者は、どちらの場合も承認できます。',
	'set.k.security.admin_step_up_l3_request_ttl_seconds': '申請の有効期間（秒）',
	'set.k.security.admin_step_up_l3_approval_use_window_seconds': '承認を使える時間（秒）',
	'set.k.security.admin_step_up_l3_max_open_requests': '1 人が同時に出せる申請の数',
	'set.roles.all': 'すべてのロール',
	'set.roles.chosen': '選んだロール',
	'set.roles.pick': 'ロール',
	'set.roles.none': 'ロールを選ばないと、誰にも適用されません。',
	'set.roles.unread': 'ロールの一覧を読み込めませんでした。',
	'set.level.L1': '本人確認',
	'set.level.L2': '強い本人確認',
	'set.level.L3': '2 人承認',
	'set.level.for': '{name}の確認方法',
	'set.level.remove': '{name}の引き上げを外す',
	'set.level.add': '操作を追加'
} as const;

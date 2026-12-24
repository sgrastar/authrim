/**
 * Settings → Behavior (the all-settings list), and the names of the settings whose own pages are
 * not built yet: they are changed in that list. A setting's names move to its page's messages
 * when the page is built.
 */
export const jaAllSettings = {
	'allset.search': '設定を検索',
	'allset.search.placeholder': '名前、説明、API キー名',
	'allset.tenantOnly': 'このテナントで上書きした設定だけ',
	'allset.count': '{n} 件の設定',
	'allset.more': '残りの {n} 件を表示',
	'allset.open': '「{page}」を開く',
	'allset.part.page': '専用のページで変更する設定',
	'allset.part.manual': 'このコンソールではまだ変更できない設定',
	'allset.part.platform': 'プラットフォーム全体の設定',
	'allset.empty.title': '該当する設定がありません',
	'allset.empty.body': '検索する言葉を変えるか、絞り込みを解除してください。',
	'allset.page.diagnostics': '診断ログ',
	'allset.page.destinations': 'バックアップの保存先',

	// Authentication → Sign-in methods
	'set.k.authentication-methods.cache_ttl': 'ログイン方法の情報をキャッシュする時間',
	'set.k.authentication-methods.cache_ttl.desc':
		'ログイン画面に渡す「使えるログイン方法」の情報を保持する時間です。',
	'set.k.authentication-methods.invitation.email_verification': '招待先のメールアドレスの確認',
	'set.k.authentication-methods.invitation.email_verification.desc':
		'メールアドレスを指定した招待で、登録する人がそのアドレスの持ち主かどうかを確認するかを決めます。',
	'set.k.authentication-methods.invitation.email_verification.optional': '確認しない',
	'set.k.authentication-methods.invitation.email_verification.required': '確認する',
	'set.k.authentication-methods.signup.flow_required': '新規登録をログインフローの中だけに限る',
	'set.k.authentication-methods.signup.flow_required.desc':
		'オンにすると、パスキー・メールのコード・認証アプリでの新規登録は、進行中のログインフローからだけ受け付けます。独自の登録フォームを持つアプリからの登録は断られます。外部 IdP での登録には影響しません。',
	'set.k.authentication-methods.totp.requirement_policy': '認証アプリ（TOTP）の登録を求める相手',
	'set.k.authentication-methods.totp.requirement_policy.desc':
		'認証アプリの登録を任意にするか必須にするかを、テナント・ユーザー・グループごとに決めるポリシーです。',
	'set.k.credentials.email_code_ttl': 'メールのコードの有効期間',
	'set.k.credentials.email_code_ttl.desc':
		'ログイン・新規登録・再認証のためにメールで送るコードを使える時間です。',
	'set.k.assurance.enabled': '認証の保証レベル（AAL・FAL）を適用する',
	'set.k.assurance.enabled.desc':
		'NIST SP 800-63-4 の保証レベルを、認可・トークン・ディスカバリーに適用します。オフの間は、保証レベルに関するほとんどの設定が働きません。',
	'set.k.assurance.default_aal': '求める認証の強さ（AAL）',
	'set.k.assurance.default_aal.desc':
		'すべてのログインに求める AAL です。AAL2 以上にすると、届いていないログインには再認証を求めます（ゲストを除く）。',
	'set.k.assurance.default_aal.AAL1': 'AAL1',
	'set.k.assurance.default_aal.AAL2': 'AAL2',
	'set.k.assurance.default_aal.AAL3': 'AAL3',
	'set.k.assurance.default_fal': '求めるトークンの保護レベル（FAL）',
	'set.k.assurance.default_fal.desc':
		'FAL1 は通常のトークン、FAL2 は DPoP の鍵に結び付いたトークン、FAL3 はさらに署名付きの PAR リクエストを求めます。',
	'set.k.assurance.default_fal.FAL1': 'FAL1',
	'set.k.assurance.default_fal.FAL2': 'FAL2',
	'set.k.assurance.default_fal.FAL3': 'FAL3',
	'set.k.assurance.default_ial': '組織が作るアカウントの本人確認レベル（IAL）',
	'set.k.assurance.default_ial.desc':
		'管理者・SCIM・CSV 取り込みで作ったアカウントに記録する IAL です。変更後に作るアカウントから反映されます。自分で登録した人やゲストには付きません。',
	'set.k.assurance.default_ial.IAL1': 'IAL1',
	'set.k.assurance.default_ial.IAL2': 'IAL2',
	'set.k.assurance.default_ial.IAL3': 'IAL3',
	'set.k.assurance.scope_aal_requirements': 'スコープごとに求める AAL',
	'set.k.assurance.upstream_acr_mappings': '外部 IdP の acr と AAL の対応',
	'set.k.assurance.outbound_acr_mappings': 'アプリに返す acr と AAL の対応',
	'set.k.assurance.scope_ial_requirements': 'スコープごとに求める IAL',
	'set.k.assurance.ial_assurance_values': 'IAL ごとに渡す保証の値（eduPersonAssurance）',
	'set.k.assurance.saml_authn_context_aal': 'SAML の AuthnContextClassRef と AAL の対応',
	'set.k.assurance.ida_profile': '本人確認情報（verified_claims）の内容',
	'set.k.assurance.include_in_id_token': 'ID トークンに認証の強さ（acr）を入れる',
	'set.k.assurance.include_in_access_token':
		'アクセストークンに認証の強さ（acr）と認証時刻を入れる',
	'set.k.assurance.fal2_requires_dpop': 'FAL2 以上で DPoP を必須にする',
	'set.k.assurance.fal2_requires_dpop.desc':
		'FAL2 以上では、DPoP の証明がないトークンリクエストを断ります。',
	'set.k.assurance.fal3_requires_par': 'FAL3 で PAR を必須にする',
	'set.k.assurance.fal3_requires_par.desc':
		'FAL3 では、アプリが署名した PAR リクエストだけを受け付けます。デバイスフローや CIBA など、PAR を使わない方式は断ります。',

	// Authentication → Social connections, SAML
	'set.k.authentication-methods.external_providers': '独自の外部ログインの一覧',
	'set.k.authentication-methods.external_provider_usage': '外部ログインを使える場面',
	'set.k.tenant.saml_attribute_release_failure_message_mode':
		'SAML で必須の属性を渡せないときのメッセージ',
	'set.k.tenant.saml_attribute_release_failure_message_mode.desc':
		'サービスプロバイダーに返すエラーの詳しさの既定です。サービスプロバイダーごとの設定があれば、そちらを優先します。',
	'set.k.tenant.saml_attribute_release_failure_message_mode.generic': '一般的な文だけ',
	'set.k.tenant.saml_attribute_release_failure_message_mode.detailed': '詳しい内容を含める',
	'set.k.federation.saml_artifact_ttl': 'SAML Artifact の有効期間',
	'set.k.federation.saml_artifact_resolution_timeout': 'SAML Artifact の解決を待つ時間',

	// Authentication → Attack protection
	'set.k.authentication-methods.human_verification.login_enabled': 'ボット対策：ログイン',
	'set.k.authentication-methods.human_verification.login_enabled.desc':
		'ログインの前に、人による操作かどうかを確認します。',
	'set.k.authentication-methods.human_verification.signup_enabled': 'ボット対策：新規登録',
	'set.k.authentication-methods.human_verification.signup_enabled.desc':
		'新規登録の前に、人による操作かどうかを確認します。',
	'set.k.authentication-methods.human_verification.reauth_enabled': 'ボット対策：再認証',
	'set.k.authentication-methods.human_verification.reauth_enabled.desc':
		'再認証の前に、人による操作かどうかを確認します。',
	'set.k.authentication-methods.human_verification.provider': 'ボット対策に使うプラグイン',
	'set.k.authentication-methods.human_verification.provider.desc':
		'確認に使うプラグインの ID です。',
	'set.k.authentication-methods.human_verification.pow_max_number':
		'軽量ログイン画面の計算問題の難しさ',
	'set.k.authentication-methods.human_verification.pow_max_number.desc':
		'ブラウザーに解かせる計算問題の数の上限です。平均して、この半分ほどの回数を試します。大きくするほど、性能の低い端末では時間がかかります。',
	'set.k.authentication-methods.human_verification.pow_challenge_ttl':
		'軽量ログイン画面の計算問題の有効期間（秒）',
	'set.k.authentication-methods.human_verification.pow_issue_per_ip_per_minute':
		'計算問題を出す回数の上限（IP アドレスごと、1 分）',
	'set.k.authentication-methods.human_verification.pow_issue_per_tenant_per_minute':
		'計算問題を出す回数の上限（テナント全体、1 分）',
	'set.k.authentication-methods.human_verification.lite_txn_per_ip_per_minute':
		'軽量ログイン画面でログインを始められる回数（IP アドレスごと、1 分）',
	'set.k.authentication-methods.human_verification.lite_txn_per_tenant_per_minute':
		'軽量ログイン画面でログインを始められる回数（テナント全体、1 分）',
	'set.k.authentication-methods.human_verification.lite_txn_per_browser':
		'軽量ログイン画面で同時に進められるログインの数（ブラウザーごと）',
	'set.k.rate_limit.strict': 'API の回数制限：重要な操作',
	'set.k.rate_limit.strict.desc':
		'トークンの発行やアプリの登録などを、期間内に受け付ける回数です。',
	'set.k.rate_limit.strict_window_seconds': 'API の回数制限：重要な操作の期間（秒）',
	'set.k.rate_limit.moderate': 'API の回数制限：通常の操作',
	'set.k.rate_limit.moderate_window_seconds': 'API の回数制限：通常の操作の期間（秒）',
	'set.k.rate_limit.lenient': 'API の回数制限：公開情報',
	'set.k.rate_limit.lenient.desc':
		'ディスカバリーや公開鍵（JWKS）などを、期間内に読み取れる回数です。',
	'set.k.rate_limit.lenient_window_seconds': 'API の回数制限：公開情報の期間（秒）',
	'set.k.rate_limit.public_read': 'API の回数制限：画面の初期情報',
	'set.k.rate_limit.public_read_window_seconds': 'API の回数制限：画面の初期情報の期間（秒）',
	'set.k.rate_limit.login_start': 'API の回数制限：ログインの開始',
	'set.k.rate_limit.login_start_window_seconds': 'API の回数制限：ログインの開始の期間（秒）',
	'set.k.rate_limit.send_challenge': 'API の回数制限：コードの送信',
	'set.k.rate_limit.send_challenge_window_seconds': 'API の回数制限：コードの送信の期間（秒）',
	'set.k.rate_limit.loadtest': 'API の回数制限：負荷テスト',
	'set.k.rate_limit.loadtest_window_seconds': 'API の回数制限：負荷テストの期間（秒）',
	'set.k.rate_limit.admin_write': 'API の回数制限：管理 API での変更',
	'set.k.rate_limit.admin_write.desc':
		'管理者・マシン・エージェントごとに、期間内に管理 API で変更できる回数です。',
	'set.k.rate_limit.admin_write_window_seconds': 'API の回数制限：管理 API での変更の期間（秒）',

	// Authentication → Logout
	'set.k.session.backchannel_enabled': 'バックチャネルログアウトを使う',
	'set.k.session.backchannel_enabled.desc':
		'ログアウトした人が使っていたアプリに、サーバーから直接知らせます。',
	'set.k.session.frontchannel_enabled': 'フロントチャネルログアウトを使う',
	'set.k.session.frontchannel_enabled.desc':
		'ログアウトのとき、使っていたアプリのログアウトページをブラウザーで読み込みます。',
	'set.k.session.session_management_enabled': 'セッション管理（OIDC Session Management）を使う',
	'set.k.session.session_management_enabled.desc':
		'「セッション確認用の iframe を公開する」と両方オンのとき、ディスカバリーに iframe のアドレスを載せます。',
	'set.k.session.check_session_iframe_enabled': 'セッション確認用の iframe を公開する',
	'set.k.session.check_session_iframe_enabled.desc':
		'アプリがログイン状態の変化を知るための iframe を、ディスカバリーに載せます。',
	'set.k.session.logout_webhook_enabled': 'ログアウトの Webhook を送る',
	'set.k.session.logout_webhook_enabled.desc':
		'ログアウト用の Webhook の URL を登録したアプリに知らせます。',
	'set.k.session.backchannel_include_sub': 'バックチャネルログアウトの通知にユーザー ID を入れる',
	'set.k.session.backchannel_include_sid': 'バックチャネルログアウトの通知にセッション ID を入れる',
	'set.k.session.backchannel_include_sid.desc':
		'セッション ID を必須にしているアプリには、オフでも入れます。',
	'set.k.session.logout_webhook_include_sub': 'ログアウトの Webhook にユーザー ID を入れる',
	'set.k.session.logout_webhook_include_sid': 'ログアウトの Webhook にセッション ID を入れる',

	// Authentication → Tokens and protocols
	'set.k.oauth.response_types_supported': '受け付ける response_type',
	'set.k.oauth.auth_code_ttl': '認可コードの有効期間',
	'set.k.oauth.auth_code_ttl.desc':
		'アプリが認可コードをトークンに交換できる時間です。短いほど安全です。',
	'set.k.oauth.state_expiry': 'state の有効期間',
	'set.k.oauth.nonce_expiry': 'nonce の有効期間',
	'set.k.oauth.max_codes_per_user': 'ユーザーごとの認可コードの上限',
	'set.k.oauth.max_codes_per_user.desc':
		'1 人のユーザーに同時に発行できる認可コードの数です。大量発行による攻撃を防ぎます。',
	'set.k.oauth.par_default_ttl': 'PAR の request_uri の有効期間',
	'set.k.oauth.par_fapi_ttl': 'PAR の request_uri の有効期間（FAPI）',
	'set.k.oauth.par_fapi_ttl.desc':
		'FAPI を使うときの有効期間です（最長 60 秒）。0 にすると、通常の有効期間を使います。',
	'set.k.oauth.https_request_uri_enabled': 'https の request_uri を受け付ける',
	'set.k.oauth.https_request_uri_enabled.desc':
		'アプリが公開しているリクエストオブジェクトを、Authrim が取りに行けるようにします。',
	'set.k.oauth.https_request_uri_allowed_domains': 'request_uri に使えるドメイン',
	'set.k.oauth.https_request_uri_allowed_domains.desc':
		'カンマ区切りで指定します。空欄にすると、どのドメインも受け付けます。',
	'set.k.oauth.https_request_uri_max_size': 'request_uri で受け取る最大サイズ（バイト）',
	'set.k.oauth.https_request_uri_timeout_ms': 'request_uri の取得を待つ時間',
	'set.k.security.dpop_nonce_resource_overrides': 'リソースごとの DPoP nonce の要否',
	'set.k.security.dpop_nonce_resource_overrides.desc':
		'リソースの URI ごとに true か false を指定します。ここにあるリソースでは、テナント全体の設定より優先します。',
	'set.k.security.fapi_client_assertion_audience': 'クライアントアサーションで認める aud',
	'set.k.security.fapi_client_assertion_audience.desc':
		'PAR で受け取るクライアントアサーションの宛先です。FAPI 2.0 では発行者だけを認めます。',
	'set.k.security.fapi_client_assertion_audience.endpoint_or_issuer': 'エンドポイントまたは発行者',
	'set.k.security.fapi_client_assertion_audience.issuer': '発行者だけ',
	'set.k.security.fapi_message_signing_enabled': 'FAPI 2.0 メッセージ署名を適用する',
	'set.k.security.fapi_message_signing_enabled.desc':
		'リクエストオブジェクトと認可応答に署名を求めます。対応していないアプリは使えなくなります。',
	'set.k.security.request_object_signing_algs':
		'メッセージ署名：リクエストオブジェクトで認めるアルゴリズム',
	'set.k.security.request_object_signing_algs.desc': 'カンマ区切りで指定します。',
	'set.k.security.authorization_signing_algs': 'メッセージ署名：認可応答で認めるアルゴリズム',
	'set.k.security.authorization_signing_algs.desc':
		'カンマ区切りで指定します。空欄にすると、アプリが登録したアルゴリズムをすべて認めます。',
	'set.k.security.default_authorization_signing_alg': '認可応答の既定の署名アルゴリズム',
	'set.k.security.default_authorization_signing_alg.desc':
		'アルゴリズムを登録していないアプリへの、署名付きの認可応答に使います。',
	'set.k.security.default_authorization_signing_alg.RS256': 'RS256',
	'set.k.security.default_authorization_signing_alg.ES256': 'ES256',
	'set.k.security.default_authorization_signing_alg.PS256': 'PS256',
	'set.k.security.request_object_max_age_seconds':
		'メッセージ署名：リクエストオブジェクトの古さの上限（秒）',
	'set.k.security.request_object_max_lifetime_seconds':
		'メッセージ署名：リクエストオブジェクトの有効期間の上限（秒）',
	'set.k.security.request_object_clock_skew_seconds': 'メッセージ署名：認める時計のずれ（秒）',
	'set.k.feature.enable_rar': '詳細な認可リクエスト（RAR）を使う',
	'set.k.feature.enable_rar.desc':
		'アプリが authorization_details（RFC 9396）で細かい権限を求められるようにします。',
	'set.k.feature.enable_client_credentials': 'クライアントクレデンシャルを使う',
	'set.k.feature.enable_client_credentials.desc':
		'利用者が関わらない、アプリ自身のためのトークンを発行できるようにします。',
	'set.k.tokens.exchange_allowed_subject_token_types': 'トークン交換：受け付けるトークンの種類',
	'set.k.tokens.exchange_allowed_subject_token_types.desc':
		'access_token、jwt、id_token をカンマ区切りで指定します。リフレッシュトークンは受け付けません。',
	'set.k.limits.token_exchange_max_resource_params': 'トークン交換：指定できる resource の数',
	'set.k.limits.token_exchange_max_audience_params': 'トークン交換：指定できる audience の数',
	'set.k.feature.enable_id_jag': 'ID-JAG を発行する',
	'set.k.feature.enable_id_jag.desc':
		'トークン交換で、ID アサーションの認可グラント（ID-JAG）を発行できるようにします。',
	'set.k.tokens.id_jag_allowed_issuers': 'ID-JAG：信頼する発行者',
	'set.k.tokens.id_jag_max_token_lifetime': 'ID-JAG：有効期間の上限（秒）',
	'set.k.tokens.id_jag_include_tenant_claim': 'ID-JAG：テナントのクレームを入れる',
	'set.k.tokens.id_jag_require_confidential_client':
		'ID-JAG：シークレットを安全に保てるアプリだけに発行する',
	'set.k.oauth.userinfo_require_openid': 'UserInfo に openid スコープを求める',
	'set.k.oauth.userinfo_require_openid.desc': 'オフにすると、OpenID Connect の仕様から外れます。',
	'set.k.tenant.browser_public_client_mode': 'ブラウザーアプリのトークンの扱い',
	'set.k.tenant.browser_public_client_mode.desc':
		'Authrim が提供する画面での既定の動きです。独自のブラウザーアプリは、指定がなければ厳格になります。',
	'set.k.tenant.browser_public_client_mode.strict': '厳格（Cookie に頼らない）',
	'set.k.tenant.browser_public_client_mode.cookie_fallback': '必要なら Cookie を使う',
	'set.k.tokens.introspection_strict_validation': 'イントロスペクションでトークンを厳密に検証する',
	'set.k.tokens.introspection_expected_audience': 'イントロスペクションで求める宛先（aud）',
	'set.k.tokens.introspection_expected_audience.desc':
		'宛先にこの値を含まないトークンは、無効と答えます。空欄にすると確認しません。',
	'set.k.oauth.error_response_format': 'エラー応答の形式',
	'set.k.oauth.error_response_format.oauth': 'OAuth の標準形式',
	'set.k.oauth.error_response_format.problem_details': 'Problem Details（RFC 7807）',
	'set.k.oauth.error_id_mode': 'エラー ID を付ける場面',
	'set.k.oauth.error_id_mode.desc': '問い合わせのときにログと照らし合わせるための ID です。',
	'set.k.oauth.error_id_mode.all': 'すべてのエラー',
	'set.k.oauth.error_id_mode.5xx': 'サーバー側のエラー（5xx）だけ',
	'set.k.oauth.error_id_mode.security_only': 'セキュリティに関するエラーだけ',
	'set.k.oauth.error_id_mode.none': '付けない',
	'set.k.oauth.error_locale': 'エラーの説明の言語',
	'set.k.oauth.error_locale.en': '英語',
	'set.k.oauth.error_locale.ja': '日本語',
	'set.k.device_flow.expires_in': 'デバイスフロー：コードの有効期間',
	'set.k.device_flow.expires_in.desc':
		'テレビなどの端末に表示したコードを使える時間です。変更後に発行するコードから反映されます。',
	'set.k.device_flow.user_code_charset': 'デバイスフロー：コードに使う文字',
	'set.k.device_flow.user_code_charset.desc':
		'使う文字が少ないほど、長いコードが必要です。英数字は 7 文字、子音だけは 8 文字、数字だけは 11 文字以上にしてください。',
	'set.k.device_flow.user_code_charset.BASE31': '英数字（紛らわしい文字を除く）',
	'set.k.device_flow.user_code_charset.BASE20': '英字の子音だけ',
	'set.k.device_flow.user_code_charset.NUMERIC': '数字だけ',
	'set.k.device_flow.user_code_length': 'デバイスフロー：コードの長さ（文字数）',
	'set.k.device_flow.poll_interval': 'デバイスフロー：端末が確認する間隔',
	'set.k.device_flow.max_poll_count': 'デバイスフロー：端末が確認できる回数',
	'set.k.device_flow.max_poll_count.desc':
		'この回数を超えると、コードが無効になります。間隔を守る端末に必要な回数のほうが多ければ、そちらを使います。',
	'set.k.device_flow.slow_down_increment': 'デバイスフロー：早すぎる確認のたびに延ばす間隔',
	'set.k.device_flow.slow_down_increment.desc':
		'5 秒以上にします（RFC 8628）。一般的な端末は 5 秒ずつ延ばすので、特別な理由がなければ 5 秒のままにしてください。',
	'set.k.device_flow.min_expires_in': 'デバイスフロー：有効期間の下限',
	'set.k.device_flow.max_expires_in': 'デバイスフロー：有効期間の上限',
	'set.k.device_flow.min_interval': 'デバイスフロー：確認の間隔の下限',
	'set.k.device_flow.max_interval': 'デバイスフロー：確認の間隔の上限',
	'set.k.ciba.expires_in': 'CIBA：リクエストの有効期間',
	'set.k.ciba.expires_in.desc':
		'別の端末での承認を待つ時間です。アプリが時間を指定しなかったときに使います。',
	'set.k.ciba.binding_message_required': 'CIBA：確認メッセージ（binding_message）を必須にする',
	'set.k.ciba.binding_message_required.desc':
		'承認する人に見せるメッセージがないリクエストを断ります。',
	'set.k.ciba.user_code_enabled': 'CIBA：ユーザーコードを受け付ける',
	'set.k.ciba.user_code_enabled.desc':
		'コードは承認する人に表示されますが、Authrim は正しいかどうかを確かめません。オフの間は、コード付きのリクエストを断ります。',
	'set.k.ciba.poll_interval': 'CIBA：アプリが確認する間隔',
	'set.k.ciba.max_poll_count': 'CIBA：アプリが確認できる回数',
	'set.k.ciba.max_poll_count.desc':
		'この回数を超えると、リクエストが無効になります。間隔を守るアプリに必要な回数のほうが多ければ、そちらを使います。',
	'set.k.ciba.slow_down_increment': 'CIBA：早すぎる確認のたびに延ばす間隔',
	'set.k.ciba.slow_down_increment.desc':
		'5 秒以上にします。一般的なアプリは 5 秒ずつ延ばすので、特別な理由がなければ 5 秒のままにしてください。',
	'set.k.ciba.min_expires_in': 'CIBA：有効期間の下限',
	'set.k.ciba.max_expires_in': 'CIBA：有効期間の上限',
	'set.k.ciba.min_interval': 'CIBA：確認の間隔の下限',
	'set.k.ciba.max_interval': 'CIBA：確認の間隔の上限',
	'set.k.ciba.max_binding_message_length': 'CIBA：確認メッセージの長さの上限（文字数）',
	'set.k.ciba.ping_notification_timeout_ms': 'CIBA：ping 通知の応答を待つ時間',
	'set.k.ciba.ping_notification_timeout_ms.desc':
		'承認する人は、この応答が返るまで画面で待ちます。長くしすぎないでください。',
	'set.k.ciba.push_notification_timeout_ms': 'CIBA：push 通知の応答を待つ時間',
	'set.k.dcr.enabled': 'アプリの動的登録（DCR）を受け付ける',
	'set.k.dcr.enabled.desc':
		'アプリが /register から自分を登録できるようにします。オフの間は、すべて断ります。',
	'set.k.dcr.require_initial_access_token': '動的登録に初回アクセストークンを求める',
	'set.k.dcr.require_initial_access_token.desc':
		'オフにすると、だれでもアプリを登録できるようになります。',
	'set.k.dcr.scope_restriction_enabled': '動的登録したアプリのスコープを登録時のものに限る',
	'set.k.dcr.allow_duplicate_software_id': '動的登録で software_id の重複を認める',
	'set.k.dcr.default_audience': '動的登録したアプリの既定の audience',
	'set.k.dcr.default_audience.desc':
		'宛先を指定せずに登録した、クライアントクレデンシャルや CIBA のアプリに付けます。登録済みのアプリは変わりません。空欄にすると付けません。',
	'set.k.dcr.default_resource': '動的登録したアプリの既定の resource',
	'set.k.dcr.default_resource.desc':
		'宛先を指定せずに登録した、クライアントクレデンシャルや CIBA のアプリに付ける https の URI です。登録済みのアプリは変わりません。空欄にすると付けません。',
	'set.k.discovery.claims_supported': 'ディスカバリーに載せるクレーム',
	'set.k.discovery.claims_supported.desc':
		'カンマ区切りで指定します。空欄にすると、Authrim が発行できるクレームを載せます。',
	'set.k.discovery.acr_values_supported': 'ディスカバリーに載せる acr',
	'set.k.discovery.acr_values_supported.desc': 'カンマ区切りで指定します。',
	'set.k.oauth.token_endpoint_auth_methods_supported':
		'ディスカバリーに載せるクライアント認証の方式',
	'set.k.feature.enable_ai_scopes': 'ディスカバリーに AI 用のスコープを載せる',
	'set.k.feature.enable_ai_scopes.desc': 'ai:read、ai:write、ai:execute、ai:admin を載せます。',

	// Applications, access control
	'set.k.feature.enable_sd_jwt': 'SD-JWT の ID トークンを発行する',
	'set.k.feature.enable_sd_jwt.desc':
		'求めたアプリに、項目を選んで開示できる ID トークン（RFC 9901）を発行します。',
	'set.k.feature.enable_policy_logging': '権限の判定をログに残す',
	'set.k.feature.enable_policy_logging.desc':
		'だれの、どの権限を、どのルールで判定したかを記録します。',
	'set.k.feature.enable_policy_embedding': 'アクセストークンに権限を入れる',
	'set.k.limits.max_embedded_permissions': 'アクセストークンに入れる権限の上限',
	'set.k.limits.max_resource_permissions': 'ユーザーごとのリソース権限の上限',
	'set.k.limits.check_api_batch_size': 'Check API で一度に確認できる数',
	'set.k.feature.enable_ai_ephemeral_auth': 'AI 用の一時的なテナントプロファイルを認める',
	'set.k.feature.enable_custom_claim_schemas': 'カスタムクレームをアプリに渡す',
	'set.k.feature.enable_custom_claim_schemas.desc':
		'スキーマで定義したクレームを、ID トークン・UserInfo・デジタル証明書に入れます。',
	'set.k.feature.enable_custom_claim_schemas_introspection':
		'カスタムクレームをイントロスペクションでも返す',
	'set.k.feature.enable_custom_claims': 'トークンクレームのルールを適用する',
	'set.k.feature.enable_custom_claims.desc':
		'ルールで作ったクレームを、アクセストークンに入れます。',
	'set.k.limits.custom_claim_schemas_max_per_target': '一度に渡すカスタムクレームの上限',
	'set.k.limits.max_custom_claims': 'ID トークンに入れるカスタムクレームの上限',

	// Users
	'set.k.account-lifecycle.guest.deletion_enabled': 'ゲストのアカウントを自動で削除する',
	'set.k.account-lifecycle.guest.deletion_enabled.desc':
		'オンにした後に作られたゲストが対象です。すでにあるアカウントは削除されません。',
	'set.k.account-lifecycle.guest.deletion_after_days': 'ゲストを削除するまでの日数',
	'set.k.account-lifecycle.guest.deletion_after_days.desc':
		'最後に使った日ではなく、作られた日から数えます。',
	'set.k.account-lifecycle.guest.upgrade_enabled': 'ゲストの本登録を認める',
	'set.k.account-lifecycle.guest.upgrade_enabled.desc':
		'ゲストが、同じアカウントのままログイン方法を登録できるようにします。',
	'set.k.account-lifecycle.guest.upgrade_hold_minutes': '本登録中のゲストの削除を待つ時間（分）',
	'set.k.account-lifecycle.registration.cleanup_enabled': '終わらなかった新規登録を削除する',
	'set.k.account-lifecycle.registration.cleanup_enabled.desc':
		'途中でやめた登録のアカウントを、期限が過ぎたら削除します（6 時間ごと）。',
	'set.k.account-lifecycle.registration.pending_ttl_hours':
		'終わらなかった新規登録を削除するまでの時間（時間）',
	'set.k.account-lifecycle.registration.pending_ttl_hours.desc':
		'削除されると、同じメールアドレスでもう一度登録できます。',
	'set.k.account-lifecycle.registration.cleanup_max_per_run':
		'終わらなかった新規登録を一度に削除する数',
	'set.k.account-lifecycle.registration.cleanup_time_budget_seconds':
		'終わらなかった新規登録の削除にかける時間（秒）',
	'set.k.account-lifecycle.deletion.tombstone_retention_days': 'アカウントを削除した記録の保持日数',
	'set.k.account-lifecycle.deletion.tombstone_retention_days.desc':
		'いつ、だれが、なぜ削除したかの記録です。変更後に削除するアカウントから反映されます。',
	'set.k.account-lifecycle.deletion.block_reregistration': '削除したメールアドレスでの再登録を断る',
	'set.k.account-lifecycle.deletion.block_reregistration.desc':
		'削除の記録を保持している間、同じメールアドレスでの新規登録と、管理者によるアカウント作成を断ります。削除済みであることは、相手に伝えません。',
	'set.k.credential-enrolment.link_ttl_seconds': 'パスキー登録リンクの有効期間（秒）',
	'set.k.credential-enrolment.link_ttl_seconds.desc':
		'管理者が発行したリンクを使える時間です。短いほど安全です。',
	'set.k.credential-enrolment.min_issued_at_ms':
		'この時刻より前に発行したパスキー登録リンクを断る（ミリ秒）',
	'set.k.credential-enrolment.min_issued_at_ms.desc':
		'1970 年 1 月 1 日（UTC）からのミリ秒で指定します。別のデータセンターへ移した後に、以前のリンクを使えなくするためのものです。0 にすると断りません。',
	'set.k.support_ops.allow_self_approval': 'サポート操作：自分の申請を自分で承認できる',
	'set.k.support_ops.allow_self_approval.desc':
		'2 人で確認する運用では、オフのままにしてください。',
	'set.k.support_ops.duty_separation': 'サポート操作：役割の分け方',
	'set.k.support_ops.duty_separation.requester_approver': '申請と承認を分ける',
	'set.k.support_ops.duty_separation.requester_approver_executor': '申請・承認・実行を分ける',

	// Customization
	'set.k.tenant.logo_uri': 'テナントのロゴの URL',
	'set.k.login-ui.brand_name': 'ブランド名',
	'set.k.login-ui.header_name': 'ヘッダーに出す名前',
	'set.k.login-ui.logo_url': 'ログイン画面のロゴの URL',
	'set.k.login-ui.logo_display': 'ロゴの表示',
	'set.k.login-ui.logo_display.auto': '画像があれば画像、なければ文字',
	'set.k.login-ui.logo_display.image': '画像',
	'set.k.login-ui.logo_display.text': '文字',
	'set.k.login-ui.logo_display.hidden': '表示しない',
	'set.k.login-ui.favicon_url': 'ファビコンの URL',
	'set.k.login-ui.brand_panel_title': 'ブランドパネルの見出し',
	'set.k.login-ui.brand_panel_text': 'ブランドパネルの文章',
	'set.k.login-ui.supported_locales': 'ログイン画面で選べる言語',
	'set.k.login-ui.default_locale': 'ログイン画面の既定の言語',
	'set.k.login-ui.primary_locales': '先頭に並べる言語',
	'set.k.login-ui.show_english_language_names': '言語名に英語を添える',
	'set.k.login-ui.custom_blocks': 'カスタムコンテンツ',
	'set.k.login-ui.lite_mode': '軽量ログイン画面',
	'set.k.login-ui.lite_mode.off': '使わない',
	'set.k.login-ui.lite_mode.always': '常に使う',
	'set.k.login-ui.lite_logo': '軽量ログイン画面のロゴ',
	'set.k.feature.enable_flow_engine': 'フローエンジンを使う',
	'set.k.feature.enable_flow_engine.desc':
		'ログイン画面の流れをサーバーで組み立てます。オフの間は、標準の OIDC の流れを使います。',
	'set.k.tenant.ui_base_url': 'ログイン画面の URL',
	'set.k.tenant.ui_base_url.desc':
		'ログイン画面を別の場所で動かすときに指定します。発行者のオリジンか、許可されたオリジンだけを使えます。アプリに固有の URL があれば、そちらを優先します。',
	'set.k.tenant.ui_login_path': 'ログインページのパス',
	'set.k.tenant.ui_consent_path': '同意ページのパス',
	'set.k.tenant.ui_reauth_path': '再認証ページのパス',
	'set.k.tenant.ui_error_path': 'エラーページのパス',
	'set.k.tenant.ui_device_path': 'デバイスコード入力ページのパス',
	'set.k.tenant.ui_device_authorize_path': 'デバイス承認ページのパス',
	'set.k.tenant.ui_logout_complete_path': 'ログアウト処理ページのパス',
	'set.k.tenant.ui_logged_out_path': 'ログアウト後のページのパス',
	'set.k.tenant.ui_register_path': '新規登録ページのパス',
	'set.k.self-service.account_page_enabled': 'アカウントページを使う',
	'set.k.self-service.account_page_enabled.desc':
		'利用者が自分のプロフィールやログイン方法を管理するページを公開します。',
	'set.k.self-service.account_page_path': 'アカウントページのパス',
	'set.k.self-service.reauth_ttl_seconds': '再認証なしでログイン方法を変えられる時間（秒）',
	'set.k.self-service.reauth_ttl_seconds.desc':
		'ログインしてからこの時間が過ぎると、パスキーの登録やメールアドレスの変更の前に再認証を求めます。短いほど安全です。',
	'set.k.login-entry.post_login_behavior': 'ログイン後に開くページ',
	'set.k.login-entry.post_login_behavior.desc':
		'アプリを経由せず、ログイン画面に直接ログインしたときの行き先です。アプリからのログインは、これまでどおりアプリに戻ります。',
	'set.k.login-entry.post_login_behavior.home': 'ホーム',
	'set.k.login-entry.post_login_behavior.account': 'アカウントページ',
	'set.k.login-entry.post_login_behavior.custom_url': '指定した URL',
	'set.k.login-entry.post_login_behavior.app_login': 'OIDC のアプリ',
	'set.k.login-entry.post_login_behavior.saml_login': 'SAML のサービスプロバイダー',
	'set.k.login-entry.post_login_redirect_url': 'ログイン後に開く URL',
	'set.k.login-entry.post_login_redirect_url.desc':
		'行き先が「指定した URL」のときに使います。パスか、信頼するオリジンの https の URL を指定します。',
	'set.k.login-entry.app_login_client_id': 'ログイン後に開くアプリのクライアント ID',
	'set.k.login-entry.app_login_redirect_uri': 'ログイン後に開くアプリの redirect_uri',
	'set.k.login-entry.app_login_redirect_uri.desc': 'アプリに登録済みの redirect_uri を指定します。',
	'set.k.login-entry.app_login_final_return_to': 'ログイン後に開くアプリの中の行き先',
	'set.k.login-entry.app_login_final_return_to.desc':
		'アプリに state で渡すパスか URL です。空欄でもかまいません。',
	'set.k.login-entry.app_login_scope': 'ログイン後に開くアプリのスコープ',
	'set.k.login-entry.saml_login_sp_entity_id':
		'ログイン後に開くサービスプロバイダーのエンティティ ID',
	'set.k.login-entry.saml_login_relay_state': 'ログイン後に開くサービスプロバイダーへの RelayState',
	'set.k.login-entry.saml_login_relay_state.desc':
		'ログイン後に開くページなどを、80 バイト以内で指定します。空欄でもかまいません。',
	'set.k.security.trusted_redirect_origins': 'ログイン後の移動先として信頼するオリジン',
	'set.k.security.trusted_redirect_origins.desc': 'https のオリジンをカンマ区切りで指定します。',

	// Monitoring, integrations, compliance
	'set.k.diagnostic-logging.enabled': '診断ログを記録する',
	'set.k.diagnostic-logging.enabled.desc':
		'不具合の調査や適合性テストのための、詳しいログを残します。',
	'set.k.diagnostic-logging.log_level': '記録するログのレベル',
	'set.k.diagnostic-logging.log_level.desc': '選んだレベル以上のログを記録します。',
	'set.k.diagnostic-logging.log_level.debug': 'デバッグ',
	'set.k.diagnostic-logging.log_level.info': '情報',
	'set.k.diagnostic-logging.log_level.warn': '警告',
	'set.k.diagnostic-logging.log_level.error': 'エラー',
	'set.k.diagnostic-logging.http_request_enabled': 'HTTP リクエストを記録する',
	'set.k.diagnostic-logging.http_response_enabled': 'HTTP レスポンスを記録する',
	'set.k.diagnostic-logging.token_validation_enabled': 'ID トークンの検証の過程を記録する',
	'set.k.diagnostic-logging.auth_decision_enabled': '認証の結果と理由を記録する',
	'set.k.diagnostic-logging.filter_pii': '診断ログの個人情報を伏せる',
	'set.k.diagnostic-logging.filter_pii.desc':
		'「すべて残す」で保存するログのメールアドレス、電話番号、名前、IP アドレスを伏せます。調査に必要なときだけオフにしてください。',
	'set.k.diagnostic-logging.storage_mode.default': '診断ログに残す内容',
	'set.k.diagnostic-logging.storage_mode.default.full': 'すべて残す',
	'set.k.diagnostic-logging.storage_mode.default.masked': '個人情報を伏せて残す',
	'set.k.diagnostic-logging.storage_mode.default.minimal': '最小限だけ残す',
	'set.k.diagnostic-logging.storage_mode.by_client': 'アプリごとの診断ログに残す内容',
	'set.k.diagnostic-logging.retention_days': '診断ログの保持日数',
	'set.k.diagnostic-logging.sdk_ingest_enabled': 'アプリの SDK から診断ログを受け取る',
	'set.k.diagnostic-logging.merged_output_enabled':
		'サーバーと SDK の診断ログを 1 つにまとめて書き出す',
	'set.k.diagnostic-logging.merged_output_enabled.desc':
		'同じセッションのログを時刻順に並べ、どちらが書いたログかも示します。',
	'set.k.diagnostic-logging.output_format': '診断ログの形式',
	'set.k.diagnostic-logging.output_format.json': 'JSON',
	'set.k.diagnostic-logging.output_format.jsonl': 'JSON Lines',
	'set.k.diagnostic-logging.output_format.text': 'テキスト',
	'set.k.diagnostic-logging.token_hash_prefix_length':
		'診断ログに出すトークンのハッシュの長さ（文字数）',
	'set.k.diagnostic-logging.http_safe_headers': '診断ログに残す HTTP ヘッダー',
	'set.k.diagnostic-logging.http_safe_headers.desc':
		'カンマ区切りで指定します。Authorization と Cookie は残しません。',
	'set.k.diagnostic-logging.http_body_schema_aware': '診断ログに残す本文を、既知の項目に絞る',
	'set.k.dr-backup.storage_destination_id': 'バックアップの保存先の ID',
	'set.k.plugin.enabled': '外部プラグインの実行を認める',
	'set.k.plugin.enabled.desc':
		'独自に追加したプラグインのコードを、このテナントで動かせるようにします。組み込みのメール・CAPTCHA・認証アプリには影響しません。',
	'set.k.tenant.audit_profile_id': '監査プロファイルの ID',
	'set.k.tenant.audit_profile_id.desc': '空欄にすると、環境の既定のプロファイルを使います。',
	'set.k.tenant.residency_profile_id': 'データ所在地プロファイルの ID',
	'set.k.tenant.residency_profile_id.desc': '空欄にすると、環境の既定のプロファイルを使います。'
} as const;

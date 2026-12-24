/** Custom domains: Settings → Custom domains and Platform → Tenants → Custom domains. */
export const jaDomains = {
	'set.page.domains': 'カスタムドメイン',
	'set.section.domainsOrigins': '受け付けるドメインとオリジン',
	'set.section.domainsOrigins.desc': 'このテナントが受け付けるホスト名です。',
	'set.section.domainsOrigins.advanced':
		'発行者の識別子、ブラウザーのオリジン、サービスアプリへの転送',
	'set.k.tenant.allowed_domains': '受け付けるホスト名',
	'set.k.tenant.allowed_domains.desc':
		'カンマ区切りで、完全に一致するホスト名を指定します。空欄の場合は、発行者（iss）のホスト名だけを受け付けます。',
	'set.k.tenant.allowed_identifiers': '受け付ける発行者・検証者の識別子',
	'set.k.tenant.allowed_identifiers.desc':
		'カンマ区切りで、完全に一致する識別子を指定します。空欄の場合は、このテナントの発行者の識別子だけを受け付けます。',
	'set.k.tenant.allowed_origins': '許可するブラウザーのオリジン（CORS）',
	'set.k.tenant.allowed_origins.desc':
		'Direct Auth API を呼び出せるオリジンを、カンマ区切りで指定します。ワイルドカードも使えます（例: https://*.pages.dev）。空欄の場合は、発行者のオリジンを許可します。',
	'set.k.service-site.fallback_enabled': 'ほかのパスをサービスアプリに渡す',
	'set.k.service-site.fallback_enabled.desc':
		'Authrim が使わないパスへのリクエストを、ルーターに SERVICE_SITE として接続したサービスアプリの Worker に渡します。',
	'dom.addresses': 'ホスト名',
	'dom.all.title': 'ホスト名とテナント',
	'dom.all.desc':
		'どのホスト名がどのテナントに届くかの一覧です。主ドメインは、そのテナントが発行するトークンの発行者（iss）になります。',
	'dom.all.emptyBody': 'どのテナントも既定のアドレスで動いています。',
	'dom.col.tenant': 'テナント',
	'dom.f.tenantPlaceholder': 'テナントを選択',
	'dom.f.tenantRequired': 'テナントを選んでください',
	'dom.unavailable': 'この環境では、テナントをまたぐドメインの一覧を使えません'
} as const;

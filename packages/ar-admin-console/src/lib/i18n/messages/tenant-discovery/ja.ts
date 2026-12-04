/**
 * プラットフォーム → テナント → テナント判定（`pages/tenant-discovery`）の文言。
 * 設定項目そのものの名前は `settings/ja.ts`（`set.k.login-entry.*`、`set.k.tenant-discovery-ui.*`）。
 */
export const jaTenantDiscovery = {
	'td.page.desc':
		'リクエストがどのテナントのものかをどう判定するか、そして判定できないときに共通の入口で人にどうテナントを探させるかです。',

	'td.order.title': '判定の順序',
	'td.order.desc':
		'ホスト名を上から順に調べ、最初に当たった規則で決まります。あとの規則は見ません。',
	'td.order.step.ui_host.title': '共通のログイン画面のホスト',
	'td.order.step.ui_host.body':
		'共通のログイン画面やテナント探しの画面のアドレスは、どのテナントも指しません。開いた人は共通の入口にいます。',
	'td.order.step.naked_domain.title': '基本ドメインそのもの',
	'td.order.step.naked_domain.body':
		'基本ドメインだけのアドレスが代表テナントを指すかどうかは、デプロイ時の設定（NAKED_DOMAIN_AS_ISSUER）で決まります。既定では「見つからない」になります。',
	'td.order.step.subdomain.title': 'テナント自身のアドレス（基本ドメインの下）',
	'td.order.step.subdomain.body':
		'基本ドメインの直下のラベルがテナント ID です（例: acme.{base} → acme）。2 段以上のラベルは拒否されます。基本ドメインの下のアドレスではカスタムドメインを見ません。',
	'td.order.step.custom_domain.title': 'カスタムドメイン',
	'td.order.step.custom_domain.body':
		'それ以外のホスト名は、テナントに登録したカスタムドメインと照合します。「有効」になっているものだけが使われ、検証待ちや失敗のものは一致しても使われません。',
	'td.order.where': '設定場所',
	'td.order.where.tenants': 'テナント一覧',
	'td.order.then':
		'テナントが決まると、そのテナントのログイン画面が開きます。共通の入口に来た人は、下の「テナントの探し方」の設定に従ってテナントを探します。',
	'td.order.now': '現在',
	'td.order.where.deployment': 'デプロイ時に決まります（コンソールからは変更できません）',
	'td.order.where.deploymentOrSetting':
		'デプロイ時に決まります（UI_URL / ADMIN_UI_URL。コンソールからは変更できません）。ここに表示するのはテナント情報が案内するログイン URL で、プラットフォーム設定 tenant.ui_base_url があればそちらになります（Admin API のみ。この設定は案内先を変えるだけで、判定に使うホストは変わりません）',
	'td.order.where.domains': '各テナントの詳細 → カスタムドメイン（テナント一覧から開きます）',
	'td.order.naked.tenant': '→ 代表テナント {tenant} を指します（NAKED_DOMAIN_AS_ISSUER が有効）',
	'td.order.naked.unknown': '代表テナントを指すかどうかは不明です',
	'td.order.adminHosts': '管理コンソールのホスト',
	'td.order.noTenants': '稼働中のテナントがありません',
	'td.order.more': '他 {n} 件',
	'td.order.then.where': '設定 → 一般（テナントが決まった後の振る舞い）',

	'td.env.unknown': '不明',
	'td.env.none': 'なし',
	'td.env.single.title': 'この環境はテナントが 1 つです',
	'td.env.single.body':
		'テナントごとのアドレスがないため、どのホスト名でもその 1 つのテナントになります。テナント探しの画面は使われません。基本ドメインを設定して複数テナントにすると、ここの判定が働きます。',
	'td.env.noPreview.title': 'この環境の判定は表示できません',
	'td.env.noPreview.body':
		'テナント一覧とカスタムドメインの読み取りにはシステム管理者の権限が必要です。下の設定は、設定の権限に応じて表示します。',
	'td.env.loadFailed.title': 'この環境の情報を読み込めませんでした',
	'td.env.loadFailed.body':
		'テナントやカスタムドメインの一覧を読めなかったため、ホスト名の試行は読めた範囲だけで答えます。',
	'td.env.retry': '再読み込み',

	'td.try.title': 'ホスト名で試す',
	'td.try.desc':
		'人が開くアドレスを入れると、上の順序でどこに当たり、どのテナントになるかを示します。設定は変わりません。',
	'td.try.label': 'ホスト名または URL',
	'td.try.placeholder': '例: acme.{base}',
	'td.try.placeholderNoBase': '例: login.example.com',
	'td.try.hint': 'スキーム・パス・ポートは無視します。大文字小文字は区別しません。',
	'td.try.empty': 'ホスト名を入れると、ここに判定の結果が出ます。',
	'td.try.trace': '調べた順序',
	'td.try.step.matched': 'ここで決まった',
	'td.try.step.passed': '当たらず次へ',
	'td.try.step.skipped': '見ない',
	'td.try.step.unknown': 'この画面では分からない',
	'td.try.resultTitle': '結果',
	'td.try.result.invalid.empty': 'ホスト名を入れてください。',
	'td.try.result.invalid.format':
		'ホスト名の形式が正しくありません。英数字とハイフンをドットでつないだ形にしてください。',
	'td.try.result.single_tenant': 'テナント {tenant} になります（この環境はテナントが 1 つです）。',
	'td.try.result.admin_ui':
		'管理コンソールのホストです。予約されたアドレスで、テナントにはなりません。',
	'td.try.result.common_entry':
		'共通の入口です。テナントはまだ決まっておらず、人がテナントを探します。',
	'td.try.result.tenant.subdomain':
		'テナント {tenant} になります。基本ドメインの直下のラベルが ID と一致しました。',
	'td.try.result.tenant.naked_domain':
		'テナント {tenant} になります。基本ドメインそのものが代表テナントの発行者です。',
	'td.try.result.tenant.custom_domain':
		'テナント {tenant} になります。有効なカスタムドメインとして登録されています。',
	'td.try.result.tenant.unknownName': 'ID {id}（一覧にないテナント）',
	'td.try.result.naked_domain':
		'基本ドメインそのものです。デプロイ時の設定次第で、代表テナントになるか「見つからない」になります。この画面からは分かりません。',
	'td.try.result.invalid.sub_subdomain':
		'受け付けません（400）。基本ドメインの下に 2 段以上のラベルがあるアドレスは不正な形式として拒否されます。',
	'td.try.result.not_found.unknown_tenant':
		'見つかりません（404）。ID {id} のテナントはありません。',
	'td.try.result.not_found.domain_inactive':
		'見つかりません（404）。{host} はテナント {tenant} に登録されていますが、まだ有効になっていません（状態: {status}）。有効になると使えます。',
	'td.try.result.not_found.no_domain':
		'見つかりません（404）。このホスト名はどのテナントにも登録されていません。カスタムドメインとして登録すると使えます。',
	'td.try.result.unknown.base_domain':
		'判定できません。基本ドメインが読み取れなかったため、どの規則が当たるか分かりません。「再読み込み」で読み直してください。',
	'td.try.result.unknown.domains':
		'判定できません。カスタムドメインの一覧が読み取れなかったため、このホスト名が登録されているかどうか分かりません。',
	'td.try.tenantState': 'テナントの状態: {state}',
	'td.try.tenantStateWarning':
		'このテナントは「有効」ではないため、このアドレスへの要求は「見つかりません（404）」になります。有効に戻すと使えます。',
	'td.try.visitor': 'このアドレスの /login を開いた人が見るもの',
	'td.try.visitor.tenant_login': 'そのテナントのログイン画面がそのまま開きます。',
	'td.try.visitor.discover_first':
		'先に共通のテナント探しの画面へ送られます（「先にテナントを探させる」がオン）。',
	'td.try.visitor.discover': '共通のテナント探しの画面が開きます。',
	'td.try.visitor.discover_skipped':
		'有効なテナントが 1 つなので、通常はテナント探しを飛ばしてそのログイン画面が開きます（実行時にそのテナントへ到達できることを確かめてから飛ばします）。',
	'td.try.visitor.error': 'エラーになります。ログイン画面は開きません。',
	'td.try.visitor.no_login_ui':
		'この環境はログイン UI を動かしていないため、/login は見つかりません（404）。',
	'td.try.visitor.admin_ui':
		'管理コンソールの予約ホストです。/login はパスのプロキシが有効な場合だけログイン UI が受け持ちます。この画面からは分かりません。',
	'td.try.visitor.unknown': 'デプロイ時の設定次第です。',
	'td.try.visitor.settings_unknown': '保存された設定が読み取れなかったため、分かりません。',
	'td.try.visitorNote':
		'プラットフォームの設定で答えています。「テナント上書き」をオンにしているテナントは、自身のアドレスで別の動きになることがあります。',
	'td.try.behaviourUnsaved': '保存前の変更は反映しません。保存した設定で答えます。',

	'td.method.email_exact': 'メールアドレス',
	'td.method.email_exact.desc': 'メールアドレスからテナントを見つけます。',
	'td.method.tenant_code': 'テナントコード',
	'td.method.tenant_code.desc': 'テナントコードを入力してテナントを指定します。',
	'td.method.tenant_slug': 'テナントスラッグ',
	'td.method.tenant_slug.desc':
		'テナントのスラッグ（アドレスに使う短い名前）を入力して指定します。',
	'td.method.wayf': 'テナントを一覧から選ぶ',
	'td.method.wayf.desc': '有効なテナントの名前を一覧にして、選んでもらいます。',
	'td.method.none':
		'少なくとも 1 つの探し方をオンにしてください。どれもないと、誰もテナントを見つけられません。',
	'td.method.emailOff':
		'メールアドレスだけがオンですが、「メールの照合方法」が「使わない」のため、実際には探し方がありません。別の探し方をオンにするか、メールの照合方法を変えてください。',
	'td.method.manualOnly':
		'「自動では決めない」のときは、テナントコード・スラッグ・一覧のどれかが必要です。メールアドレスだけでは誰も進めません。'
} as const;

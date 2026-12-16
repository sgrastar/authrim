/**
 * 設定 → クレデンシャル発行（`pages/credential-issuance`）の文言。エンドユーザーへの本人確認
 * クレデンシャルの発行設定、事前承認方式のスイッチ、ウォレット種別ごとの一括失効。
 */
export const jaCredentialIssuance = {
	'ci.page.desc':
		'エンドユーザーに本人確認クレデンシャルを発行するかどうか、発行できるロールと鍵の保管レベルを設定します。管理者用クレデンシャルの発行には影響しません。',
	'ci.noAccess': 'クレデンシャル発行の設定を表示する権限がありません。',
	'ci.loadFailed': '設定を読み込めませんでした。',
	'ci.unreadable.title': '設定を読み取れません',
	'ci.unreadable.body':
		'保存されている設定を読み取れないため、ここでは変更できません。しばらくしてからもう一度お試しください。続く場合は運用担当者に連絡してください。',
	'ci.readOnly': '設定を変更する権限（admin:settings:write）がないため、内容の確認のみできます。',
	'ci.unset': 'まだ保存されていません。既定の設定（発行は無効）が適用されています。',
	'ci.updated': '最終更新',

	'ci.eu.title': 'エンドユーザー向け発行',
	'ci.eu.desc':
		'ウォレットアプリが、サインイン済みのエンドユーザーに本人確認クレデンシャルを発行できるようにします。',
	'ci.eu.enable.label': 'エンドユーザーへの発行を有効にする',
	'ci.eu.enable.desc': 'オンにすると、条件を満たすエンドユーザーに発行できます。',
	'ci.eu.roles.label': '発行できるロール',
	'ci.eu.roles.placeholder': 'ロール名で検索',
	'ci.eu.roles.hint':
		'未指定のときは制限なしで、発行条件を満たすすべてのユーザーが対象です。指定すると、そのロールを持つユーザーだけが対象です。',
	'ci.eu.roles.deleted': '{id}（削除されたロール）',
	'ci.eu.storage.label': '鍵の保管レベルの下限',
	'ci.eu.storage.hint':
		'選んだレベル以上で鍵を保管するウォレットだけを受け付けます。下げるほど、対応できるウォレットが増えます。',
	'ci.storage.basic': 'Basic（最も低い）',
	'ci.storage.enhancedBasic': 'Enhanced-basic',
	'ci.storage.moderate': 'Moderate',
	'ci.storage.high': 'High（最も高い・既定）',
	'ci.fapi.on.title': 'FAPI 設定がオンです',
	'ci.fapi.on.body':
		'このテナントの FAPI 設定がオンの間は、ウォレットの認証が拒否されます。エンドユーザー向け発行を有効にしても使えません。FAPI 設定をオフにするまで、発行は利用できません。',
	'ci.fapi.unknown':
		'テナントの FAPI 設定がオンの間は、ウォレットの認証が拒否され、エンドユーザー向け発行は使えません。FAPI 設定を確認してください。',
	'ci.saved': '設定を保存しました。',
	'ci.err.conflict':
		'ほかの管理者が先に設定を変更しました。最新の内容を読み込み直しました。確認してから、もう一度保存してください。',
	'ci.err.invalid': '設定の内容が正しくありません。ロールが削除されていないか確認してください。',
	'ci.err.forbidden': 'この設定を変更する権限がありません。',
	'ci.disable.title': 'エンドユーザー向け発行を無効にしますか？',
	'ci.disable.body':
		'無効にすると、このテナントで発行済みのエンドユーザー用クレデンシャルはすべて失効します。失効は数分以内に順次行われ、取り消せません。',
	'ci.disable.confirm': '無効にして保存',

	'ci.pre.title': '事前承認方式での発行',
	'ci.pre.desc': 'オファーと事前承認コードで発行する従来の方式です。HAIP には対応していません。',
	'ci.pre.enable.label': '事前承認方式を有効にする',
	'ci.pre.enable.desc': '既定はオフです。HAIP ではないため、必要な場合だけオンにしてください。',

	'ci.rv.title': 'ウォレット種別ごとの一括失効',
	'ci.rv.desc':
		'特定のウォレットアプリに発行したエンドユーザー用クレデンシャルを、まとめて失効します。ウォレットに問題が見つかったときに使います。',
	'ci.rv.wallet.label': 'ウォレット',
	'ci.rv.wallet.placeholder': 'ウォレットを選択',
	'ci.rv.option': '{clientId}（{count} 件）',
	'ci.rv.empty': '発行済みのクレデンシャルを持つウォレットはありません。',
	'ci.rv.button': '一括失効…',
	'ci.rv.confirm.title': '{clientId} のクレデンシャルを失効しますか？',
	'ci.rv.confirm.body':
		'このウォレットに発行した {count} 件のクレデンシャルを失効します。失効は数分以内に順次行われ、取り消せません。',
	'ci.rv.confirm.button': '{count} 件を失効',
	'ci.rv.queued':
		'失効を受け付けました。{count} 件のクレデンシャルは、約5分ごとの処理で順次失効します。',
	'ci.rv.err.expired':
		'確認の有効期限が切れたか、ウォレットが見つかりません。一覧を更新しました。最新の件数を確認して、もう一度実行してください。',
	'ci.saved.reloaded': '設定を保存しました。最新の設定を読み込み直しました。',
	'ci.narrow.title': '発行できる対象を絞り込みますか？',
	'ci.narrow.body':
		'対象から外れるユーザーが持つエンドユーザー用クレデンシャルは失効します。失効は数分以内に順次行われ、取り消せません。',
	'ci.narrow.confirm': '絞り込んで保存',
	'ci.pre.off.title': '事前承認方式を無効にしますか？',
	'ci.pre.off.body': '無効にすると、この方式で発行中のオファーと、コードの交換は拒否されます。',
	'ci.pre.off.confirm': '無効にして保存',
	'ci.eu.roles.needRead':
		'ロールを選ぶには、ロールの閲覧権限（admin:roles:read）が必要です。選択済みのロールは外せます。'
} as const;

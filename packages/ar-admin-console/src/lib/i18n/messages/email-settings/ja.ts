/**
 * カスタマイズ → メール設定（`pages/email-settings`）の文言。
 */
export const jaEmailSettings = {
	'es.configured': '設定済み',
	'es.source.kv': '設定画面で保存した値を使用',
	'es.source.env': '環境変数の値を使用',
	'es.source.default': '初期値を使用',
	'es.from': '送信元: {address}',
	'es.from.none': '送信元は未設定です',
	'es.providerSettings': '{name} の設定',
	'es.deliveries': '配信ログ',
	'es.failed': 'メール設定を読み込めませんでした',
	'es.capabilityOff':
		'プラットフォームの設定により、テナントではメール送信サービスの設定を変更できません。',
	'es.pluginsFailed':
		'プラグインの一覧を読み込めなかったため、使用できないサービスは表示していません。',
	'es.order.title': '送信に使う順番',
	'es.order.info': '1番目のサービスで送信し、失敗した場合は次のサービスを使います。',
	'es.order.none': '使用できるサービスがありません',
	'es.order.noneBody':
		'プラグインの画面でメール送信サービスを有効にし、必要な項目を設定してください。',
	'es.order.empty':
		'送信に使うサービスが選ばれていません。メールが送信されないことがあるため、サービスを追加して保存してください。',
	'es.unused.title': '使っていないサービス',
	'es.unavailable.title': '使用できないサービス',
	'es.reason.off': '無効になっています',
	'es.reason.missing': '設定が不足しています',
	'es.reason.other': '現在は使用できません',
	'es.missing': '未入力の項目: {fields}',
	'es.up': '{name} を上へ移動',
	'es.down': '{name} を下へ移動',
	'es.remove': '{name} を順番から外す',
	'es.add': '追加',
	'es.add.named': '{name} を追加',
	'es.moved': '{name} を{position}番目に移動しました',
	'es.added': '{name} を{position}番目に追加しました',
	'es.removed': '{name} を順番から外しました',
	'es.toast.saved': 'メール設定を保存しました',
	'es.error.capabilityOff':
		'プラットフォームの設定により、テナントでは変更できないため、保存できませんでした。',
	'es.error.forbidden': '変更する権限がないため、保存できませんでした。',
	'es.error.invalidProvider':
		'使用できなくなったサービスが含まれているため、保存できませんでした。ページを再読み込みしてください。',
	'es.error.generic':
		'保存できたことを確認できませんでした。ページを再読み込みして、現在の設定を確認してください。'
};

/**
 * The dialog that asks before a step-up: the operation's level and the checks it takes. Spread
 * into `../ja.ts`.
 */
export const jaStepUp = {
	'stepUp.register': '登録画面を開く',
	'stepUp.second_factor_missing.title': '2つ目の認証要素の登録が必要です',
	'stepUp.second_factor_missing.body':
		'この操作で利用できる2つ目の認証要素が登録されていません。プロフィールのセキュリティ設定でセキュリティキー、Keyring、または許可された認証アプリを登録してください。登録画面は別のタブで開きます。登録後、この画面でもう一度操作してください。',
	'stepUp.second_factor_unavailable.title': '認証要素の登録状況を確認できません',
	'stepUp.second_factor_unavailable.body':
		'登録状況を確認できなかったため、追加認証を開始しませんでした。時間をおいて、もう一度操作してください。',
	'stepUp.title': '追加の認証',
	'stepUp.body': 'この操作は {level} です。{factors}必要です。実施しますか？',
	'stepUp.factor.passkey': 'パスキー認証が 1 回',
	'stepUp.factor.second_factor':
		'2 つ目の要素（セキュリティキー、Keyring、認証アプリのいずれか）の確認が 1 回',
	'stepUp.factorJoin': '、',
	'stepUp.confirm': '認証する'
};

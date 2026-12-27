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
	'stepUp.factor.passkey': 'パスキー認証が 1 回',
	'stepUp.factor.second_factor':
		'2 つ目の要素（セキュリティキー、Keyring、認証アプリのいずれか）の確認が 1 回',
	'stepUp.factorJoin': '、',
	'stepUp.confirm': '認証する',
	'stepUp.level.L1': '本人確認',
	'stepUp.level.L2': '強い本人確認',
	'stepUp.level.L3': '2 人承認',
	'stepUp.body': 'この操作には{level}が必要です。{factors}必要です。実施しますか？',
	'stepUp.body.approvalNext':
		'この操作には{level}が必要です。{factors}必要です。その後、別の管理者に承認を申請します。実施しますか？',
	'stepUp.body.approved':
		'この操作は別の管理者が承認しました。実施するには{factors}必要です。実施しますか？',
	'stepUp.approval.ask.title': '承認を申請する',
	'stepUp.approval.ask.body':
		'この操作には 2 人承認が必要です。別の管理者が承認すると実施できます。',
	'stepUp.approval.ask.submit': '申請する',
	'stepUp.approval.note': '承認者へのメモ（任意）',
	'stepUp.approval.note.hint': '操作する理由など。承認者が読みます。',
	'stepUp.approval.operation': '操作',
	'stepUp.approval.expires': '申請の期限',
	'stepUp.approval.decidedBy': '判断した管理者',
	'stepUp.approval.waiting.title': '承認を待っています',
	'stepUp.approval.waiting.body':
		'閉じても申請は残ります。あとで同じ操作をすると、状況を確認できます。',
	'stepUp.approval.waiting.body.keepOpen':
		'承認されるまで、この画面を開いたままにしてください。閉じると、もう一度申請が必要になります。',
	'stepUp.approval.waiting.leave': '閉じて後で戻る',
	'stepUp.approval.withdraw': '申請を取り消す',
	'stepUp.approval.withdrawFailed': '申請を取り消せませんでした。',
	'stepUp.approval.unread': '状況を確認できませんでした。もう一度確認します。',
	'stepUp.approval.continue': '続ける',
	'stepUp.approval.denied.title': '申請は却下されました',
	'stepUp.approval.denied.body': '操作は実施していません。',
	'stepUp.approval.expired.title': '申請の期限が切れました',
	'stepUp.approval.expired.body':
		'期限までに承認されませんでした。もう一度操作すると、新しく申請できます。',
	'stepUp.approval.cancelled.title': '申請は取り消されました',
	'stepUp.approval.cancelled.body': '操作は実施していません。',
	'stepUp.approval.used.title': 'この承認は使用済みです',
	'stepUp.approval.used.body':
		'承認が使えるのは 1 回だけです。もう一度実施するには、新しく申請してください。',
	'stepUp.approval.stale.title': 'この承認は使えなくなりました',
	'stepUp.approval.stale.body':
		'承認した管理者に承認する権限がなくなったため、申請を取り消しました。もう一度操作して、申請し直してください。',
	'stepUp.approval.limit.title': '未処理の申請が多すぎます',
	'stepUp.approval.limit.body':
		'同時に出せる申請の上限に達しています。申請を取り消すか、判断されるまで待ってください。',
	'stepUp.approval.not_needed.title': '承認は不要になりました',
	'stepUp.approval.not_needed.body':
		'今は 2 人承認の対象ではありません。ご自身の本人確認だけで続けます。',
	'stepUp.op.client.trust.activate': 'アプリの信頼を有効にする',
	'stepUp.op.tenant.backup.export': 'テナントのバックアップを作成する',
	'stepUp.op.admin.account.suspend': '管理者を停止する',
	'stepUp.op.admin.account.delete': '管理者を削除する',
	'stepUp.op.admin.role.grant': '管理者にロールを付ける',
	'stepUp.op.admin.role.revoke': '管理者からロールを外す',
	'stepUp.op.admin.role.update': '管理者ロールの内容を減らす、または削除する',
	'stepUp.op.admin.role_assignment.shorten': '管理者のロールの期限を早める、または範囲を狭める',
	'stepUp.op.admin.email.update': '管理者のメールアドレスを変更する',
	'stepUp.op.admin_step_up.approval.decide': '別の管理者の操作を承認する'
};

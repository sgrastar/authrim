export const jaLifecycle = {
	'set.section.guests': 'ゲストアカウント',
	'set.section.guests.desc': 'ゲストの削除と本登録の扱いです。',
	'set.section.unfinishedSignups': '終わらなかった新規登録',
	'set.section.unfinishedSignups.desc': '途中でやめた登録のアカウントの扱いです。',
	'set.section.unfinishedSignups.advanced': '1 回の定期処理で削除する数と時間',
	'set.section.deletedAccounts': '削除したアカウント',
	'set.section.deletedAccounts.desc': '削除の記録と、同じメールアドレスでの再登録の扱いです。',
	'lc.guests.title': 'ゲストアカウントの一覧',
	'lc.guests.count': '{n} 件',
	'lc.guests.countMore': '{n} 件を表示中（続きがあります）',
	'lc.guests.empty': 'ゲストアカウントはありません',
	'lc.guests.more': 'さらに読み込む',
	'lc.guests.moreFailed': '続きを読み込めませんでした。もう一度お試しください。',
	'lc.refresh': '再読み込み',
	'lc.col.account': 'アカウント ID',
	'lc.col.status': '状態',
	'lc.col.created': '作成日時',
	'lc.col.age': '経過日数',
	'lc.col.due': '削除予定日',
	'lc.col.dueNow': '現在の削除予定日',
	'lc.col.dueAfter': '適用後の削除予定日',
	'lc.age': '{n} 日',
	'lc.due.none': 'なし',
	'lc.due.passed': '期限超過',
	'lc.retrying': '削除を再試行中',
	'lc.phase.active': 'ゲスト',
	'lc.phase.upgrading': '本登録中',
	'lc.phase.registered': '本登録済み',
	'lc.phase.deleting': '削除中',
	'lc.phase.deleted': '削除済み',
	'lc.retention.title': '既存のゲストに削除の設定を適用',
	'lc.retention.desc':
		'下の削除の設定は、オンにした後に作られたゲストにだけ効きます。すでにいるゲストには、内容を確認してから適用します。',
	'lc.retention.unsaved': '未保存の変更があります。保存してから確認してください。',
	'lc.retention.preview': '適用した結果を確認',
	'lc.retention.again': '最初から確認し直す',
	'lc.retention.nextPage': '次の 100 件を確認',
	'lc.retention.apply': '適用する',
	'lc.retention.close': '閉じる',
	'lc.retention.setting': '保存されている設定',
	'lc.retention.off': '自動削除はオフ',
	'lc.retention.days': '作成から {n} 日で削除',
	'lc.retention.changed': '日付が変わる件数',
	'lc.retention.dueNow': 'すでに期限を過ぎる件数',
	'lc.retention.none': '対象のゲストはいません。',
	'lc.retention.cannotApply': '適用するには、この設定を変更する権限が必要です。',
	'lc.retention.done':
		'適用しました。反映 {applied} 件、変更なし {unchanged} 件、対象外になったためスキップ {skipped} 件。',
	'lc.retention.expired':
		'確認した内容は使えなくなりました（15 分が過ぎたか、設定が変わりました）。もう一度確認してください。',
	'lc.retention.previewFailed': '確認できませんでした。もう一度お試しください。',
	'lc.retention.applyFailed':
		'適用が途中で止まった可能性があります。同じ内容でもう一度適用できます。',
	'lc.confirm.deleteTitle': '削除予定日を設定しますか？',
	'lc.confirm.deleteNowBody':
		'{n} 件のゲストの削除予定日を変更します。うち {due} 件はすでに期限を過ぎているため、次の定期処理で削除されます。削除したアカウントは元に戻せません。',
	'lc.confirm.deleteBody':
		'{n} 件のゲストの削除予定日を変更します。期限が来たアカウントは定期処理で削除され、元に戻せません。',
	'lc.confirm.keepTitle': '削除予定日を取り消しますか？',
	'lc.confirm.keepBody': '{n} 件のゲストの削除予定日を取り消します。アカウントは削除されません。',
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
		'削除の記録を保持している間、同じメールアドレスでの新規登録と、管理者によるアカウント作成を断ります。削除済みであることは、相手に伝えません。'
};

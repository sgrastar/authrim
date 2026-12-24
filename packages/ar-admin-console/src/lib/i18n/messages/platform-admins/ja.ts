/**
 * プラットフォーム → 管理者（ユーザー・ロール）と、テナント → テナント招待（`pages/platform-admins`）の文言。
 */
export const jaPlatformAdmins = {
	'pa.home.failed': 'この環境の既定テナントを確認できませんでした。',
	'pa.roles.needsUsersRead':
		'この環境の既定テナントを確認するには、管理者を表示する権限（admin:admin_users:read）が必要です。',
	'pa.list.desc':
		'全テナントに適用されるロールを持つ管理者です。この環境の既定テナントに所属します。',
	'pa.col.roles': '全テナントのロール',
	'pa.last':
		'有効なプラットフォーム管理者がいなくなるか、期限付きの人だけになるため、この管理者は停止も削除もできません。先に、スーパー管理者をほかに招待してください。',
	'pa.scope.home': '既定テナント',
	'pa.grant.desc':
		'このロールを、この管理者に直接与えます。全テナントに適用されます。スーパー管理者は招待でだけ加えられます。',
	'pa.invite.scope':
		'ロールは全テナントに適用されます。招待された人は、この環境の既定テナントに所属します。',
	'pa.elsewhere.title': 'ほかのテナントに所属する管理者',
	'pa.elsewhere.desc':
		'全テナントのロールを持っていますが、既定テナントには所属していません。変更するには、所属するテナントを選んで「設定」の「管理者ユーザー」を開きます。',
	'pa.elsewhere.tenant': '所属するテナント',
	'pa.roles.desc':
		'全テナントに適用して与えられるロールです。組み込みのロールは全テナントで共通です。独自のロールは、この環境の既定テナントのものです。',
	'pa.roles.holders':
		'既定テナントに所属する管理者のうち、直接与えた人だけの一覧です。グループ経由で持つ管理者は含みません。',
	'pa.roles.delete':
		'既定テナントのロールを消します。持っている管理者がいるうちは削除できません。元に戻せません。',
	'pa.kind.custom': '独自',

	'pi.title': '登録の招待',
	'pi.desc':
		'テナントのエンドユーザーとして登録するための招待リンクです。管理者の招待は含みません。',
	'pi.cut': '招待が多いテナントは、新しいものから 100 件だけを表示します。',
	'pi.tenant.all': 'すべてのテナント',
	'pi.showExpired': '期限切れも表示',
	'pi.col.invitee': '招待した相手',
	'pi.col.tenant': 'テナント',
	'pi.col.gives': '登録時に与えるもの',
	'pi.col.state': '状態',
	'pi.col.uses': '使用回数',
	'pi.col.expires': '期限',
	'pi.col.actions': '{name} への招待の操作',
	'pi.anyone': 'リンクを知っている人',
	'pi.nothing': 'なし',
	'pi.group': 'グループ: {id}',
	'pi.uses.unlimited': '{count}（上限なし）',
	'pi.state.open': '受け付け中',
	'pi.state.used': '使用済み',
	'pi.state.expired': '期限切れ',
	'pi.empty': '招待はありません',
	'pi.loadFailed': '招待を読み込めませんでした。',
	'pi.unavailable': 'この環境では、テナントの招待を利用できません',
	'pi.unread': '次のテナントの招待は読み込めませんでした: {tenants}',
	'pi.cancel': '招待を取り消す',
	'pi.cancel.title': '{name} への招待を取り消しますか？',
	'pi.cancel.body':
		'{tenant} の招待リンクが使えなくなり、招待の記録も一覧から消えます。元に戻せません。',
	'pi.cancelled': '招待を取り消しました'
};

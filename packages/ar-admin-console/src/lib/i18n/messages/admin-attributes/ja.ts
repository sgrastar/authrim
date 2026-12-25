/**
 * プラットフォーム → 管理者 → 管理者属性（`pages/admin-attributes`）の文言。
 */
export const jaAdminAttributes = {
	'aat.notEnforced':
		'ここで保存した属性は、今のところ Admin API のリクエストの許可・拒否には使われません。管理者ができる操作は、ロールと権限で決まります。',
	'aat.create': '属性を追加',
	'aat.system': 'システム',
	'aat.yes': 'はい',
	'aat.no': 'いいえ',

	'aat.list.title': '属性の定義',
	'aat.list.noAccess': '管理者属性を見る権限がありません',
	'aat.list.loadFailed': '属性の一覧を読み込めませんでした',
	'aat.list.empty': '属性はまだありません',
	'aat.list.emptyBody': '部署や権限レベルなど、管理者に持たせる属性を定義します。',
	'aat.list.open': '{name} を開く',
	'aat.list.delete': '{name} を削除',

	'aat.col.name': '名前',
	'aat.col.displayName': '表示名',
	'aat.col.type': '型',
	'aat.col.required': '必須',
	'aat.col.multi': '複数の値',
	'aat.col.actions': '操作',

	'aat.type.string': '文字列',
	'aat.type.enum': '選択肢',
	'aat.type.number': '数値',
	'aat.type.boolean': '真偽値',
	'aat.type.date': '日付',
	'aat.type.array': '配列',

	'aat.f.name': '名前',
	'aat.f.nameHint': 'ポリシーなどで参照する名前です（例: department）。あとから変えられません。',
	'aat.f.fixed': '作成後は変えられません。',
	'aat.f.type': '型',
	'aat.f.displayName': '表示名',
	'aat.f.description': '説明',
	'aat.f.allowedValues': '選べる値',
	'aat.f.min': '最小値',
	'aat.f.max': '最大値',
	'aat.f.pattern': '正規表現',
	'aat.f.patternHint': '値が合うべき形を指定します。空欄なら指定しません。',
	'aat.f.required': '必須',
	'aat.f.requiredBody': 'すべての管理者が値を持つべき属性として記録します。',
	'aat.f.multi': '複数の値',
	'aat.f.multiBody': '1 人の管理者が複数の値を持てる属性として記録します。',

	'aat.form.note':
		'値の条件は定義に記録されます。管理者に値を設定するときの検査は、まだ行われません。',
	'aat.form.nameRequired': '名前を入力してください',
	'aat.form.valuesRequired': '選べる値を 1 つ以上入力してください',
	'aat.form.rangeOrder': '最大値は最小値以上にしてください',
	'aat.form.patternInvalid': '正規表現として読み取れません',

	'aat.new.title': '属性を追加',
	'aat.new.submit': '追加する',
	'aat.edit.title': '属性を編集',
	'aat.view.system': 'システムが用意した属性です。変更と削除はできません。',

	'aat.delete.title': '属性を削除しますか？',
	'aat.delete.body':
		'「{name}」を削除すると、管理者に設定されているこの属性の値もすべて削除されます。元に戻せません。',
	'aat.delete.confirm': '削除する',

	'aat.toast.created': '属性「{name}」を追加しました',
	'aat.toast.saved': '属性「{name}」を保存しました',
	'aat.toast.deleted': '属性「{name}」を削除しました',

	'aat.error.nameTaken': 'この名前はすでに使われています',
	'aat.error.forbidden': 'この操作を行う権限がありません',
	'aat.error.notFound': '属性が見つかりません。すでに削除されている可能性があります',
	'aat.error.generic': '処理できませんでした。もう一度お試しください'
};

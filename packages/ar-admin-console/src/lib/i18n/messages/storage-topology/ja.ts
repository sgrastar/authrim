/**
 * Platform → Infrastructure → Storage topology（`pages/platform/StorageTopology.svelte`）の文言と、
 * `log-storage` の設定名。`../ja.ts` に展開する。
 */
export const jaStorageTopology = {
	'stor.page.desc':
		'プラットフォームがデータをどこに置いているかを示します。いまはログのアーカイブだけです。',
	'stor.logArchive.title': 'ログアーカイブ',
	'stor.logArchive.desc':
		'監査ログとセキュリティログを D1 にどれだけ置き、R2 のアーカイブを管理画面がどう読むかを決めます。全テナントに適用されます。',
	'stor.status.title': '現在の状態',
	'stor.mode': 'アーカイブのモード',
	'stor.mode.pipeline': 'Pipelines（リモート）',
	'stor.mode.scheduled': '定期エクスポート',
	'stor.mode.localStaging': 'ローカルのステージングのみ',
	'stor.mode.unconfigured': '未設定',
	'stor.engine': 'いま使っているエンジン',
	'stor.engine.current': 'current（Worker でファイルを開く）',
	'stor.engine.r2_sql': 'r2_sql（R2 SQL）',
	'stor.engine.source': '設定の出どころ',
	'stor.source.kv': 'このコンソールで設定',
	'stor.source.env': 'デプロイの環境変数',
	'stor.source.default': 'Authrim の既定値',
	'stor.token': 'R2 SQL 読み取りトークン',
	'stor.token.bound': '配布済み',
	'stor.token.missing': '未配布',
	'stor.manifests': 'データ manifest 数 / 統合の閾値',
	'stor.manifests.last': '最後の統合',
	'stor.manifests.never': 'まだ統合されていません',
	'stor.manifests.due': 'データ manifest が閾値を超えています。次回の保守で統合されます。',
	'stor.warn.tokenMissing':
		'r2_sql が選ばれていますが、R2 SQL 読み取りトークンがこのデプロイにありません。ログの読み取りはすべて失敗します。トークンを配布する（setup update）か、current に戻してください。',
	'stor.warn.tokenMissingPick':
		'トークンが未配布のうちは r2_sql を選ばないでください。選ぶとログの読み取りがすべて失敗します。',
	'stor.warn.notHonoured':
		'アーカイブが Pipelines モードではないため、設定にかかわらず current で読みます（r2_sql は Pipelines モードだけで効きます）。',
	'stor.loadFailed': 'アーカイブの状態を読み込めませんでした。設定は下で変更できます。',
	'set.k.log-storage.archive_query_engine': 'アーカイブの読み取りエンジン',
	'set.k.log-storage.archive_query_engine.desc':
		'管理画面のログ画面が R2 のアーカイブを読む方法です。current は Worker でデータファイルを開きます。r2_sql は R2 SQL に問い合わせ、常に最新を読みます（一覧は結果整合）。Pipelines モードだけで効き、デプロイに R2 SQL 読み取りトークンが要ります。',
	'set.k.log-storage.archive_query_engine.current': 'current',
	'set.k.log-storage.archive_query_engine.r2_sql': 'r2_sql',
	'set.k.log-storage.d1_retention_days': 'D1 に置く日数',
	'set.k.log-storage.d1_retention_days.desc':
		'これより古い監査ログとセキュリティログの行は D1 から R2 に移ります。0 なら全部 D1 に置きます。',
	'set.k.log-storage.archive_read_concurrency': 'アーカイブの同時読み取り数',
	'set.k.log-storage.archive_read_concurrency.desc':
		'管理画面のログ画面が、R2 のアーカイブのデータファイルを同時に何個読むかです。大きいほど速く返ります。1 なら 1 個ずつ読みます。'
};

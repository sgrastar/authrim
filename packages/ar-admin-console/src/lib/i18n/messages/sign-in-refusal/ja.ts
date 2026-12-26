/** A change refused because nobody could sign in after it: what is said, and what would be missing. */
const GENERAL =
	'この変更は適用していません。適用すると、管理者を含めて、テナントに誰もサインインできなくなります。';

export const jaSignInRefusal = {
	'signInStop.general': GENERAL,
	'signInStop.unchecked':
		'この変更は適用していません。適用した後もサインインできるかどうかを確認できませんでした。もう一度お試しください。続くときは、この環境の管理者に連絡してください。',
	'signInStop.passkeyOff': `${GENERAL}パスキーは、サインインと再認証の両方で有効にしておく必要があります。`,
	'signInStop.settingsInvalid': `${GENERAL}サインイン方法の設定が、なくなるか、正しくない内容になります。`,
	'signInStop.unsupportedMethod': `${GENERAL}この環境で使えないサインイン方法（認証アプリ、ディレクトリのパスワード、ゲストなど）が有効になります。`,
	'signInStop.externalProvider': `${GENERAL}外部プロバイダーが有効になりますが、この環境には外部プロバイダーへの接続がありません。環境の運用担当者が設定します。`,
	'signInStop.humanVerification': `${GENERAL}サインイン、新規登録、再認証のいずれかでボット対策が必須になりますが、この環境ではボット対策を使えません。`,
	'signInStop.flowsOff': `${GENERAL}サインインのサービスフローを動かす機能がオフになります。`,
	'signInStop.liteMode': `${GENERAL}軽量ログイン画面が使われる設定になりますが、この環境では使えません。`,
	'signInStop.registration': `${GENERAL}prompt=create で新規登録画面を開く設定になりますが、この環境では新規登録を使えません。`,
	'signInStop.refreshToken': `${GENERAL}リフレッシュトークンの有効期間が、この環境で扱える長さ（400日）を超えるか、上限なしに延び続けます。`,
	'signInStop.par': `${GENERAL}PAR が必須になります（FAPI 2.0 の適用を含みます）が、この環境のサインインは PAR に対応していません。`,
	'signInStop.pageAddress': `${GENERAL}サインイン画面のアドレスが、この環境のものと違うアドレスになります。`,
	'signInStop.flowUnsupported': `${GENERAL}サインインのサービスフローに、この環境で動かせない手順が入るか、使えるサインイン画面がなくなります。`,
	'signInStop.flowMissing': `${GENERAL}公開済みのサインインのサービスフローがなくなります。`,
	'signInStop.appUnavailable': `${GENERAL}サインイン画面が使うアプリ（login-ui）が、なくなるか、無効になるか、使えない設定になります。`,
	'signInStop.appChannel': `${GENERAL}サインイン画面が使うアプリ（login-ui）を、ブラウザーから使えなくなります。`,
	'signInStop.appOrigin': `${GENERAL}サインイン画面が使うアプリ（login-ui）で、サインイン画面のアドレスが許可されなくなります。`,
	'signInStop.mapping': `${GENERAL}アプリに渡す情報の属性マッピングに必要なもの（マッピングセット、出力ソース、ソルトなど）が見つからないか、使えません。`
};

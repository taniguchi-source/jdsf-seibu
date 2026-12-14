/**
 * JDSF 近畿中四国ブロック委員会  お問い合わせ／認証 GAS（完成版）
 * プロジェクト名: 「お問い合わせ フォーム処理」
 *
 * 【このコードでできること】
 *  1) 主サイト(jdsf-seibu.com)のお問い合わせフォーム … 府県プルダウンで選んだ府県へ送信（G/H/I列）
 *  2) 府県サブドメインのお問い合わせフォーム        … サイトURLで宛先を自動判定して送信（Q〜V列）
 *  3) サイト構築(site-config)からの宛先編集         … Q〜X列(R/S/T/U/W/X)を保存
 *     （2026-11-09 以降、各サイトの api/contact_config.php からサーバー間POSTのみ。
 *      照合はスクリプトプロパティ AUTH_SECRET。合言葉方式は廃止）
 *  4) ログイン認証                                   … J列URLで判定し M列(管理PW)/N列(構築PW)を返す
 *
 * 【スプレッドシート「HP用資料」の列対応】
 *   G=府県名  H=メール   I=担当者            … 主サイトの府県プルダウン用（従来どおり）
 *   J=サイトURL  K=slug  L=年度  M=管理PW  N=構築PW … 認証用（従来どおり）
 *   Q=府県名  R=送信先メール(To)  S=担当者名  T=CC①  U=CC②  V=サイトURL  W=社名  X=自動返信文 … 府県サブドメイン用（新）
 *
 * 【再デプロイの注意】URLを変えないため、必ず
 *   「デプロイ」→「デプロイを管理」→ 既存を選び ✏️ →「新バージョン」→「デプロイ」
 *   で更新してください（新規デプロイにするとURLが変わります）。
 */

// ★私用シート（非公開）へ切り替える時は、この SHEET_ID を新しいシートのIDに変更してください。
//   （新シートは「HP用資料」を丸ごとコピーし、共有は自分のみ＝非公開に。列構成は同じ）
var SHEET_ID   = '1VPGOGFK39F0UayyPnohdv39gtBFk0v14cQVovA8dXfU';
var SHEET_NAME = 'HP用資料';

// パスワード同期・書き戻し用のマスター秘密（スクリプトのプロパティ AUTH_SECRET に設定）。
// 各サイトの data/auth_secret.php と同じ値にすること。
function getSecret() {
  return PropertiesService.getScriptProperties().getProperty('AUTH_SECRET') || '';
}

// 主サイトの全問い合わせに控えを送る事務局アドレス（不要なら '' に）
// ※ info@jdsf-seibu.com はMX未設定で受信不可(554 Relay access denied)のため、
//   2026-12-14 に届く jdsf.or.jp アドレスへ変更。
var OFFICE_BCC = 'kazuyoshi.taniguchi@jdsf.or.jp';

// お問い合わせ先の読込・保存は、合言葉 'seibu-contact2026' をやめて（2026-11-09）
// 上の AUTH_SECRET（= 各サイトの data/auth_secret.php）で照合する。
// 旧合言葉は公開ページのJSに入っていたため漏洩扱い。呼び出しは各サイトの
// api/contact_config.php からサーバー間POSTのみ。ブラウザからは直接呼べない。

// ============================ ルーティング ============================

function doGet(e) {
  var p = e.parameter || {};
  if (p.action === 'data')           { return getContactData(); }                 // 主: 府県→担当者名
  if (p.action === 'auth')           { return getAuthPassword(p.site || '', p.secret || ''); } // 認証（要secret）
  if (p.action === 'contactInfo')    { return getContactInfo(p.url || ''); }       // 府県: 担当者名（メール非公開）
  // getContactConfig / saveContact は doPost のみ（GETだと秘密がURLに残り、
  // 書き込みがURLを開くだけで起きてしまうため 2026-11-09 に廃止）。
  return json({ ok: true, msg: 'JDSF Seibu API is running.' });
}

function doPost(e) {
  var data = {};
  try { data = JSON.parse(e.postData.contents); } catch (err) { data = (e && e.parameter) || {}; }

  // ハニーポット（bot対策）: 隠し項目 hp が埋まっていたら送らず正常終了を装う
  if (data.hp) { return json({ status: 'ok' }); }

  if (data.action === 'setSheetPassword') { return setSheetPassword(data); } // サイト→シート 書き戻し
  if (data.action === 'getContactConfig') { return getContactConfig(data.url || '', data.secret || ''); } // site-config 読込
  if (data.action === 'saveContact') { return saveContact(data); }  // site-config 保存
  if (data.url)                      { return handlePrefContact(data); } // 府県サブドメイン
  return handleContact(data);                                        // 主サイト（府県プルダウン）
}

// ============================ 共通ユーティリティ ============================

function json(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
                       .setMimeType(ContentService.MimeType.JSON);
}
function sheet() {
  return SpreadsheetApp.openById(SHEET_ID).getSheetByName(SHEET_NAME);
}
// URLからホスト名だけを取り出して小文字化（"https://osaka.jdsf-seibu.com/" → "osaka.jdsf-seibu.com"）
function hostOf(u) {
  return String(u || '').toLowerCase().replace(/^https?:\/\//, '').split('/')[0].trim();
}

// 宛先セル（H列・R列など）に複数アドレスを書けるようにする。
// 半角/全角カンマ「,」「、」・空白・改行・セミコロンのどれで区切ってもよく、
// それらを半角カンマ区切りに整える（GmailApp.sendEmail は "a@x,b@y" を複数宛先として扱う）。
// "@" を含まないゴミ（空欄や氏名だけ）は自動的に除外する。
function normRecipients(s) {
  return String(s || '')
    .split(/[,、;；\s]+/)
    .map(function (x) { return x.trim(); })
    .filter(function (x) { return x.indexOf('@') > 0; })
    .join(',');
}

// ============================ 1) 主サイト: 府県→担当者名 ============================

function getContactData() {
  var data = sheet().getRange('G3:I17').getValues();
  var result = {};
  for (var i = 0; i < data.length; i++) {
    var pref  = String(data[i][0]).trim();
    var name  = String(data[i][2]).trim();
    if (pref) result[pref] = { name: name };
  }
  return json(result);
}

// 主サイト: 府県プルダウンで選んだ府県へ送信（G/H/I列）
function handleContact(data) {
  try {
    var rows = sheet().getRange('G3:I17').getValues();
    var pref = String(data.prefecture || '').trim();
    var to = '', person = '';
    for (var i = 0; i < rows.length; i++) {
      if (String(rows[i][0]).trim() === pref) {
        to     = normRecipients(rows[i][1]);  // H: メール（カンマ区切りで複数宛先可）
        person = String(rows[i][2]).trim();   // I: 担当者
        break;
      }
    }
    if (!to) { return json({ status: 'error', message: '宛先が見つかりません: ' + pref }); }

    var subject = '【西部ブロックHP】' + (data.subject || 'お問い合わせ');
    var body = [
      'JDSF西部ブロック公式サイトよりお問い合わせが届きました。', '',
      '■ 対象府県 : ' + pref,
      '■ お名前   : ' + (data.name  || ''),
      '■ 所属     : ' + (data.org   || '未記入'),
      '■ メール   : ' + (data.email || ''),
      '■ 電話     : ' + (data.tel   || ''),
      '■ 件名     : ' + (data.subject || ''), '',
      '■ お問い合わせ内容:', (data.message || '')
    ].join('\n');

    var opt = { replyTo: data.email, name: (data.name || '') + '（西部ブロックHP経由）' };
    if (OFFICE_BCC && OFFICE_BCC !== to) opt.bcc = OFFICE_BCC;
    GmailApp.sendEmail(to, subject, body, opt);

    sendAutoReply(data, { prefName: pref, person: person, email: to });
    return json({ status: 'ok' });
  } catch (err) {
    Logger.log('handleContact error: ' + err);
    return json({ status: 'error', message: String(err) });
  }
}

// ============================ 2) 府県サブドメイン: Q〜V列 ============================

// 府県サブドメイン: その府県の担当者名だけ返す（メールは非公開）
function getContactInfo(url) {
  var row = findContactRowByUrl(url);
  if (!row) return json({ ok: false });
  return json({ ok: true, prefName: row.prefName, person: row.person, hasEmail: !!row.email });
}

// 府県サブドメイン: フォーム送信（V列URLで行特定 → R列へ送信、T/U列をCC）
function handlePrefContact(data) {
  try {
    var row = findContactRowByUrl(data.url);
    if (!row || !row.email) {
      return json({ status: 'error', message: 'この府県の送信先が未設定です（サイト構築で設定してください）。' });
    }
    var subject = '【' + (row.prefName || '府県連盟HP') + '】' + (data.subject || 'お問い合わせ');
    var body = [
      (row.prefName || '') + 'のホームページよりお問い合わせが届きました。', '',
      '■ お名前 : ' + (data.name  || ''),
      '■ 所属   : ' + (data.org   || '未記入'),
      '■ メール : ' + (data.email || ''),
      '■ 電話   : ' + (data.tel   || ''),
      '■ 件名   : ' + (data.subject || ''), '',
      '■ お問い合わせ内容:', (data.message || '')
    ].join('\n');

    var opt = { replyTo: data.email, name: (data.name || '') + '（' + (row.prefName || 'HP') + '経由）' };
    var cc = normRecipients([row.cc1, row.cc2].join(','));
    if (cc) opt.cc = cc;
    GmailApp.sendEmail(normRecipients(row.email), subject, body, opt);

    sendAutoReply(data, { prefName: row.prefName, person: row.person, email: row.email, org: row.org, replyBody: row.replyBody });
    return json({ status: 'ok' });
  } catch (err) {
    Logger.log('handlePrefContact error: ' + err);
    return json({ status: 'error', message: String(err) });
  }
}

// Q〜V列を読み、V列URLのホストが一致する行を返す
function findContactRowByUrl(url) {
  var host = hostOf(url);
  if (!host) return null;
  var sh = sheet();
  var last = sh.getLastRow();
  if (last < 3) return null;
  var rows = sh.getRange(3, 17, last - 2, 8).getValues(); // Q(17)〜X(24)
  for (var i = 0; i < rows.length; i++) {
    var v = hostOf(rows[i][5]); // V: サイトURL
    if (v && v === host) {
      return {
        rowIndex: i + 3,
        prefName:  String(rows[i][0]).trim(), // Q 府県名
        email:     String(rows[i][1]).trim(), // R 送信先メール
        person:    String(rows[i][2]).trim(), // S 担当者名
        cc1:       String(rows[i][3]).trim(), // T CC①
        cc2:       String(rows[i][4]).trim(), // U CC②
        url:       String(rows[i][5]).trim(), // V サイトURL
        org:       String(rows[i][6]).trim(), // W 社名（署名に表示・任意）
        replyBody: String(rows[i][7])         // X 自動返信メール文（任意・改行可）
      };
    }
  }
  return null;
}

// ============================ 3) site-config からの宛先編集 ============================

// 読込（現在値をフォームに表示するため）。マスター秘密が必要（＝サーバー間のみ）。
function getContactConfig(url, secret) {
  if (!getSecret() || String(secret || '') !== getSecret()) return json({ ok: false, message: 'forbidden' });
  var row = findContactRowByUrl(url);
  if (!row) return json({ ok: false, message: 'この URL の行が見つかりません（V列にサイトURLが必要です）。' });
  return json({ ok: true, prefName: row.prefName, email: row.email, person: row.person,
                cc1: row.cc1, cc2: row.cc2, org: row.org, replyBody: row.replyBody });
}

// 保存（R=メール, S=担当者, T=CC①, U=CC② を更新）。マスター秘密が必要（＝サーバー間のみ）。
function saveContact(data) {
  try {
    if (!getSecret() || String(data.secret || '') !== getSecret()) return json({ status: 'error', message: 'forbidden' });
    var row = findContactRowByUrl(data.url);
    if (!row) return json({ status: 'error', message: 'この URL の行が見つかりません（V列にサイトURLを入力してください）。' });
    var sh = sheet();
    sh.getRange(row.rowIndex, 18).setValue(String(data.email  || '').trim()); // R
    sh.getRange(row.rowIndex, 19).setValue(String(data.person || '').trim()); // S
    sh.getRange(row.rowIndex, 20).setValue(String(data.cc1    || '').trim()); // T
    sh.getRange(row.rowIndex, 21).setValue(String(data.cc2    || '').trim()); // U
    sh.getRange(row.rowIndex, 23).setValue(String(data.org   || '').trim()); // W 社名
    sh.getRange(row.rowIndex, 24).setValue(String(data.reply || ''));        // X 自動返信メール文
    return json({ status: 'ok' });
  } catch (err) {
    Logger.log('saveContact error: ' + err);
    return json({ status: 'error', message: String(err) });
  }
}

// ============================ 4) 認証（M列/N列） ============================

// 平文PWの取得は secret 必須（＝サーバー間のみ）。公開ブラウザからは取得不可。
function getAuthPassword(site, secret) {
  if (!getSecret() || String(secret || '') !== getSecret()) return json({ error: 'forbidden' });
  site = String(site || '').toLowerCase().trim();
  var pw = null, build = null;
  if (site) {
    var sh = sheet();
    var last = sh.getLastRow();
    if (last >= 3) {
      var rows = sh.getRange(3, 10, last - 2, 5).getValues(); // J(10)〜N(14)
      for (var i = 0; i < rows.length; i++) {
        var sub = hostOf(rows[i][0]).split('.')[0]; // J列URLのサブドメイン
        if (sub && sub === site) {
          pw    = String(rows[i][3]).trim(); // M
          build = String(rows[i][4]).trim(); // N
          break;
        }
      }
    }
  }
  return json({ password: pw, build: build });
}

// ============================ 5) パスワード双方向同期 ============================

// スプレッドシートを開いた時のメニュー。
// ※このGASは standalone（シート非紐付け）のため simple onOpen は自動起動しません。
//   新・非公開シートでこのメニューを出すには、エディタで installMenu を1回だけ実行してください。
function onOpen() {
  SpreadsheetApp.getUi().createMenu('🔐 パスワード管理')
    .addItem('全サイトへ反映（シート→各サイト）', 'syncPasswords')
    .addToUi();
}

// 【一度だけ実行】新・非公開シート(SHEET_ID)を開いた時にメニューを出すインストール型トリガーを設定。
//  standalone GAS では simple onOpen が動かないため、これで代替する。SHEET_ID 変更後に実行すること。
function installMenu() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'onOpen') ScriptApp.deleteTrigger(triggers[i]); // 重複防止
  }
  ScriptApp.newTrigger('onOpen').forSpreadsheet(SHEET_ID).onOpen().create();
  SpreadsheetApp.openById(SHEET_ID).toast('パスワード管理メニューを設定しました。シートを再読み込みしてください。');
}

// シート→全サイト：J列URLごとに M(管理)/N(構築) を各サイトの set_password.php へPOST
function syncPasswords() {
  var ui = SpreadsheetApp.getUi();
  var secret = getSecret();
  if (!secret) { ui.alert('AUTH_SECRET が未設定です（ファイル→プロジェクトのプロパティ→スクリプトのプロパティ）。'); return; }
  var sh = sheet(), last = sh.getLastRow();
  if (last < 3) { ui.alert('対象行がありません。'); return; }
  var rows = sh.getRange(3, 10, last - 2, 5).getValues(); // J〜N
  var ok = 0, fail = 0, log = [];
  for (var i = 0; i < rows.length; i++) {
    var host = hostOf(rows[i][0]); // 例 kochi.jdsf-seibu.com / jdsf-seibu.com
    if (!host) continue;
    var url = 'https://' + host + '/api/set_password.php';
    var pairs = [['admin', String(rows[i][3]).trim()], ['build', String(rows[i][4]).trim()]];
    for (var k = 0; k < pairs.length; k++) {
      if (!pairs[k][1]) continue;
      try {
        var res = UrlFetchApp.fetch(url, { method: 'post', muteHttpExceptions: true,
          payload: { master: secret, role: pairs[k][0], 'new': pairs[k][1] } });
        var body = res.getContentText();
        if (res.getResponseCode() === 200 && body.indexOf('"ok":true') >= 0) ok++;
        else { fail++; log.push(host + ' ' + pairs[k][0] + ': ' + res.getResponseCode() + ' ' + body.slice(0, 60)); }
      } catch (e) { fail++; log.push(host + ' ' + pairs[k][0] + ': ' + e); }
    }
  }
  ui.alert('パスワード反映 完了\n成功 ' + ok + ' / 失敗 ' + fail + (log.length ? '\n\n' + log.join('\n') : ''));
}

// サイト→シート：担当者がセルフ変更した新PWを、該当サイト行の M/N に書き戻す（secret必須）
function setSheetPassword(data) {
  if (!getSecret() || String(data.secret || '') !== getSecret()) return json({ error: 'forbidden' });
  var site = String(data.site || '').toLowerCase().trim();
  var role = (data.role === 'build') ? 'build' : 'admin';
  var pw = String(data.password || '');
  if (!site || pw === '') return json({ error: 'bad request' });
  var sh = sheet(), last = sh.getLastRow();
  if (last < 3) return json({ error: 'no rows' });
  var rows = sh.getRange(3, 10, last - 2, 5).getValues(); // J〜N
  for (var i = 0; i < rows.length; i++) {
    var sub = hostOf(rows[i][0]).split('.')[0];
    if (sub && sub === site) {
      sh.getRange(3 + i, (role === 'build') ? 14 : 13).setValue(pw); // N or M
      return json({ ok: true });
    }
  }
  return json({ error: 'site not found' });
}

// ============================ 自動返信（送信者控え） ============================

// 府県名 → 署名用の連盟名（例: 大阪府 → 大阪府ダンススポーツ連盟）。
// 既に「連盟/事務局/委員会」を含む場合・空の場合はそのまま扱う。
function orgNameOf(prefName) {
  var p = String(prefName || '').trim();
  if (!p) return 'JDSF近畿中四国ブロック委員会';
  if (/連盟|事務局|委員会/.test(p)) return p;
  return p + 'ダンススポーツ連盟';
}

function sendAutoReply(data, sig) {
  if (!data.email) return;
  sig = sig || {};
  // 社名（W列）が入っていればそれを優先、無ければ府県名から自動生成
  var org = (sig.org && String(sig.org).trim()) ? String(sig.org).trim() : orgNameOf(sig.prefName);
  // 自動返信メール文（X列）が入っていればそれを本文に、無ければ既定文
  var intro = (sig.replyBody && String(sig.replyBody).trim())
    ? String(sig.replyBody)
    : 'このたびはお問い合わせいただきありがとうございます。\n以下の内容で受け付けました。担当者より追ってご連絡いたします。';
  var lines = [
    (data.name || '') + ' 様', '',
    intro, '',
    '■ 件名 : ' + (data.subject || ''),
    '■ 内容 : ' + (data.message || ''), '',
    '──────────────────────────',
    org
  ];
  if (sig.person) lines.push('担当：' + sig.person);
  if (sig.email)  lines.push('メール：' + sig.email);
  lines.push('──────────────────────────');
  lines.push('※本メールは自動送信です。ご返信の際は上記のメールアドレス宛にお願いいたします。');
  GmailApp.sendEmail(data.email, '【受付確認】' + (data.subject || 'お問い合わせ'), lines.join('\n'),
                     { name: org });
}

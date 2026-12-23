/**
 * 技術資料アプリ：動画を Googleドライブに上げるための受け口（会社ごとに1つ）
 *
 * 動画を置きたい Googleアカウント（例：奥村商会さんのアカウント）で作る。
 * 1. https://script.google.com で「新しいプロジェクト」を作り、このファイルの中身を貼る
 * 2. 「プロジェクトの設定」→「スクリプト プロパティ」に次の2つを入れる
 *      SECRET     … 長くて推測されにくい合言葉（Vercel の DRIVE_GAS_SECRET と同じもの）
 *      FOLDER_ID  … 動画を置くドライブのフォルダID（フォルダのURLの最後の部分）。空なら「技術資料アプリの動画」フォルダを作る
 * 3. エディタで関数「setup」を1回実行し、出てきた許可の画面で許可する
 * 4. 「デプロイ」→「新しいデプロイ」→ 種類「ウェブアプリ」
 *      次のユーザーとして実行：自分　／　アクセスできるユーザー：全員
 *    出てきた URL（…/exec）を Vercel の DRIVE_GAS_URL に入れる
 *
 * この受け口がすること
 *  - start  … ドライブの「続きから送れるアップロード」の枠を、決めたフォルダの中に作る（動画の中身はアプリが送る）
 *  - finish … 上がった動画を「リンクを知っている全員が見られる」にして、共有リンクを返す
 * 合言葉が合わないと何もしない。決めたフォルダの外のファイルは触らない。
 */

function doPost(e) {
  try {
    var p = JSON.parse((e && e.postData && e.postData.contents) || "{}");
    var props = PropertiesService.getScriptProperties();
    var secret = props.getProperty("SECRET");
    if (!secret || p.secret !== secret) return out_({ error: "合言葉（SECRET）が違います" });
    var folder = folder_(props);
    if (p.action === "start") return out_(start_(p, folder));
    if (p.action === "finish") return out_(finish_(p, folder));
    if (p.action === "ping") return out_({ ok: true, folder: folder.getName() });
    return out_({ error: "できない操作です" });
  } catch (err) {
    return out_({ error: String((err && err.message) || err) });
  }
}

// 最初に1回だけ実行して、ドライブを使う許可を出す
function setup() {
  var folder = folder_(PropertiesService.getScriptProperties());
  Logger.log("動画の置き場所：" + folder.getName() + "（" + folder.getUrl() + "）");
}

function folder_(props) {
  var id = props.getProperty("FOLDER_ID");
  if (id) return DriveApp.getFolderById(id);
  var it = DriveApp.getFoldersByName("技術資料アプリの動画");
  var f = it.hasNext() ? it.next() : DriveApp.createFolder("技術資料アプリの動画");
  props.setProperty("FOLDER_ID", f.getId());
  return f;
}

function start_(p, folder) {
  var mime = String(p.mimeType || "");
  if (!/^video\//.test(mime)) return { error: "動画ではありません" };
  var size = Number(p.size);
  var headers = { Authorization: "Bearer " + ScriptApp.getOAuthToken(), "X-Upload-Content-Type": mime };
  if (size > 0) headers["X-Upload-Content-Length"] = String(size);
  var res = UrlFetchApp.fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true", {
    method: "post",
    contentType: "application/json; charset=UTF-8",
    headers: headers,
    payload: JSON.stringify({ name: String(p.name || "video.mp4").slice(0, 120), parents: [folder.getId()], mimeType: mime }),
    muteHttpExceptions: true,
  });
  if (res.getResponseCode() !== 200) return { error: "アップロードの枠を作れませんでした（" + res.getResponseCode() + "）" };
  var h = res.getAllHeaders();
  return { uploadUrl: h.Location || h.location };
}

function finish_(p, folder) {
  var file = DriveApp.getFileById(String(p.fileId || ""));
  var ok = false, ps = file.getParents();
  while (ps.hasNext()) if (ps.next().getId() === folder.getId()) ok = true;
  if (!ok) return { error: "動画の置き場所のファイルではありません" };
  file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  return { id: file.getId(), name: file.getName(), url: "https://drive.google.com/file/d/" + file.getId() + "/view" };
}

function out_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

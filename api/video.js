// 動画を Googleドライブに上げる Vercel 関数（会社ごと。環境変数 DRIVE_GAS_URL と DRIVE_GAS_SECRET があるときだけ動く）
// 動画は大きいので、ブラウザが4MBずつに分けて送り、この関数がドライブの「続きから送れるアップロード」に渡す。
// ドライブへの入口（アップロードの枠づくりと共有設定）は、その会社のGoogleアカウントに置いた GAS（gas/video-drive.gs）が受け持つ。
//
// POST /api/video   ヘッダー：x-passcode, x-edit-passcode
//   JSON { action:"start", name, type, size }      → { uploadUrl }   アップロードの枠を作る
//   JSON { action:"status", uploadUrl, size }      → { next }        どこまで届いたか（送り直すとき）
//   JSON { action:"finish", fileId }               → { id, url, name } 「リンクを知っている全員」にして共有リンクを返す
//   本文が動画のかけら（application/octet-stream）
//     ヘッダー x-upload-url, x-range-start, x-total → { done:false, next } か { done:true, fileId }

const { cors, checkEditAuth, readRaw } = require("../lib/common");

const MAX_TOTAL = 2 * 1024 * 1024 * 1024; // 1本2GBまで
const MAX_CHUNK = 4 * 1024 * 1024;        // Vercel の上限（約4.5MB）に収まる大きさ。256KBの倍数にする
const UPLOAD_URL = /^https:\/\/www\.googleapis\.com\/upload\/drive\/v3\/files\?[^\s]*upload_id=[\w\-]+/;

const enabled = () => !!(process.env.DRIVE_GAS_URL && process.env.DRIVE_GAS_SECRET);

async function gas(payload) {
  const res = await fetch(process.env.DRIVE_GAS_URL, {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify({ ...payload, secret: process.env.DRIVE_GAS_SECRET }),
    redirect: "follow",
  });
  const txt = await res.text();
  let j;
  try { j = JSON.parse(txt); } catch (e) { throw userErr("ドライブとのつなぎ（GAS）から正しい返事がありません。GASの公開設定を確かめてください"); }
  if (j.error) throw userErr(`ドライブ側でエラーになりました：${String(j.error).slice(0, 200)}`);
  return j;
}
function userErr(msg) { const e = new Error(msg); e.userMessage = msg; return e; }

// ドライブの返事の Range（bytes=0-1234）から、次に送る位置を出す
const nextFrom = (range) => { const m = /bytes=0-(\d+)/.exec(range || ""); return m ? Number(m[1]) + 1 : 0; };

module.exports = async (req, res) => {
  cors(req, res, "POST, OPTIONS");
  if (req.method !== "POST") return res.status(405).json({ error: "POST で送ってください" });
  const authErr = checkEditAuth(req);
  if (authErr) return res.status(401).json({ error: authErr });
  if (!enabled()) return res.status(503).json({ error: "動画のアップロードは、この会社ではまだ設定されていません" });

  try {
    const type = String(req.headers["content-type"] || "").split(";")[0].trim();

    // 動画のかけらを受け取って、ドライブに渡す
    if (type === "application/octet-stream") {
      const uploadUrl = String(req.headers["x-upload-url"] || "");
      const start = Number(req.headers["x-range-start"]);
      const total = Number(req.headers["x-total"]);
      if (!UPLOAD_URL.test(uploadUrl)) return res.status(400).json({ error: "アップロード先が正しくありません" });
      if (!Number.isInteger(start) || !Number.isInteger(total) || start < 0 || total <= 0 || total > MAX_TOTAL) {
        return res.status(400).json({ error: "送る位置が正しくありません" });
      }
      const buf = await readRaw(req);
      if (!buf.length || buf.length > MAX_CHUNK || start + buf.length > total) return res.status(400).json({ error: "送る大きさが正しくありません" });
      if (start + buf.length < total && buf.length % (256 * 1024) !== 0) return res.status(400).json({ error: "送る大きさが正しくありません" });

      const r = await fetch(uploadUrl, {
        method: "PUT",
        headers: { "Content-Range": `bytes ${start}-${start + buf.length - 1}/${total}`, "Content-Length": String(buf.length) },
        body: buf,
        redirect: "manual",
      });
      if (r.status === 308) return res.status(200).json({ done: false, next: nextFrom(r.headers.get("range")) });
      if (r.status === 200 || r.status === 201) {
        const j = await r.json();
        return res.status(200).json({ done: true, fileId: j.id });
      }
      if (r.status === 404 || r.status === 410) return res.status(410).json({ error: "アップロードの期限が切れました。もう一度選び直してください" });
      console.error("drive put", r.status, (await r.text()).slice(0, 300));
      return res.status(502).json({ error: "動画の一部を送れませんでした", retry: true });
    }

    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});

    if (body.action === "start") {
      const mime = String(body.type || "");
      const size = Number(body.size);
      if (!/^video\/[\w.+\-]+$/.test(mime)) return res.status(400).json({ error: "動画のファイルを選んでください" });
      if (!Number.isInteger(size) || size <= 0) return res.status(400).json({ error: "動画が空です" });
      if (size > MAX_TOTAL) return res.status(413).json({ error: "動画が大きすぎます（2GBまで）" });
      const name = String(body.name || "").replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").slice(0, 120) || "video.mp4";
      const j = await gas({ action: "start", name, mimeType: mime, size });
      if (!UPLOAD_URL.test(String(j.uploadUrl || ""))) throw userErr("ドライブのアップロード先を受け取れませんでした");
      return res.status(200).json({ uploadUrl: j.uploadUrl, chunk: MAX_CHUNK });
    }

    if (body.action === "status") {
      const uploadUrl = String(body.uploadUrl || "");
      const size = Number(body.size);
      if (!UPLOAD_URL.test(uploadUrl) || !Number.isInteger(size) || size <= 0) return res.status(400).json({ error: "アップロード先が正しくありません" });
      const r = await fetch(uploadUrl, { method: "PUT", headers: { "Content-Range": `bytes */${size}`, "Content-Length": "0" }, redirect: "manual" });
      if (r.status === 308) return res.status(200).json({ done: false, next: nextFrom(r.headers.get("range")) });
      if (r.status === 200 || r.status === 201) { const j = await r.json(); return res.status(200).json({ done: true, fileId: j.id }); }
      return res.status(410).json({ error: "アップロードの期限が切れました。もう一度選び直してください" });
    }

    if (body.action === "finish") {
      const fileId = String(body.fileId || "");
      if (!/^[\w\-]{20,}$/.test(fileId)) return res.status(400).json({ error: "動画の指定が正しくありません" });
      const j = await gas({ action: "finish", fileId });
      if (!/^https:\/\/drive\.google\.com\/file\/d\/[\w\-]+\/view$/.test(String(j.url || ""))) throw userErr("動画の共有リンクを受け取れませんでした");
      return res.status(200).json({ id: j.id, url: j.url, name: j.name || "" });
    }

    return res.status(400).json({ error: "できない操作です" });
  } catch (e) {
    console.error(e);
    if (e.userMessage) return res.status(502).json({ error: e.userMessage });
    return res.status(500).json({ error: "動画のアップロードに失敗しました", retry: true });
  }
};

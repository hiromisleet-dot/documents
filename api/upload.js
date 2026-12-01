// 写真を Notion にアップロードする Vercel 関数
// POST /api/upload   本文：画像そのもの（アプリ側で小さくしてから送る）
// ヘッダー：x-passcode, x-edit-passcode, x-filename, content-type(image/jpeg など)
// 返すもの：{ uploadId }  → /api/edit で本文に画像として追加するときに使う

const { cors, checkEditAuth, notion, readRaw } = require("../lib/common");

const MAX_BYTES = 4 * 1024 * 1024; // Vercel の上限（約4.5MB）に収まる大きさ
const ALLOWED = ["image/jpeg", "image/png", "image/webp", "image/gif"];

module.exports = async (req, res) => {
  cors(req, res, "POST, OPTIONS");
  if (req.method !== "POST") return res.status(405).json({ error: "POST で送ってください" });

  const authErr = checkEditAuth(req);
  if (authErr) return res.status(401).json({ error: authErr });

  const type = String(req.headers["content-type"] || "").split(";")[0].trim();
  if (!ALLOWED.includes(type)) return res.status(400).json({ error: "写真（JPEG・PNG・WebP・GIF）を選んでください" });

  try {
    const buf = await readRaw(req);
    if (!buf.length) return res.status(400).json({ error: "写真が空です" });
    if (buf.length > MAX_BYTES) return res.status(413).json({ error: "写真が大きすぎます（4MBまで）" });

    const ext = type.split("/")[1].replace("jpeg", "jpg");
    const raw = decodeURIComponent(String(req.headers["x-filename"] || ""));
    const filename = (raw.replace(/[^\w.\-ぁ-んァ-ヶ一-龠ー]/g, "_").slice(0, 80) || `photo.${ext}`);

    // 1) アップロードの枠を作る  2) 中身を送る
    const created = await notion("file_uploads", { method: "POST", body: { mode: "single_part", filename, content_type: type } });
    const form = new FormData();
    form.append("file", new Blob([buf], { type }), filename);
    await notion(`file_uploads/${created.id}/send`, { method: "POST", form });

    return res.status(200).json({ uploadId: created.id });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "写真のアップロードに失敗しました" });
  }
};

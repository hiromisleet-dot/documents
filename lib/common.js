// 編集まわりの Vercel 関数で使う共通部品
const NOTION_VERSION = "2025-09-03";

// 会社ごとに Vercel の環境変数で指定する
const IDS = {
  folder: process.env.DS_FOLDER,
  maker: process.env.DS_MAKER,
  video: process.env.DS_VIDEO,
  part: process.env.DS_PART,
  price: process.env.DS_PRICE,
  doc: process.env.DS_DOC,
  partner: process.env.DS_PARTNER, // 協力会社（なくても動く）
};
const plainId = (s) => String(s || "").replace(/-/g, "").toLowerCase();

// アプリから書き換えてよい列（種類ごと）。ここにない列は書き換えない
const EDITABLE = {
  video: { "名前": "title", "動画URL": "url", "備考": "rich_text" },
  part: { "名前": "title", "説明": "rich_text" },
  price: { "名前": "title", "品番": "rich_text", "定価": "number", "改定日": "date", "備考": "rich_text" },
  doc: { "名前": "title", "URL": "url", "本文": "rich_text" },
  folder: { "名前": "title", "説明": "rich_text" },
  partner: { "名前": "title", "代表者・担当者": "rich_text", "住所": "rich_text", "電話番号": "phone_number", "メール": "email", "特記事項": "rich_text", "色": "select" },
};

// 本文で文字を書き換えてよいブロック
const TEXT_BLOCKS = ["paragraph", "heading_1", "heading_2", "heading_3", "bulleted_list_item",
  "numbered_list_item", "quote", "callout", "toggle", "to_do"];

// 画面と関数は同じ住所（Vercel）から出すので、よその住所からの呼び出しは受けない
function cors(req, res) {
  res.setHeader("Cache-Control", "private, no-store");
}

// 見る用と編集用、2つのパスコードがそろったときだけ通す
function checkEditAuth(req) {
  const p = req.headers["x-passcode"] || "";
  const e = req.headers["x-edit-passcode"] || "";
  if (!process.env.APP_PASSCODE || p !== process.env.APP_PASSCODE) return "パスコードが違います";
  if (!process.env.EDIT_PASSCODE) return "編集用パスコードがまだ設定されていません";
  if (e !== process.env.EDIT_PASSCODE) return "編集用パスコードが違います";
  return null;
}

async function notion(path, { method = "GET", body, form } = {}) {
  const headers = { Authorization: `Bearer ${process.env.NOTION_TOKEN}`, "Notion-Version": NOTION_VERSION };
  if (body) headers["Content-Type"] = "application/json";
  const res = await fetch(`https://api.notion.com/v1/${path}`, {
    method,
    headers,
    body: form || (body ? JSON.stringify(body) : undefined),
  });
  if (!res.ok) {
    const txt = await res.text();
    const err = new Error(`Notion ${res.status}: ${txt.slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
  return res.status === 204 ? {} : res.json();
}

// Notion の文字は1かたまり2000字まで。長い文は分ける
function toRich(text) {
  const s = String(text || "");
  const out = [];
  for (let i = 0; i < s.length; i += 1900) out.push({ type: "text", text: { content: s.slice(i, i + 1900) } });
  return out;
}

// ページがこのアプリのDBのものか確かめ、種類を返す（よそのページは触らない）
async function pageKind(pageId) {
  const page = await notion(`pages/${pageId}`);
  const ds = plainId(page.parent && (page.parent.data_source_id || page.parent.database_id));
  const kind = Object.keys(IDS).find((k) => plainId(IDS[k]) === ds);
  return { page, kind };
}

async function readRaw(req) {
  if (Buffer.isBuffer(req.body)) return req.body;
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
}

// 列の値を、比べやすい文字にする
function propText(prop) {
  if (!prop) return "";
  switch (prop.type) {
    case "title": return (prop.title || []).map((t) => t.plain_text).join("");
    case "rich_text": return (prop.rich_text || []).map((t) => t.plain_text).join("");
    case "url": return prop.url || "";
    case "number": return prop.number == null ? "" : String(prop.number);
    case "date": return prop.date ? prop.date.start : "";
    case "select": return prop.select ? prop.select.name : "";
    case "phone_number": return prop.phone_number || "";
    case "email": return prop.email || "";
    default: return "";
  }
}

// ページの「今の状態」の指紋。編集を始めたときと保存するときで比べ、
// その間に Notion で誰かが変えていたら保存を止める
async function pageVersion(page, kind) {
  const crypto = require("crypto");
  const pageId = plainId(page.id);
  const props = {};
  for (const name of Object.keys(EDITABLE[kind] || {})) props[name] = propText(page.properties[name]);
  const blocks = [];
  let cursor;
  do {
    const j = await notion(`blocks/${pageId}/children?page_size=100${cursor ? `&start_cursor=${cursor}` : ""}`);
    for (const b of j.results) {
      const v = b[b.type] || {};
      const text = (v.rich_text || []).map((t) => t.plain_text).join("");
      const url = v.url || (v.external && v.external.url) || (v.file && v.file.url ? "file" : "") || "";
      blocks.push([plainId(b.id), b.type, text, url, b.has_children, b.last_edited_time]);
    }
    cursor = j.has_more ? j.next_cursor : undefined;
  } while (cursor);
  const version = crypto.createHash("sha256").update(JSON.stringify({ props, blocks })).digest("hex").slice(0, 32);
  return { version, props };
}

module.exports = { IDS, EDITABLE, TEXT_BLOCKS, cors, checkEditAuth, notion, toRich, pageKind, plainId, readRaw, pageVersion };

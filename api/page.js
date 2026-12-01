// 奥村商会 技術資料アプリ：Notion ページの本文（コンテンツエリア）を読み出す Vercel 関数
// GET /api/page?id=<ページID>   ヘッダー x-passcode に社内パスコード
// 本文のブロックを、画面で描きやすい形にそろえて返す

const NOTION_VERSION = "2025-09-03";
const CACHE_MS = 5 * 60 * 1000;
const MAX_DEPTH = 3;     // トグルや箇条書きの入れ子は3段まで読む
const MAX_BLOCKS = 400;  // 1ページで読むブロックの上限（暴走防止）

const cache = new Map(); // id -> { at, data }

async function notion(path) {
  const res = await fetch(`https://api.notion.com/v1/${path}`, {
    headers: {
      Authorization: `Bearer ${process.env.NOTION_TOKEN}`,
      "Notion-Version": NOTION_VERSION,
    },
  });
  if (!res.ok) {
    const body = await res.text();
    const err = new Error(`Notion ${res.status}: ${body.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

// 文字の飾り（太字・リンクなど）を残したまま、必要な情報だけにする
function rich(arr) {
  return (arr || []).map((t) => {
    const a = t.annotations || {};
    const run = { text: t.plain_text };
    const href = t.href || (t.text && t.text.link && t.text.link.url);
    if (href) run.href = href;
    ["bold", "italic", "strikethrough", "underline", "code"].forEach((k) => { if (a[k]) run[k] = true; });
    if (a.color && a.color !== "default") run.color = a.color;
    return run;
  });
}

function fileUrl(f) {
  if (!f) return "";
  if (f.type === "external") return f.external.url;
  if (f.type === "file") return f.file.url;
  if (f.type === "file_upload") return ""; // アップロード途中のものは出さない
  return "";
}

// ブロック1つを画面用の形に変える。出さない種類は null
function simplify(b) {
  const v = b[b.type] || {};
  const base = { id: b.id, type: b.type };
  switch (b.type) {
    case "paragraph":
    case "heading_1":
    case "heading_2":
    case "heading_3":
    case "bulleted_list_item":
    case "numbered_list_item":
    case "quote":
    case "toggle":
      return { ...base, text: rich(v.rich_text), color: v.color };
    case "to_do":
      return { ...base, text: rich(v.rich_text), checked: !!v.checked };
    case "callout":
      return {
        ...base,
        text: rich(v.rich_text),
        color: v.color,
        icon: v.icon && v.icon.type === "emoji" ? null : fileUrl(v.icon), // 絵文字は使わない
      };
    case "code":
      return { ...base, text: rich(v.rich_text), language: v.language };
    case "divider":
      return base;
    case "image":
    case "video":
    case "file":
    case "pdf":
    case "audio":
      return { ...base, url: fileUrl(v), caption: rich(v.caption), name: v.name || "" };
    case "bookmark":
    case "embed":
    case "link_preview":
      return { ...base, url: v.url || "", caption: rich(v.caption) };
    case "equation":
      return { ...base, text: [{ text: v.expression || "" }] };
    case "table":
      return { ...base, hasColumnHeader: !!v.has_column_header, hasRowHeader: !!v.has_row_header };
    case "table_row":
      return { ...base, cells: (v.cells || []).map(rich) };
    case "column_list":
    case "column":
    case "synced_block":
      return base;
    // child_database（リンクドビュー）や子ページ、目次などはアプリでは出さない
    default:
      return null;
  }
}

async function readChildren(blockId, depth, counter) {
  const out = [];
  let cursor;
  do {
    const q = `blocks/${blockId}/children?page_size=100${cursor ? `&start_cursor=${cursor}` : ""}`;
    const json = await notion(q);
    for (const b of json.results) {
      if (counter.n >= MAX_BLOCKS) return out;
      counter.n++;
      const s = simplify(b);
      if (!s) continue;
      if (b.has_children && depth < MAX_DEPTH) {
        s.children = await readChildren(b.id, depth + 1, counter);
      }
      out.push(s);
    }
    cursor = json.has_more ? json.next_cursor : undefined;
  } while (cursor && counter.n < MAX_BLOCKS);
  return out;
}

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");

  const pass = req.headers["x-passcode"] || "";
  if (!process.env.APP_PASSCODE || pass !== process.env.APP_PASSCODE) {
    return res.status(401).json({ error: "パスコードが違います" });
  }

  const id = String((req.query && req.query.id) || "").replace(/-/g, "");
  if (!/^[0-9a-f]{32}$/i.test(id)) return res.status(400).json({ error: "ページIDの形が正しくありません" });

  try {
    const fresh = req.query && req.query.refresh === "1";
    const hit = cache.get(id);
    if (!fresh && hit && Date.now() - hit.at < CACHE_MS) return res.status(200).json(hit.data);

    const data = { id, blocks: await readChildren(id, 0, { n: 0 }), updatedAt: new Date().toISOString() };
    cache.set(id, { at: Date.now(), data });
    return res.status(200).json(data);
  } catch (e) {
    console.error(e);
    if (e.status === 404) return res.status(404).json({ error: "ページが見つかりません" });
    return res.status(500).json({ error: "本文の読み込みに失敗しました" });
  }
};

module.exports._internal = { simplify, rich, readChildren };

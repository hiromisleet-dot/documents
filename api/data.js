// 奥村商会 技術資料アプリ：Notion からデータを読み出す Vercel 関数
// 必要な環境変数（Vercel の Settings → Environment Variables）
//   NOTION_TOKEN   : Notion インテグレーションのシークレット
//   APP_PASSCODE   : 社内共通パスコード
//   DS_FOLDER など : 各データベース（データソース）のID
//   APP_TITLE / APP_COMPANY : 画面に出すアプリ名と会社名（api/config.js）

const NOTION_VERSION = "2025-09-03";
const CACHE_MS = 5 * 60 * 1000; // 5分キャッシュ（Notion API の回数制限対策）

// 会社ごとに Vercel の環境変数で指定する
const ids = {
  folder: process.env.DS_FOLDER,
  maker: process.env.DS_MAKER,
  video: process.env.DS_VIDEO,
  part: process.env.DS_PART,
  price: process.env.DS_PRICE,
  doc: process.env.DS_DOC,
};
// 協力会社は入れていない会社もあるので、なくても動くようにする
const partnerId = process.env.DS_PARTNER;

let cache = { at: 0, data: null };

// ---------- Notion の値を読みやすい形にする ----------
function text(prop) {
  if (!prop) return "";
  const arr = prop.title || prop.rich_text || [];
  return arr.map((t) => t.plain_text).join("").trim();
}
function rel(prop) {
  return prop && prop.relation ? prop.relation.map((r) => r.id) : [];
}
function num(prop) {
  return prop && typeof prop.number === "number" ? prop.number : null;
}
function sel(prop) {
  return prop && prop.select ? prop.select.name : "";
}
function url(prop) {
  return prop && prop.url ? prop.url : "";
}
function date(prop) {
  return prop && prop.date ? prop.date.start : "";
}
function files(prop) {
  if (!prop || !prop.files) return [];
  return prop.files.map((f) => ({
    name: f.name,
    url: f.type === "external" ? f.external.url : f.file.url,
  }));
}
function icon(page) {
  const i = page.icon;
  if (!i) return null;
  if (i.type === "emoji") return { type: "emoji", value: i.emoji };
  if (i.type === "external") return { type: "image", value: i.external.url };
  if (i.type === "file") return { type: "image", value: i.file.url };
  if (i.type === "custom_emoji") return { type: "image", value: i.custom_emoji.url };
  return null;
}

// ---------- Notion API ----------
async function queryAll(dataSourceId) {
  const results = [];
  let cursor;
  do {
    const res = await fetch(`https://api.notion.com/v1/data_sources/${dataSourceId}/query`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.NOTION_TOKEN}`,
        "Notion-Version": NOTION_VERSION,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) }),
    });
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Notion ${res.status} (${dataSourceId}): ${body.slice(0, 300)}`);
    }
    const json = await res.json();
    results.push(...json.results.filter((p) => !p.in_trash && !p.archived));
    cursor = json.has_more ? json.next_cursor : undefined;
  } while (cursor);
  return results;
}

async function loadAll() {
  const [folders, makers, videos, parts, prices, docs] = await Promise.all([
    queryAll(ids.folder),
    queryAll(ids.maker),
    queryAll(ids.video),
    queryAll(ids.part),
    queryAll(ids.price),
    queryAll(ids.doc),
  ]);
  const partners = partnerId ? await queryAll(partnerId) : [];

  const makerName = {};
  makers.forEach((m) => (makerName[m.id] = text(m.properties["名前"])));
  const makerOf = (p) => rel(p["メーカー"]).map((id) => makerName[id]).filter(Boolean).join("・");

  const base = (page, type) => {
    const p = page.properties;
    return {
      id: page.id,
      type,
      name: text(p["名前"]),
      folderIds: rel(p["フォルダ"]),
      order: num(p["表示順"]),
      icon: icon(page),
      notionUrl: page.url,
      edited: page.last_edited_time || "", // 並べ替え（更新が新しい順）に使う
    };
  };

  const items = [
    ...videos.map((pg) => {
      const p = pg.properties;
      return { ...base(pg, "video"), maker: makerOf(p), model: sel(p["型"]), url: url(p["動画URL"]), note: text(p["備考"]) };
    }),
    ...parts.map((pg) => {
      const p = pg.properties;
      return { ...base(pg, "part"), category: sel(p["部材種類"]), description: text(p["説明"]), images: files(p["画像"]) };
    }),
    ...prices.map((pg) => {
      const p = pg.properties;
      return {
        ...base(pg, "price"),
        maker: makerOf(p),
        category: sel(p["部材種類"]),
        partNo: text(p["品番"]),
        price: num(p["定価"]),
        revised: date(p["改定日"]),
        note: text(p["備考"]),
      };
    }),
    ...docs.map((pg) => {
      const p = pg.properties;
      return {
        ...base(pg, "doc"),
        maker: makerOf(p),
        url: url(p["URL"]),
        files: files(p["ファイル"]),
        body: text(p["本文"]),
      };
    }),
    ...partners.map((pg) => {
      const p = pg.properties;
      return {
        ...base(pg, "partner"),
        person: text(p["代表者・担当者"]),
        address: text(p["住所"]),
        note: text(p["特記事項"]),
        phone: (p["電話番号"] && p["電話番号"].phone_number) || "",
        email: (p["メール"] && p["メール"].email) || "",
        mark: sel(p["色"]),
      };
    }),
  ];

  return {
    partnerEnabled: !!partnerId,
    updatedAt: new Date().toISOString(),
    makers: makers.map((m) => ({ id: m.id, name: text(m.properties["名前"]), order: num(m.properties["表示順"]) })),
    folders: folders.map((pg) => {
      const p = pg.properties;
      return {
        id: pg.id,
        name: text(p["名前"]),
        parentId: rel(p["親フォルダ"])[0] || null,
        order: num(p["表示順"]),
        description: text(p["説明"]),
        group: sel(p["グループ"]),
        icon: icon(pg),
      };
    }),
    items,
  };
}

// ---------- 入口 ----------
module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");

  const pass = req.headers["x-passcode"] || "";
  if (!process.env.APP_PASSCODE || pass !== process.env.APP_PASSCODE) {
    return res.status(401).json({ error: "パスコードが違います" });
  }

  const missing = Object.entries(ids).filter(([, v]) => !v).map(([k]) => "DS_" + k.toUpperCase());
  if (missing.length) return res.status(500).json({ error: `Vercelの環境変数が足りません：${missing.join("、")}` });

  try {
    const fresh = req.query && req.query.refresh === "1";
    if (!fresh && cache.data && Date.now() - cache.at < CACHE_MS) {
      return res.status(200).json(cache.data);
    }
    const data = await loadAll();
    cache = { at: Date.now(), data };
    return res.status(200).json(data);
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "Notion からの読み込みに失敗しました" });
  }
};

module.exports._internal = { loadAll, text, rel, files };

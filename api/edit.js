// アプリからの編集を Notion に保存する Vercel 関数
// POST /api/edit   ヘッダー：x-passcode, x-edit-passcode
// 本文（JSON）：
// {
//   check: true                         // パスコードの確認だけしたいとき
//   prepare: true, pageId               // 編集を始めるとき：今の値と「指紋」を返す
//   create: { kind, folderId, makerId, props, order }  // 新しいページを作る（フォルダや資料）
//   move: { pageId, fromFolderId, toFolderId }          // 資料やフォルダを別のフォルダに移す
//   trash: { pageId }                    // 資料を削除する（Notionのゴミ箱に入れる。30日はNotionから戻せる）
//   baseVersion                         // 編集を始めたときの指紋（保存時に必須）
//   pageId, editor,                     // どのページを、誰が
//   props:  { "定価": 8000, ... },      // 書き換える列（EDITABLE にあるものだけ）
//   update: [{ id, text }],             // 本文の文字の書き換え
//   remove: [id, ...],                  // 本文から消すブロック
//   append: [{ kind:"text"|"heading", text } | { kind:"image", uploadId, caption } | { kind:"video", url }]
//   summary: "変更内容の要約"            // コメントに残す文
// }

const { IDS, EDITABLE, TEXT_BLOCKS, cors, checkEditAuth, notion, toRich, pageKind, plainId, pageVersion } = require("../lib/common");

const LIMIT = 50; // 1回の保存で触れるブロック数の上限

// 協力会社の「色」で選べる値（Notionの選択肢と同じ）
const COLORS = ["黄色", "グレー", "赤", "オレンジ", "緑", "青", "紫", "ピンク", "茶色"];
function propValue(type, v) {
  switch (type) {
    case "title": {
      const s = String(v || "").trim();
      if (!s) throw badInput("名前を空にはできません");
      return { title: toRich(s) };
    }
    case "rich_text": return { rich_text: toRich(v) };
    case "url": {
      const s = String(v || "").trim();
      if (s && !/^https?:\/\//i.test(s)) throw badInput("URLは https:// から始まる形で入れてください");
      return { url: s || null };
    }
    case "number": {
      if (v === "" || v == null) return { number: null };
      const n = Number(String(v).replace(/[,，¥￥円\s]/g, ""));
      if (!Number.isFinite(n)) throw badInput("数字を入れてください");
      return { number: n };
    }
    case "date": {
      const s = String(v || "").trim();
      if (s && !/^\d{4}-\d{2}-\d{2}$/.test(s)) throw badInput("日付の形が正しくありません");
      return { date: s ? { start: s } : null };
    }
    case "select": {
      const s = String(v || "").trim();
      if (s && !COLORS.includes(s)) throw badInput("選べない色です");
      return { select: s ? { name: s } : null };
    }
    case "phone_number": {
      const s = String(v || "").trim();
      if (s && !/^[0-9０-９+()\-ー－\s]{6,20}$/.test(s)) throw badInput("電話番号の形が正しくありません");
      return { phone_number: s || null };
    }
    case "email": {
      const s = String(v || "").trim();
      if (s && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) throw badInput("メールアドレスの形が正しくありません");
      return { email: s || null };
    }
    default: throw badInput("この列は書き換えられません");
  }
}
function badInput(msg) { const e = new Error(msg); e.userMessage = msg; return e; }

function newBlock(a) {
  if (a.kind === "text") return { type: "paragraph", paragraph: { rich_text: toRich(a.text) } };
  if (a.kind === "heading") return { type: "heading_2", heading_2: { rich_text: toRich(a.text) } };
  if (a.kind === "image") {
    if (!a.uploadId) throw badInput("写真のアップロードが終わっていません");
    return { type: "image", image: { type: "file_upload", file_upload: { id: a.uploadId }, caption: toRich(a.caption || "") } };
  }
  if (a.kind === "video") {
    const u = String(a.url || "").trim();
    if (!/^https:\/\//i.test(u)) throw badInput("動画のURLは https:// から始まる形で入れてください");
    // Googleドライブなどはどの動画サービスでも出せる「埋め込み」で入れる
    return { type: "embed", embed: { url: u } };
  }
  throw badInput("追加できない種類です");
}

module.exports = async (req, res) => {
  cors(req, res, "POST, OPTIONS");
  if (req.method !== "POST") return res.status(405).json({ error: "POST で送ってください" });

  const authErr = checkEditAuth(req);
  if (authErr) return res.status(401).json({ error: authErr });

  const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
  if (body.check) return res.status(200).json({ ok: true });

  const pageId = plainId(body.pageId);
  const editor = String(body.editor || "").trim().slice(0, 40);

  // 編集を始めるとき：最新の値と指紋を返す（キャッシュを通さない）
  if (body.prepare) {
    if (!/^[0-9a-f]{32}$/.test(pageId)) return res.status(400).json({ error: "ページIDの形が正しくありません" });
    try {
      const { page, kind } = await pageKind(pageId);
      if (!kind || !EDITABLE[kind]) return res.status(403).json({ error: "このページはアプリから編集できません" });
      const { version, props } = await pageVersion(page, kind);
      return res.status(200).json({ version, props });
    } catch (e) {
      console.error(e);
      return res.status(500).json({ error: "編集の準備に失敗しました" });
    }
  }

  if (!editor) return res.status(400).json({ error: "編集する人の名前を入れてください" });
  if (body.create) return createPage(body.create, editor, res);
  if (body.move) return movePage(body.move, editor, res);
  if (body.trash) return trashPage(body.trash, editor, res);

  if (!/^[0-9a-f]{32}$/.test(pageId)) return res.status(400).json({ error: "ページIDの形が正しくありません" });
  const props = body.props || {};
  const update = Array.isArray(body.update) ? body.update : [];
  const remove = Array.isArray(body.remove) ? body.remove : [];
  const append = Array.isArray(body.append) ? body.append : [];
  if (update.length + remove.length + append.length > LIMIT) {
    return res.status(400).json({ error: `1回で変えられるのは${LIMIT}か所までです。分けて保存してください` });
  }

  try {
    // このアプリのDBのページかを確かめる
    const { page, kind } = await pageKind(pageId);
    if (!kind || !EDITABLE[kind]) return res.status(403).json({ error: "このページはアプリから編集できません" });
    const allowed = EDITABLE[kind];

    // 編集を始めてから Notion でページが変わっていたら、上書きしないで止める
    if (!body.baseVersion) return res.status(400).json({ error: "編集画面を開き直してから保存してください" });
    const now = await pageVersion(page, kind);
    if (now.version !== body.baseVersion) {
      return res.status(409).json({ error: "conflict", message: "編集しているあいだに、Notionでこのページが変更されました" });
    }

    // 1) 列の書き換え
    const properties = {};
    for (const [name, v] of Object.entries(props)) {
      if (!allowed[name]) return res.status(400).json({ error: `「${name}」はアプリから書き換えられません` });
      properties[name] = propValue(allowed[name], v);
    }
    if (Object.keys(properties).length) await notion(`pages/${pageId}`, { method: "PATCH", body: { properties } });

    // 2) 本文の書き換え・削除（このページの直下のブロックだけ）
    const checkBlock = async (id) => {
      const b = await notion(`blocks/${plainId(id)}`);
      if (plainId(b.parent && b.parent.page_id) !== pageId) throw badInput("このページの本文ではないブロックが含まれています");
      return b;
    };
    for (const u of update) {
      const b = await checkBlock(u.id);
      if (!TEXT_BLOCKS.includes(b.type)) throw badInput("文字以外のブロックは書き換えられません");
      await notion(`blocks/${b.id}`, { method: "PATCH", body: { [b.type]: { rich_text: toRich(u.text) } } });
    }
    for (const id of remove) {
      const b = await checkBlock(id);
      await notion(`blocks/${b.id}`, { method: "DELETE" });
    }

    // 3) 本文の最後に追加
    if (append.length) {
      await notion(`blocks/${pageId}/children`, { method: "PATCH", body: { children: append.map(newBlock) } });
    }

    // 4) 誰がいつ何を変えたかをページのコメントに残す
    const when = new Date().toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" });
    const summary = String(body.summary || "").slice(0, 1500);
    try {
      await notion("comments", {
        method: "POST",
        body: { parent: { page_id: pageId }, rich_text: toRich(`【アプリから編集】${editor}（${when}）\n${summary}`) },
      });
    } catch (e) {
      console.error("comment failed", e.message); // コメントが残せなくても保存は成功として返す
    }

    return res.status(200).json({ ok: true, savedAt: new Date().toISOString() });
  } catch (e) {
    console.error(e);
    if (e.userMessage) return res.status(400).json({ error: e.userMessage });
    return res.status(500).json({ error: "保存に失敗しました。時間をおいてもう一度お試しください" });
  }
};


// ---------- 新しいページを作る ----------
// フォルダの中に、サブフォルダ・動画・部材説明・部材定価・資料を作る
const CREATABLE = ["folder", "video", "part", "price", "doc", "partner"];
const ORDER_KINDS = ["folder", "doc", "partner"]; // 表示順の列があるDB

async function createPage(c, editor, res) {
  try {
    const kind = String(c.kind || "");
    if (!CREATABLE.includes(kind) || !IDS[kind]) return res.status(400).json({ error: "作れない種類です" });
    const allowed = EDITABLE[kind];
    const inProps = c.props || {};
    if (!String(inProps["名前"] || "").trim()) return res.status(400).json({ error: "名前を入れてください" });

    const properties = {};
    for (const [name, v] of Object.entries(inProps)) {
      if (!allowed[name]) return res.status(400).json({ error: `「${name}」はアプリから入れられません` });
      if (v === "" || v == null) continue;
      properties[name] = propValue(allowed[name], v);
    }

    // 入れる先のフォルダが、このアプリのフォルダかを確かめる
    const folderId = plainId(c.folderId);
    if (folderId) {
      if (!/^[0-9a-f]{32}$/.test(folderId)) return res.status(400).json({ error: "フォルダの指定が正しくありません" });
      const { kind: fk } = await pageKind(folderId);
      if (fk !== "folder") return res.status(400).json({ error: "入れる先がフォルダではありません" });
      properties[kind === "folder" ? "親フォルダ" : "フォルダ"] = { relation: [{ id: folderId }] };
    } else if (kind !== "folder") {
      return res.status(400).json({ error: "資料はフォルダの中に作ってください" });
    }

    // メーカー（動画・定価・資料）
    const makerId = plainId(c.makerId);
    if (makerId && ["video", "price", "doc"].includes(kind)) {
      const mk = await notion(`pages/${makerId}`);
      const ds = plainId(mk.parent && (mk.parent.data_source_id || mk.parent.database_id));
      if (ds !== plainId(IDS.maker)) return res.status(400).json({ error: "メーカーの指定が正しくありません" });
      properties["メーカー"] = { relation: [{ id: makerId }] };
    }

    if (ORDER_KINDS.includes(kind) && Number.isFinite(Number(c.order))) properties["表示順"] = { number: Number(c.order) };

    // DBのテンプレート（あれば）を当てて作る。テンプレートがないDBなら、そのまま作る
    const base = { parent: { type: "data_source_id", data_source_id: IDS[kind] }, properties };
    let page;
    try { page = await notion("pages", { method: "POST", body: { ...base, template: { type: "default" } } }); }
    catch (e) { if (e.status !== 400) throw e; page = await notion("pages", { method: "POST", body: base }); }

    const when = new Date().toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" });
    try {
      await notion("comments", { method: "POST", body: { parent: { page_id: page.id }, rich_text: toRich(`【アプリから作成】${editor}（${when}）`) } });
    } catch (e) { console.error("comment failed", e.message); }

    return res.status(200).json({ ok: true, id: plainId(page.id), url: page.url });
  } catch (e) {
    console.error(e);
    if (e.userMessage) return res.status(400).json({ error: e.userMessage });
    return res.status(500).json({ error: "ページを作れませんでした。時間をおいてもう一度お試しください" });
  }
}


// ---------- 別のフォルダに移す ----------
// 資料：フォルダ列の「元のフォルダ」を「移す先」に入れ替える
// フォルダ：親フォルダを入れ替える（自分の中や、自分より下のフォルダには移せない）
async function movePage(mv, editor, res) {
  try {
    const pageId = plainId(mv.pageId);
    const toId = plainId(mv.toFolderId); // 空ならいちばん上（フォルダのときだけ）
    const fromId = plainId(mv.fromFolderId);
    if (!/^[0-9a-f]{32}$/.test(pageId)) return res.status(400).json({ error: "移すページの指定が正しくありません" });
    if (toId && !/^[0-9a-f]{32}$/.test(toId)) return res.status(400).json({ error: "移す先の指定が正しくありません" });

    const { page, kind } = await pageKind(pageId);
    if (!kind || !EDITABLE[kind]) return res.status(403).json({ error: "このページはアプリから移せません" });

    let toName = "いちばん上";
    if (toId) {
      const { page: to, kind: tk } = await pageKind(toId);
      if (tk !== "folder") return res.status(400).json({ error: "移す先がフォルダではありません" });
      toName = (to.properties["名前"].title || []).map((t) => t.plain_text).join("");
    } else if (kind !== "folder") {
      return res.status(400).json({ error: "資料はどれかのフォルダの中に入れてください" });
    }

    const relName = kind === "folder" ? "親フォルダ" : "フォルダ";
    const current = ((page.properties[relName] || {}).relation || []).map((r) => plainId(r.id));

    if (kind === "folder") {
      if (toId === pageId) return res.status(400).json({ error: "フォルダを自分の中には移せません" });
      // 移す先の親をたどり、自分が出てきたら「自分の下」なので止める
      let cur = toId, guard = 0;
      while (cur && guard++ < 50) {
        const { page: p } = await pageKind(cur);
        const parent = ((p.properties["親フォルダ"] || {}).relation || [])[0];
        cur = parent ? plainId(parent.id) : "";
        if (cur === pageId) return res.status(400).json({ error: "自分より下のフォルダには移せません" });
      }
    }

    let next;
    if (kind === "folder") next = toId ? [toId] : [];
    else {
      // 同じ資料がいくつかのフォルダに入っているときは、元のフォルダだけを入れ替える
      next = current.filter((id) => id !== fromId && id !== toId);
      next.push(toId);
    }
    if (JSON.stringify(next) === JSON.stringify(current)) return res.status(200).json({ ok: true, unchanged: true });

    await notion(`pages/${pageId}`, { method: "PATCH", body: { properties: { [relName]: { relation: next.map((id) => ({ id })) } } } });

    const when = new Date().toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" });
    try {
      await notion("comments", { method: "POST", body: { parent: { page_id: pageId }, rich_text: toRich(`【アプリから移動】${editor}（${when}）\n「${toName}」に移しました`) } });
    } catch (e) { console.error("comment failed", e.message); }

    return res.status(200).json({ ok: true });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "移せませんでした。時間をおいてもう一度お試しください" });
  }
}


// ---------- 資料を削除する ----------
// Notionのゴミ箱に入れるだけ（消えきらない）。Notionのゴミ箱から戻せる。フォルダはここでは消さない
const TRASHABLE = ["video", "part", "price", "doc", "partner"];
async function trashPage(t, editor, res) {
  try {
    const pageId = plainId(t.pageId);
    if (!/^[0-9a-f]{32}$/.test(pageId)) return res.status(400).json({ error: "削除するページの指定が正しくありません" });
    const { page, kind } = await pageKind(pageId);
    if (!kind || !TRASHABLE.includes(kind)) return res.status(403).json({ error: "このページはアプリから削除できません" });
    if (page.in_trash || page.archived) return res.status(200).json({ ok: true, already: true });

    // 先に記録を残してから、ゴミ箱に入れる（ゴミ箱のページにはコメントを足せないため）
    const when = new Date().toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" });
    try {
      await notion("comments", { method: "POST", body: { parent: { page_id: pageId }, rich_text: toRich(`【アプリから削除】${editor}（${when}）\nNotionのゴミ箱に入れました。ゴミ箱から元に戻せます。`) } });
    } catch (e) { console.error("comment failed", e.message); }
    await notion(`pages/${pageId}`, { method: "PATCH", body: { in_trash: true } });
    return res.status(200).json({ ok: true });
  } catch (e) {
    console.error(e);
    if (e.userMessage) return res.status(400).json({ error: e.userMessage });
    return res.status(500).json({ error: "削除できませんでした。時間をおいてもう一度お試しください" });
  }
}

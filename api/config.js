// 会社ごとの表示設定を、Vercel の環境変数から画面に渡す（/config.js で読み込む）
// ここには秘密の値（トークン・パスコード）を入れない
module.exports = (req, res) => {
  const cfg = {
    API_URL: "/api/data",
    TITLE: process.env.APP_TITLE || "技術資料",
    COMPANY: process.env.APP_COMPANY || "",
    // 動画のアップロード（ドライブ）を使う会社だけ true。中身の値は画面に出さない
    VIDEO_UPLOAD: !!(process.env.DRIVE_GAS_URL && process.env.DRIVE_GAS_SECRET),
  };
  res.setHeader("Content-Type", "application/javascript; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.status(200).send(`window.APP_CONFIG=${JSON.stringify(cfg)};`);
};

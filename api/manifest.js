// ホーム画面に入れたときのアプリ名などを、Vercel の環境変数（APP_TITLE）に合わせて返す
module.exports = (req, res) => {
  const title = process.env.APP_TITLE || "技術資料";
  const company = process.env.APP_COMPANY || "";
  const manifest = {
    name: title,
    short_name: title,
    description: company ? `${company}の${title}` : title,
    lang: "ja",
    start_url: "/",
    scope: "/",
    display: "standalone",
    orientation: "portrait",
    background_color: "#f6f5f2",
    theme_color: "#373530",
    icons: [
      { src: "/icon-192.png?v=20261203b", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icon-512.png?v=20261203b", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/icon-maskable-512.png?v=20261203b", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
  res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.status(200).send(JSON.stringify(manifest));
};

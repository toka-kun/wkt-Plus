// Twitch の HLS マニフェスト（m3u8）だけを中継する小さなプロキシ。
//
// なぜ必要か:
//   - usher.ttvnw.net (master プレイリスト) は ACAO を返さないので、ブラウザの fetch / hls.js は読めない
//   - *.playlist.ttvnw.net (variant プレイリスト) は foreign Origin が付くと 403 を返す
//   一方、映像セグメント (*.hls.ttvnw.net 等) は ACAO: * で誰でも読めるので、ここでは中継しない。
//   通信量の 99% 以上はセグメントなので、これで中継量を 1/100 程度に抑えられる。
//
// 動き:
//   - usher の master を取得 → プレイリスト内の variant URL (絶対URL) だけを "/other/ttv/proxy?u=..." に書き換えて返す
//   - variant の中身はそのまま返す (segment URL は絶対URLのまま → ブラウザが CDN から直接取得する)
//   - 圧縮はしない (m3u8 は恒等(identity)エンコーディングで返すこと。HLS の再生系 —
//     Apple の AVFoundation (Safari native HLS) など — は Content-Encoding(br/gzip) を
//     透過的に解凍せず、プレイリストのパースに失敗して MEDIA_ERR_SRC_NOT_SUPPORTED になるため)。
//     本文はたかだか十数KBなので圧縮しても得はない。Content-Length は常に恒等本文の長さ。
//
// セキュリティ:
//   - **このアプリ内 (同一オリジン) から呼ばれた時だけ通す**。URL をそのまま開いた場合
//     (アドレスバー・ブックマーク・他サイトのリンク) や他ドメインからの fetch は 403。
//     判定は Sec-Fetch-Site (対応ブラウザ) → Referer / Origin (非対応ブラウザ) の順。
//     Sec-Fetch-Site: same-origin 以外 (cross-site / same-site / none) はすべて拒否。
//   - https のみ・ユーザー情報なし・host は usher.ttvnw.net と *.playlist.ttvnw.net のみ許可 (SSRF 対策)
//   - リダイレクトは許可 host へ同一経路でしか追わない (最大 MAX_REDIRECTS 回)
//   - 本文は最大 MAX_BYTES (1MB) まで。超えたら 502
//   - タイムアウト TIMEOUT_MS
const express = require("express");
const router = express.Router();

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:159.0) Gecko/20100101 Firefox/159.0";
const PROXY_PATH = "/other/ttv/proxy";
const MAX_BYTES = 1024 * 1024;
const TIMEOUT_MS = 10000;
const MAX_REDIRECTS = 2;

// このアプリ内から呼ばれたかどうか。
//   1) Sec-Fetch-Site があれば、それだけを見る。same-origin 以外は拒否
//      (cross-site / same-site / none = アドレスバー直開き・他サイトのリンク・ブックマーク)
//   2) Sec-Fetch-Site を送らない環境 (Safari 16.4 未満など) は Referer → Origin の順で host を比べる
//   3) どちらも無ければ拒否 (curl や直リンク)
// 注意: Referer はブラウザが付ける値で、他サイトの JS が偽装することはできない
//       (Forbidden header ではなくても、Referer を上書きできるのは同一オリジンだけ)。
function isSameApp(req) {
  const self = (req.get("x-forwarded-host") || req.get("host") || "").toLowerCase();
  if (!self) return false;
  const site = req.get("sec-fetch-site");
  if (site) return site.toLowerCase() === "same-origin";
  for (const name of ["referer", "origin"]) {
    const v = req.get(name);
    if (!v) continue;
    try { return new URL(v).host.toLowerCase() === self; } catch { return false; }
  }
  return false;
}

// https かつ host が許可リストに合致し、ユーザー情報・標準外ポートを持たない URL だけを通す
function parseUpstream(raw) {
  let url;
  try { url = new URL(String(raw || "")); } catch { return null; }
  if (url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  if (url.port && url.port !== "443") return null;
  const h = url.hostname.toLowerCase();
  if (h === "usher.ttvnw.net") return url;
  if (h === "playlist.ttvnw.net" || /^[a-z0-9-]+(\.[a-z0-9-]+)*\.playlist\.ttvnw\.net$/.test(h)) return url;
  return null;
}

const isUsher = (url) => url.hostname.toLowerCase() === "usher.ttvnw.net";

// master プレイリスト内の variant (絶対URL) だけを、このプロキシ経由に書き換える。
// セグメント・EXT-X-KEY・EXT-X-MAP など、その他の絶対URLはそのまま残す (ブラウザが直接読む)。
function rewriteMaster(text) {
  return text.replace(/https:\/\/[A-Za-z0-9.-]*playlist\.ttvnw\.net\/[^\s"',]+/g, (m) => PROXY_PATH + "?u=" + encodeURIComponent(m));
}

// Origin を付けずに取得する (付けると variant が 403 になる)。
// リダイレクトは手動で処理し、遷移先を毎回 parseUpstream で再検証する。
async function fetchUpstream(url, redirectsLeft) {
  const res = await fetch(url, {
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: { "User-Agent": UA, "Accept": "application/vnd.apple.mpegurl, application/x-mpegURL, */*" },
  });
  if (res.status >= 300 && res.status < 400) {
    if (redirectsLeft <= 0) throw new Error("リダイレクトが多すぎます");
    const loc = res.headers.get("location");
    let next = null;
    try { next = loc && parseUpstream(new URL(loc, url).toString()); } catch { /* fall through */ }
    if (!next) throw new Error("許可されていないリダイレクト先です");
    return fetchUpstream(next, redirectsLeft - 1);
  }
  return res;
}

async function readBodyWithLimit(res) {
  const cl = Number(res.headers.get("content-length") || 0);
  if (cl > MAX_BYTES) throw new Error("マニフェストが大きすぎます (Content-Length: " + cl + ")");
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) { await reader.cancel(); throw new Error("マニフェストが大きすぎます (1MB超)"); }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

router.get("/", async (req, res) => {
  // アプリ外からの利用を拒否 (URL 直開き・他ドメインからのアクセス)
  if (!isSameApp(req)) {
    console.error("TTV proxy denied: Sec-Fetch-Site=" + (req.get("sec-fetch-site") || "-") + " Referer=" + (req.get("referer") ? "有" : "無"));
    return res.status(403).type("text/plain; charset=utf-8").send("このアプリ内からのみ利用できます。\n");
  }
  const upstream = parseUpstream(req.query.u);
  if (!upstream) {
    return res.status(400).type("text/plain; charset=utf-8").send("許可されていないURLです。\n");
  }
  try {
    const up = await fetchUpstream(upstream, MAX_REDIRECTS);
    if (!up.ok) {
      console.error("TTV proxy upstream HTTP " + up.status + " for " + upstream.hostname);
      return res.status(502).type("text/plain; charset=utf-8").send("TwitchがHTTP " + up.status + " を返しました。\n");
    }
    let body = await readBodyWithLimit(up);
    let text = body.toString("utf8");
    if (isUsher(upstream)) text = rewriteMaster(text);
    body = Buffer.from(text, "utf8");

    // 圧縮はしない (上のコメント参照)。HLS プレイリストの再生系は Content-Encoding を
    // 解凍しない。中身は小さいので恒等で返す。
    res.status(200);
    res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
    res.setHeader("Content-Length", String(body.length));
    // no-transform: CDN/エッジによる再エンコード禁止 (Vercel/Cloudflare が
    // Content-Encoding を付け替えて AVFoundation を壊すのを防ぐ)
    res.setHeader("Cache-Control", "no-store, no-transform");
    // 同一オリジン専用なので CORS 許可は不要。他サイトからの読み込み・埋め込みも拒否する
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.send(body);
  } catch (e) {
    console.error("TTV proxy error:", e);
    if (!res.headersSent) {
      const msg = e && e.name === "TimeoutError" ? "Twitchへの接続がタイムアウトしました。" : "プロキシでエラーが発生しました: " + (e && e.message ? e.message : e);
      res.status(502).type("text/plain; charset=utf-8").send(msg + "\n");
    }
  }
});

module.exports = router;

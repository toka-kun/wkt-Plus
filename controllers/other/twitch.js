const express = require("express");
const router = express.Router();

// twitch-gql-queries は ESM 専用なので require() は使えない。import() で1回だけ読み込む
let mod;
const T = () => (mod ||= import("twitch-gql-queries"));

const BASE = "/other/ttv";
// 一覧・チャンネル情報のキャッシュ。60 秒では再訪でほぼ必ず外れるので 5 分にした
const TTL = 5 * 60 * 1000;
// twitch-gql-queries と同じ Client-Id。パッケージは headers を渡すと Client-Id を上書きして消すので、こちらで一緒に付ける。
// User-Agent は streamlink と同じ。UA の無い通信は、Twitch に断られることがある。
const CLIENT_ID = "kimne78kx3ncx6brgo4mv6wki5h1ko";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:159.0) Gecko/20100101 Firefox/159.0";
const MAX_CACHE = 100;
// メモリキャッシュのみ。Vercel/Netlifyでは再起動で消えるので効きは弱い。
const cache = new Map();

const fail = (status, msg) => Object.assign(new Error("HTTP " + status), { status, msg });

// 補助的な情報のクエリ用。取得に失敗してもページの表示は続けたいので、失敗したら null を返す
const soft = (p) => p.catch((e) => { console.error("Twitch soft query error:", e.message); return null; });

// list = [["クエリ名", 変数], ...]。1回の通信にまとめて送る。ttl を省略したらキャッシュしない (再生トークン・視聴者数など、古い値に意味が無いもの)
async function gql(list, ttl = 0) {
  const key = ttl && JSON.stringify(list);
  const hit = ttl && cache.get(key);
  if (hit && Date.now() - hit.time < ttl) return hit.data;

  const q = await T();
  const res = await q.gqlRequest(
    list.map(([name, vars]) => q.getQuery(q[name], vars)),
    { signal: AbortSignal.timeout(8000), headers: { "Client-Id": CLIENT_ID, "User-Agent": UA } }
  );
  const data = res.map((r) => {
    if (!r || !r.data) throw new Error((r && r.errors && r.errors[0] && r.errors[0].message) || "データがありません");
    return r.data;
  });

  if (ttl) {
    if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value);
    cache.set(key, { time: Date.now(), data });
  }
  return data;
}

// ---- 表示用の整形 ----
const E = encodeURIComponent;
const fmt = (n) => Number(n || 0).toLocaleString("ja-JP");
// ゲームの slug は streams / clips / videos / directories の全経路で取れる（実測）
const gameUrl = (g) => (g && g.slug ? `${BASE}/cat/${E(g.slug)}` : "");
// 一万以上は Twitch と同じ「62.4万」表記、それ未満はカンマ区切り（サムネ上の数字もこれで 180px に収める）
const short = (n) => (n == null ? "" : n >= 10000 ? `${(n / 10000).toFixed(1).replace(/\.0$/, "")}万` : fmt(n));
// フォロワー数（無ければ空文字。0 は「0人」ではなく出さない）
const fans = (n) => (n == null ? "" : `${short(n)}フォロワー`);
// user オブジェクトからフォロワー数を取り出す（クエリによって user.followers が無いものがある）
const followersOf = (u) => (u && u.followers && u.followers.totalCount != null ? u.followers.totalCount : null);
const day = (s) => (s ? String(s).slice(0, 10) : "");
// Twitch と同じ相対表記（4年前 / 7日前 / 昨日 / 5時間前）
function ago(s) {
  if (!s) return "";
  const t = new Date(s).getTime();
  if (!t) return "";
  const sec = Math.floor((Date.now() - t) / 1000);
  if (sec < 60) return "たった今";
  const m = Math.floor(sec / 60), h = Math.floor(sec / 3600), d = Math.floor(sec / 86400);
  if (m < 60) return `${m}分前`;
  if (h < 24) return `${h}時間前`;
  if (d === 1) return "昨日";
  if (d < 7) return `${d}日前`;
  if (d < 30) return `${Math.floor(d / 7)}週間前`;
  if (d < 365) return `${Math.floor(d / 30)}か月前`;
  return `${Math.floor(d / 365)}年前`;
}
const img = (u, w, h) => String(u || "").replace("{width}", w).replace("{height}", h);
// ゲームのボックスアート。.../516575-40x56.jpg のようなサイズ部分を差し替える
const art = (u, w, h) => img(u, w, h).replace(/-(\d+)x(\d+)\.(jpg|png)/, `-${w}x${h}.$3`);
const dur = (s) => {
  s = Math.floor(s || 0);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(x).padStart(2, "0");
};
const json = (v) => JSON.stringify(v === undefined ? null : v).replace(/</g, "\\u003c");

// カード = { href, img, title, sub, meta, badge, live }
const game = (g) => g && g.slug && {
  href: gameUrl(g),
  gameHref: gameUrl(g),
  img: img(g.templateBoxArtURL || g.avatarURL || g.boxArtURL, 285, 380),
  title: g.displayName,
  sub: g.viewersCount != null ? `${fmt(g.viewersCount)}人が視聴中` : "",
  // カテゴリーのタグ（FPS / Shooter / Action など）。最大2個
  tags: (g.tags || []).map((t) => t && t.localizedName).filter(Boolean).slice(0, 2),
};
const live = (n, b) => n && b && {
  href: `${BASE}/l/${E(b.login)}`,
  img: img(n.templatePreviewImageURL || n.previewImageURL, 440, 248),
  live: true,
  stat: n.viewersCount != null ? `${short(n.viewersCount)}人の視聴者` : "",
  title: n.title || (b.broadcastSettings && b.broadcastSettings.title) || b.displayName,
  // Twitch のカードと同じ並び: アイコン → 配信者名(+フォロワー) → カテゴリー → タグ
  channel: { name: b.displayName, login: b.login, avatar: b.profileImageURL || null },
  channelHref: b.login ? `${BASE}/ch/${E(b.login)}` : "",
  sub: [b.displayName, b.followers && b.followers.totalCount != null && fans(b.followers.totalCount)].filter(Boolean).join(" ・ "),
  meta: (n.game && n.game.displayName) || "", // 画質(1080p)は出さない
  gameHref: gameUrl(n.game),

  tags: ((n.freeformTags || []).map((t) => t && (t.name || t)).filter(Boolean)).slice(0, 3),
};
const vod = (v) => v && v.id && v.lengthSeconds != null && {
  href: `${BASE}/v/${v.id}${v.owner && v.owner.login ? "/" + E(v.owner.login) : ""}`,
  img: img(v.previewThumbnailURL || v.templatePreviewThumbnailURL, 440, 248),
  badge: dur(v.lengthSeconds),
  title: v.title || "(無題)",
  channel: v.owner ? { name: v.owner.displayName, login: v.owner.login, avatar: v.owner.profileImageURL } : null,
  // sub はカード 1 行目の配信者名の後ろに付く。フルネームの重複は出さない
  sub: v.owner ? [v.owner.displayName, v.owner.followers && v.owner.followers.totalCount != null && fans(v.owner.followers.totalCount)].filter(Boolean).join(" ・ ") : "",
  meta: (v.game && v.game.displayName) || "", // 日付と回視聴はサムネ上の stat に出している
  gameHref: gameUrl(v.game),
  // カード左はチャンネルのアイコンではなくカテゴリーのカバー（クリップと同じ扱い）。
  // ゲームが無いビデオ（アップロード等）は空にして、従来のチャンネルアイコンに戻す
  cover: v.game && v.game.boxArtURL ? art(v.game.boxArtURL, 144, 192) : "",
  channelHref: v.owner && v.owner.login ? `${BASE}/ch/${E(v.owner.login)}` : "",
  stat: v.viewCount != null ? `${short(v.viewCount)}回視聴` : "", // サムネは数値だけ（日付は下の行に出す）
  date: ago(v.publishedAt || v.createdAt),
};
const clip = (c) => c && c.slug && {
  href: `${BASE}/c/${E(c.slug)}${c.broadcaster && c.broadcaster.login ? "/" + E(c.broadcaster.login) : ""}`,
  img: c.thumbnailURL,
  badge: dur(c.durationSeconds),
  title: c.title || c.clipTitle || "(無題)",
  channel: c.broadcaster ? { name: c.broadcaster.displayName, login: c.broadcaster.login, avatar: c.broadcaster.profileImageURL } : null,
  sub: c.broadcaster ? [c.broadcaster.displayName, c.broadcaster.followers && c.broadcaster.followers.totalCount != null && fans(c.broadcaster.followers.totalCount)].filter(Boolean).join(" ・ ") : "",
  meta: "", // 回視聴と日付はサムネ上の stat に出しているので下の行では繰り返さない
  // カード左の丸アイコンはチャンネルのアイコンではなくカテゴリーのカバー（boxArt）を使う。
  // クリップは同じチャンネルのものが並ぶので、チャンネルのアイコンだと全部同じ絵になる。
  // クリップの一覧は game、チャンネルホームの棚は clipGame で返る（実測）。どちらでも拾う
  cover: ((c.game || c.clipGame) && (c.game || c.clipGame).boxArtURL) ? art((c.game || c.clipGame).boxArtURL, 144, 192) : "",
  gameHref: gameUrl(c.game),
  channelHref: c.broadcaster && c.broadcaster.login ? `${BASE}/ch/${E(c.broadcaster.login)}` : "",
  stat: c.viewCount != null || c.clipViewCount != null ? `${short(c.viewCount != null ? c.viewCount : c.clipViewCount)}回視聴` : "",
  date: ago(c.createdAt),
  // Twitch のクリップカードは「作成者」も出す
  curator: c.curator ? (c.curator.displayName || c.curator.login) : "",
};
const channel = (u) => u && u.login && {
  href: `${BASE}/ch/${E(u.login)}`,
  // 検索の Twitch はアイコンの代わりに配信中のサムネを出す（配信していなければアイコン）
  img: (u.stream && img(u.stream.templatePreviewImageURL || u.stream.previewImageURL, 440, 248)) || u.profileImageURL,
  channel: { name: u.displayName, login: u.login, avatar: u.profileImageURL || null },
  title: u.displayName,
  live: !!(u.stream && u.stream.id),
  stat: u.stream ? [u.stream.viewersCount != null && `${fmt(u.stream.viewersCount)}人`, u.stream.game && u.stream.game.displayName].filter(Boolean).join(" ・ ") : "",
  sub: fans(followersOf(u)),
  // 本題は配信タイトル。配信中でなければ説明文
  meta: (u.stream && u.broadcastSettings && u.broadcastSettings.title) || (u.lastBroadcast && u.lastBroadcast.title) || u.description || "",
  tags: ((u.stream && u.stream.freeformTags) || []).map((t) => t && (t.name || t)).filter(Boolean).slice(0, 3),
  // 配信していないチャンネルは「次の配信」と「新着ビデオ」を出す（Twitch の検索結果と同じ）
  video: (() => {
    const v = u.latestVideo && u.latestVideo.edges && u.latestVideo.edges[0] && u.latestVideo.edges[0].node;
    if (!v || !v.id) return null;
    return {
      href: `${BASE}/v/${v.id}${u.login ? "/" + E(u.login) : ""}`,
      img: img(v.templatePreviewThumbnailURL || v.previewThumbnailURL, 440, 248),
      badge: v.lengthSeconds != null ? dur(v.lengthSeconds) : "",
      title: v.title || "(無題)",
      meta: [v.game && v.game.displayName, ago(v.createdAt)].filter(Boolean).join(" ・ "),
    };
  })(),
};
const list = (edges, fn) => (edges || []).map((e) => fn(e.node || e.item)).filter(Boolean);

// 一覧クエリは broadcaster.profileImageURL を返さない (null) ことがあるので、
// 足りない分だけ StreamMetadataQuery をバッチで投げてアイコンを補完する。
// 30 分キャッシュ。キーはログイン 1 件ずつ (一覧の並びが 1 人変わっただけで全件取り直さないため)。
// 30 分がヒットしなかった配信者だけを 35 件ずつのバッチで取りに行く。
const AVATAR_TTL = 30 * 60 * 1000;
async function avatars(logins) {
  const need = [...new Set(logins.filter(Boolean))];
  if (!need.length) return {};
  const out = {}, miss = [];
  need.forEach((l) => {
    const hit = cache.get("av:" + l);
    if (hit && Date.now() - hit.time < AVATAR_TTL) out[l] = hit.url;
    else miss.push(l);
  });
  for (let i = 0; i < miss.length; i += 35) {
    const batch = miss.slice(i, i + 35);
    try {
      const rows = await gql(batch.map((l) => ["StreamMetadataQuery", { channelLogin: l }]), TTL);
      batch.forEach((l, j) => {
        const u = rows[j] && rows[j].user;
        if (!u) return;
        const url = u.profileImageURL || "";
        if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value);
        cache.set("av:" + l, { time: Date.now(), url });
        if (url) out[l] = url;
      });
    } catch (e) { /* 補完できなくてもカードは出す */ }
  }
  return out;
}

// カードにアイコンを差し込む (channel.avatar が null のものだけ)
const withAvatars = (cards, map) => cards.map((c) => (c.channel && !c.channel.avatar && map[c.channel.login] ? { ...c, channel: { ...c.channel, avatar: map[c.channel.login] } } : c));

// アイコンが欠けているカードがある時だけ補完する。
// 実測: DirectoryPage_Game(カテゴリーのライブ一覧) は 146 件すべて icon 無し。
// 一方 FilterableVideoTower / ClipsCardsUser / SearchResults のチャンネルは元から持っているので、
// ここで欠けが無ければ通信は起きない。
async function fillAvatars(cards) {
  const gaps = cards.filter((c) => c.channel && !c.channel.avatar).map((c) => c.channel.login).filter(Boolean);
  return gaps.length ? withAvatars(cards, await avatars(gaps)) : cards;
}

// Twitch の「次の配信」は今日/明日 + 時刻の範囲 + タイトル。schedule は日付だけでタイトルを持たないので、
// タイトルは配信予定のタイトル(scheduleSegment)が無ければ 0 件目を出す。
const WEEK = ["日", "月", "火", "水", "木", "金", "土"];
const hhmm = (d) => `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
function nextShow(seg) {
  if (!seg || !seg.startAt) return null;
  const start = new Date(seg.startAt);
  if (isNaN(start)) return null;
  const now = new Date();
  const d0 = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const days = Math.round((Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()) - d0) / 86400000);
  const day = days <= 0 ? "今日" : days === 1 ? "明日" : `${start.getUTCMonth() + 1}/${start.getUTCDate()}（${WEEK[start.getUTCDay()]}）`;
  const end = seg.endAt ? new Date(seg.endAt) : null;
  return { day, time: end && !isNaN(end) ? `${hhmm(start)} - ${hhmm(end)}` : hhmm(start), title: seg.title || "" };
}

// 一時的な失敗を許す版の gql。Twitch が "service error" を返したら null を返す（キャッシュしない）。
// Twitch は同じ問い合わせでも数十秒単位で失敗したり直ったりするので、呼び出し側で件数を下げて再試行する。
async function softGql(list) {
  try { return await gql(list, 0); } catch (e) { return null; }
}

// Twitch が一時的な "service error" を返すと null になるので、件数を下げて取り直す (24 → 12)。
// get(limit) は取得結果か null を返す。null が続いたら null を返し、呼び出し側が 502 にする。
async function retryFewer(get, sizes = [24, 12]) {
  for (const n of sizes) {
    const r = await get(n);
    if (r) return r;
  }
  return null;
}

// 一覧は 1 ページだけ表示する (「もっと見る」は出さない)。
// Twitch の GraphQL は cursor を渡すと "failed integrity check" で 2 ページ目を返さないため (実測)、
// 続きを取る手段が無い。limit を増やす方法は Twitch 側が "service error" を返しやすく不安定だった。
// 同じ ID が二重に来ることがあるので、先に出た方を残す。
const uniqById = (cards) => {
  const seen = new Set();
  return cards.filter((c) => (c.id && seen.has(c.id) ? false : (seen.add(c.id), true)));
};

// ---- 入力チェック ----
const login = (s) => (/^\w{1,25}$/.test(s) ? s.toLowerCase() : null);
const slug = (s) => (/^[\w.-]{1,100}$/.test(s) ? s : null);
const need = (v) => { if (!v) throw fail(400); return v; };
const str = (v, max) => String(v || "").trim().slice(0, max);

// ---- 再生 ----
// 再生用トークンを取る。取れなかった(Twitch側の本人確認で弾かれた等)場合は null。その時、画面は再生用のURLが無いというメッセージを出す
// playerType / platform は streamlink(Twitchの再生URLを作る定番ツール)と同じ値
async function token(vars) {
  try {
    const [d] = await gql([["PlaybackAccessTokenQuery", { playerType: "embed", platform: "site", ...vars }]], 0);
    const t = d.streamPlaybackAccessToken || d.videoPlaybackAccessToken;
    return t && !(t.authorization && t.authorization.isForbidden) ? t : null;
  } catch (e) {
    console.error("Twitch token error:", e.message);
    return null;
  }
}
const signed = (url, t) => `${url}${url.includes("?") ? "&" : "?"}sig=${t.signature}&token=${E(t.value)}`;
const httpUrl = (u) => /^https?:\/\//i.test(u || "");
// 再生URL(usher)。streamlink の最新の作りに合わせている。
// ライブは /api/v2/channel/hls/名前 に sig / token、VODは /vod/v2/ID に nauthsig / nauth(名前が違う)。
// multigroup_video だけは、ブラウザの再生ライブラリ(hls.js)で扱いやすいよう false にしている
const usher = (path, t, live) =>
  `https://usher.ttvnw.net/${path}.m3u8?` +
  new URLSearchParams({
    platform: "web", p: Math.floor(Math.random() * 999999),
    allow_source: "true", allow_audio_only: "true", playlist_include_framerate: "true",
    multigroup_video: "false", supported_codecs: "h264",
    ...(live ? { sig: t.signature, token: t.value, fast_bread: "true" } : { nauthsig: t.signature, nauth: t.value }),
  });

// DirectoryPage_Game の game 直下にはアイコンが無いが、streams[].node.game.boxArtURL には入っている。
// カテゴリーページの見出し用に 1 枚だけ拾う（配信が 0 件のカテゴリーでは空）
const firstGameArt = (edges) => {
  const e = (edges || []).find((x) => x.node && x.node.game && x.node.game.boxArtURL);
  return e ? e.node.game.boxArtURL : "";
};

// ---- ページ ----
const page = (view, fn) => async (req, res) => {
  try {
    res.render(`other/twitch/${view}`, { json, ...(await fn(req)) });
  } catch (e) {
    console.error(`Twitch ${view} error:`, e.message);
    const status = e.status || 502;
    const message = e.msg || (status === 400 ? "指定が正しくありません。" : status === 404 ? "見つかりませんでした。" : "Twitchから取得できませんでした。しばらくしてからもう一度お試しください。");
    res.status(status).render("error", { title: "エラー", content: message });
  }
};

// チャンネルの存在確認。停止・削除されている時は、その理由つきで 404 にする。
// 確認クエリ自体が失敗した時は null を返し、ページの表示は続ける(補助的な確認なので)。
const REASONS = {
  DEACTIVATED: "このチャンネルは無効化されています。",
  DMCA: "著作権の申し立てにより、このチャンネルは利用できません。",
  TOS_INDEFINITE: "このチャンネルは利用規約違反により、永久に停止されています。",
  TOS_TEMPORARY: "このチャンネルは利用規約違反により、一時的に停止されています。",
  UNKNOWN: "このチャンネルは利用できません。",
};
async function channelCheck(u) {
  let o;
  try {
    o = (await gql([["ChannelShellQuery", { login: u }]], TTL))[0].userOrError;
  } catch (e) {
    console.error("Twitch channel check error:", e.message);
    return null;
  }
  if (o && o.reason) throw fail(404, REASONS[o.reason] || REASONS.UNKNOWN);
  return o && o.userDoesNotExist === undefined && o.userError === undefined ? o : null;
}

// HLS マニフェストだけを中継する組み込みプロキシ (/other/ttv/proxy?u=<URL>)。
// セグメントは中継しないので、ライブ視聴に使っても通信量はほぼ増えない。
router.use("/proxy", require("./ttv-proxy"));

// ホーム = 人気のカテゴリー一覧 (category.ejs の list モードをそのまま使う)。
router.get("/", page("category", async (req) => popularCategories()));

// 検索候補(入力中に表示する。失敗したら空にして、画面側は検索履歴を出す)
router.get("/suggest", async (req, res) => {
  const q = str(req.query.q, 100);
  if (!q) return res.json([]);
  try {
    const [d] = await gql([["SearchTraySearchSuggestionsQuery", { queryFragment: q, requestID: "wkt", withOfflineChannelContent: true }]], TTL);
    const out = ((d.searchSuggestions && d.searchSuggestions.edges) || [])
      .map((e) => e && e.node)
      .filter((n) => n && n.text)
      .slice(0, 8)
      .map((n) => {
        const c = n.content;
        if (c && c.login) return { label: `${n.text}(チャンネル${c.isLive ? "・ライブ中" : ""})`, value: n.text, href: `${BASE}/${c.isLive ? "l" : "ch"}/${E(c.login)}` };
        if (c && c.game && c.game.slug) return { label: `${n.text}(カテゴリー)`, value: n.text, href: `${BASE}/cat/${E(c.game.slug)}` };
        return { label: n.text, value: n.text };
      });
    res.json(out);
  } catch (e) {
    console.error("Twitch suggest error:", e.message);
    res.json([]);
  }
});

// 検索
router.get("/s", (req, res, next) => {
  // 空白（未入力・空白だけ）で検索したら、検索結果ではなくカテゴリー一覧へ
  if (!str(req.query.q, 100)) return res.redirect(302, `${BASE}/`);
  next();
}, page("search", async (req) => {
  const q = str(req.query.q, 100);
  const [d] = await gql([["SearchResultsPageSearchResultsQuery", { query: q, options: { targets: null, shouldSkipDiscoveryControl: false }, requestID: "wkt", platform: "web" }]], TTL);
  const s = d.searchFor || {};
  const items = (x) => (x && x.edges ? x.edges.map((e) => e.item) : []);
  const sections = [
    { heading: "ライブ中", kind: "wide", cards: items(s.relatedLiveChannels).map((i) => i && live(i.stream, i.stream && i.stream.broadcaster)).filter(Boolean) },
    { heading: "チャンネル", kind: "channel", cards: items(s.channels).map(channel).filter(Boolean) },
    { heading: "カテゴリー", kind: "game", cards: items(s.games).map(game).filter(Boolean) },
    { heading: "ビデオ", kind: "wide", cards: items(s.videos).map(vod).filter(Boolean) },
  ].filter((x) => x.cards.length);
  // アイコンが null のカードだけ補完する (検索のチャンネル欄・ビデオ・カテゴリーは元から持っている)
  await Promise.all(sections.map(async (x) => { x.cards = await fillAvatars(x.cards); }));
  // 配信していないチャンネルの「次の配信」。Twitch と同じく 0 件目だけ出す (日付・時刻・タイトル)
  const ch = sections.find((x) => x.kind === "channel");
  const off = (ch ? ch.cards : []).filter((c) => !c.live && c.channel);
  if (off.length) {
    const ab = await soft(gql(off.map((c) => ["ChannelRootAboutPanelQuery", { channelLogin: c.channel.login, skipSchedule: false }]), 5 * 60 * 1000)) || [];
    off.forEach((c, i) => {
      const u = ab[i] && ab[i].user;
      const seg = u && u.channel && u.channel.schedule && u.channel.schedule.nextSegment;
      c.next = nextShow(seg);
      // 予定にタイトルが無ければ、説明文の繰り返しは出さない
      if (c.next) c.next.title = seg.title || "";
    });
  }
  return { q, sections };
}));

// 人気のカテゴリー上位30件 (ホームと /cat で共用。5分キャッシュ)
async function popularCategories() {
  const [d] = await gql([["BrowsePageAllDirectoriesQuery", { limit: 30, cursor: null, options: { sort: "VIEWER_COUNT", tags: [], requestID: "wkt" } }]], 5 * 60 * 1000);
  const c = d.directoriesWithTags || {};
  return { mode: "list", g: "", name: "", cards: list(c.edges, game) };
}

// /cat はホーム (/other/ttv) と同じ中身なので、旧 URL は 302 でホームへ送る (§52)。
// /cat/名前・/cat/名前/clips はカテゴリー固有のページなので、そのまま表示する。
router.get("/cat", (req, res) => res.redirect(302, BASE));

// カテゴリー: /cat/名前 = そのカテゴリーのライブ、/cat/名前/clips = そのカテゴリーのクリップ
router.get(["/cat/:g", "/cat/:g/:tab"], page("category", async (req) => {
  const g = need(slug(str(req.params.g, 100)));
  if (req.params.tab && req.params.tab !== "clips") throw fail(404);

  if (req.params.tab === "clips") {
    // クリップが 0 件のカテゴリーは gm.clips が undefined で返る（正常）。null は Twitch 側の一時エラー
    const get = (filter) => retryFewer(async (n) => {
      const r = await softGql([["ClipsCardsGameQuery", { categorySlug: g, limit: n, cursor: null, criteria: { filter } }]]);
      return (r && r[0] && r[0].game) || null;
    });
    let gm = await get("LAST_WEEK");
    // 直近1週間にクリップが無い小さなカテゴリーは、全期間にする
    if (gm && !(gm.clips && gm.clips.edges && gm.clips.edges.length)) gm = (await get("ALL_TIME")) || gm;
    if (!gm) throw fail(404);
    if (gm && !gm.clips) throw fail(502); // null = Twitch 側の一時エラー (0 件は { edges: [] })
    const con = gm.clips || {};
    const edges = con.edges || [];
    return {
      mode: "clips", g, name: gm.displayName, icon: art(gm.boxArtURL || firstGameArt(edges), 144, 192),
      // カテゴリーページのクリップはライブと同じく、カード左に配信者のアイコンを出す
      // (カテゴリーのカバー(boxArt)は cover に入るので、ここでは外してテンプレートの channel.avatar に任せる)
      cards: uniqById(await fillAvatars(list(edges, clip).map((c) => ({ ...c, cover: "" })))),
    };
  }

  const liveVars = (n) => ["DirectoryPageGameQuery", {
    slug: g, limit: n, cursor: null,
    options: { sort: "VIEWER_COUNT", recommendationsContext: { platform: "web" }, requestID: "wkt", tags: [] },
    sortTypeIsRecency: false, imageWidth: 440, includeCostreaming: false,
  }];
  // 0 件のカテゴリーは game.streams が undefined で返る（正常）。null は Twitch 側の一時エラー
  const d = await retryFewer(async (n) => {
    const r = await softGql([liveVars(n)]);
    const g0 = r && r[0] && r[0].game;
    return g0 ? r[0] : null;
  }, [30, 12]);
  if (!d) throw fail(404);
  const st = d.game.streams || {};
  const edges = st.edges || [];
  return {
    mode: "live", g, name: d.game.displayName, icon: art(firstGameArt(edges), 144, 192),
    cards: uniqById(await fillAvatars(list(edges, (n) => live(n, n.broadcaster)))),
  };
}));

// チャンネル: /ch/名前 = 棚(ホーム)、/ch/名前/videos = ビデオ、/ch/名前/clips = クリップ
// ChannelVideoShelvesQuery が返すのは実測でこの 3 つだけ。他は n.title に落ちる
const SHELF_TITLES = {
  LATEST_BROADCASTS: "最近の配信", LATEST_NON_BROADCASTS: "ハイライトとアップロード", TOP_CLIPS: "人気のクリップ",
};
const shelfItem = (i) => (i && i.slug ? clip(i) : vod(i));

router.get(["/ch/:u", "/ch/:u/:tab"], page("channel", async (req) => {
  const u = need(login(str(req.params.u, 25)));
  const t = req.params.tab;
  if (t && t !== "videos" && t !== "clips") throw fail(404);

  // 紹介欄と存在確認は補助。取得に失敗してもページは表示する
  const [shell, about, [m]] = await Promise.all([
    channelCheck(u),
    soft(gql([["ChannelRootAboutPanelQuery", { channelLogin: u, skipSchedule: false }]], TTL)),
    gql([["StreamMetadataQuery", { channelLogin: u }]], TTL),
  ]);
  if (!m.user) throw fail(404);

  let tab = t || "home", shelves = [], cards = [];
  if (tab === "home") {
    const r = await soft(gql([["ChannelVideoShelvesQuery", { channelLogin: u, first: 6, cursor: null, options: null, includePreviewBlur: false }]], TTL));
    const edges = (r && r[0].user && r[0].user.videoShelves && r[0].user.videoShelves.edges) || [];
    const nodes = edges.map((e) => e && e.node).filter((n) => n && n.items && n.items.length);
    // 棚のカードのアイコンは owner (ビデオ) / broadcaster (クリップ) で欠けるのでまとめて補完
    shelves = await Promise.all(nodes.map(async (n) => ({
      heading: SHELF_TITLES[n.type] || n.title,
      // 見出しの「すべて見る」の行き先(クリップの棚はクリップ、ビデオの棚はビデオ。それ以外はリンクなし)
      more: n.type === "TOP_CLIPS" ? "clips" : /VIDEOS|BROADCASTS/.test(n.type) ? "videos" : "",
      cards: await fillAvatars(n.items.map(shelfItem).filter(Boolean)),
    })));
    // Twitch はビデオが 1 本も無いチャンネルだと CLIPS の棚を返さず、棚ごと空 (edges: []) で返す（実測: just_drift13）。
    // その場合だけクリップを直接取りに行く。棚が返るチャンネルでは問い合わせを増やさない。
    // 中身が無いことを理由にタブを切り替えたりはしない (§59)。棚の形はここまでと同じにそろえる
    if (!nodes.length) {
      const con = await retryFewer(async (n) => {
        const l = await softGql([["ClipsCardsUserQuery", { login: u, limit: n, cursor: null, criteria: { filter: "ALL_TIME" } }]]);
        return (l && l[0] && l[0].user && l[0].user.clips) || null;
      });
      if (!con) throw fail(502); // 取れなかっただけなら「ありません」と言わない
      const clips = uniqById(await fillAvatars(list(con.edges || [], clip)));
      if (clips.length) shelves.push({ heading: SHELF_TITLES.TOP_CLIPS, more: "clips", cards: clips });
    }
    shelves = shelves.filter((x) => x.cards.length);
  }
  if (tab !== "home") {
    const q = tab === "clips"
      ? ["ClipsCardsUserQuery", { login: u, limit: 24, cursor: null, criteria: { filter: "ALL_TIME" } }]
      : ["FilterableVideoTowerVideosQuery", { channelOwnerLogin: u, limit: 24, cursor: null, broadcastType: null, videoSort: "TIME", options: {}, includePreviewBlur: false }];
    // 最後まで失敗したら 0 件ではなくエラー画面にする (嘘の「ありません」を出さない)
    const con = await retryFewer(async (n) => {
      const l = await softGql([[q[0], { ...q[1], limit: n }]]);
      return (l && l[0] && l[0].user && (tab === "clips" ? l[0].user.clips : l[0].user.videos)) || null;
    });
    if (!con) throw fail(502);
    const edges = con.edges || [];
    cards = uniqById(await fillAvatars(list(edges, tab === "clips" ? clip : vod)));
  }

  const au = about && about[0].user;
  const ach = au && au.channel;
  return {
    u, tab, shelves, cards,
    name: m.user.displayName,
    avatar: m.user.profileImageURL,
    banner: shell && httpUrl(shell.bannerImageURL) ? shell.bannerImageURL : "",
    isLive: !!m.user.stream,
    game: m.user.stream && m.user.stream.game,
    description: (au && au.description) || "",
    followers: au && au.followers ? au.followers.totalCount : null,
    badge: au && au.roles ? (au.roles.isPartner ? "パートナー" : au.roles.isAffiliate ? "アフィリエイト" : "") : "",
    team: au && au.primaryTeam ? au.primaryTeam.displayName : "",
    lastGame: au && au.lastBroadcast && au.lastBroadcast.game ? au.lastBroadcast.game.displayName : "",
    socials: ((ach && ach.socialMedias) || []).filter((x) => x && httpUrl(x.url)).map((x) => ({ title: x.title || x.name, url: x.url })),
    nextStream: ach && ach.schedule && ach.schedule.nextSegment ? ach.schedule.nextSegment.startAt : null,
  };
}));

// ライブ再生
router.get("/l/:u", page("live", async (req) => {
  const u = need(login(str(req.params.u, 25)));
  const [[m, v], t, , lv, ab] = await Promise.all([
    // 視聴者数はライブ視聴ページでしか使わず、2 回目に来た時はもう古い。キャッシュしない
    gql([["StreamMetadataQuery", { channelLogin: u }], ["UseViewCountQuery", { channelLogin: u }]], 0),
    token({ login: u, isLive: true, vodID: "", isVod: false }),
    channelCheck(u),
    // 配信開始時刻はライブ視聴ページ専用。同じ理由でキャッシュしない
    soft(gql([["UseLiveQuery", { channelLogin: u }]], 0)),
    soft(gql([["ChannelRootAboutPanelQuery", { channelLogin: u, skipSchedule: true }]], 5 * 60 * 1000)),
  ]);
  const abUser = ab && ab[0] && ab[0].user;
  if (!m.user) throw fail(404);
  const stream = m.user.stream;
  return {
    u,
    name: m.user.displayName,
    avatar: m.user.profileImageURL,
    title: (m.user.lastBroadcast && m.user.lastBroadcast.title) || "",
    game: stream && stream.game,
    // Twitch のバーと同じ並び: カテゴリー → 配信タグ
    tags: stream ? ((stream.freeformTags || []).map((t) => t && (t.name || t)).filter(Boolean)).slice(0, 3) : [],
    isLive: !!stream,
    viewers: v.user && v.user.stream ? v.user.stream.viewersCount : null,
    startedAt: lv && lv[0].user && lv[0].user.stream ? lv[0].user.stream.createdAt : null,
    followers: followersOf(abUser),
    // Twitch の「◯◯さんについて」欄と同じ中身（紹介文は About パネルから）
    about: (abUser && abUser.description) || "",
    src: stream && t ? usher(`api/v2/channel/hls/${u}`, t, true) : null,
  };
}));

// VOD再生 (/v/ビデオID/チャンネル名 と、チャンネル名まで付けると、タイトルなどの詳細も出る)
router.get(["/v/:id", "/v/:id/:u"], page("vod", async (req) => {
  const id = need(/^\d{1,15}$/.test(req.params.id) ? req.params.id : null);
  const u = login(str(req.params.u, 25));
  const [t, meta, ab] = await Promise.all([
    token({ login: "", isLive: false, vodID: id, isVod: true }),
    u ? gql([["VideoMetadataQuery", { channelLogin: u, videoID: id }]], TTL).then((r) => r[0]).catch(() => null) : null,
    u ? soft(gql([["ChannelRootAboutPanelQuery", { channelLogin: u, skipSchedule: true }]], 5 * 60 * 1000)) : null,
  ]);
  const video = meta && meta.video;
  const abUser = ab && ab[0] && ab[0].user;
  return {
    id, u,
    title: (video && video.title) || "",
    name: video && video.owner ? video.owner.displayName : "",
    avatar: meta && meta.user ? meta.user.profileImageURL : "",
    game: video && video.game,
    views: video ? video.viewCount : null,
    date: video ? day(video.publishedAt) : "",
    followers: followersOf(meta && meta.user),
    // Twitch の「◯◯さんについて」欄と同じ中身（紹介文は About パネルから）
    about: (abUser && abUser.description) || "",
    src: t ? usher(`vod/v2/${id}`, t, false) : null,
  };
}));

// クリップ再生 (/c/クリップID。チャンネル名を付けても付けなくてもよい)
const CLIP_TYPES = { SOURCE: "通常", RECOMPOSED: "縦向き", ENHANCED: "強化版" };
// 画質名は高さ + フレームレート (例 1080p60)。Twitch は quality="1080" と frameRate=60 を別々に返す。
// frameRate は返らないことがある（実測: クリップの多くは 0）。その場合は測らずに「1080p」とだけ出す。
const qlabel = (q) => {
  const h = Number(q && q.quality);
  if (!h) return q && q.quality ? String(q.quality) : "";
  const fr = Math.round(Number(q && q.frameRate) || 0);
  return h + "p" + (fr ? fr : "");
};
// ダウンロード画質には quality / frameRate フィールドが無い。ただし URL は videoQualities と同じものなので、
// URL のパスから解像度とフレームレートを引けるように対応表を作る (/portrait/h264/source/ も 972p60 等に解決できる)
const metaByPath = (clip) => {
  const map = new Map();
  // 再生用は /landscape/avc/1080/、ダウンロード用は /landscape/h264/1080/ とパスが違うので、
  // 「向き + 解像度」をキーにする（コーデック違いでも引ける）
  const add = (qs) => (qs || []).forEach((q) => {
    if (!q || !q.sourceURL) return;
    try {
      const m = new URL(q.sourceURL).pathname.match(/\/(landscape|portrait)\/[^/]+\/(\d+|source)\//i);
      if (!m) return;
      const key = `${m[1].toLowerCase()}/${m[2].toLowerCase()}`;
      const next = { h: Number(q.quality) || 0, fr: Math.round(Number(q.frameRate) || 0) };
      const prev = map.get(key);
      // assets 側は frameRate が 0 のことがあるので、fps を持っている方を優先する
      if (!prev || (!prev.fr && next.fr) || (!prev.h && next.h)) map.set(key, { h: next.h || (prev && prev.h) || 0, fr: next.fr || (prev && prev.fr) || 0 });
    } catch (e) { /* URL でないものは無視 */ }
  });
  add(clip && clip.videoQualities);
  ((clip && clip.assets) || []).forEach((a) => add(a.videoQualities));
  return map;
};

// ダウンロード画質名: 「通常 1080p60」「縦向き HEVC 720p」「縦向き 972p60」など
const CODEC_NAMES = { h264: "", hevc: "HEVC" };
const dlLabel = (u, meta) => {
  const str = String(u || "");
  const m = str.match(/\/(h264|hevc|avc)\/(\d+|source)\//i);
  if (!m) return "";
  const codec = CODEC_NAMES[m[1].toLowerCase()] || "";
  const o = (str.match(/\/(landscape|portrait)\//i) || [, "landscape"])[1].toLowerCase();
  let h = 0, fr = 0;
  const hit = meta && meta.get(`${o}/${m[2].toLowerCase()}`);
  if (hit) { h = hit.h; fr = hit.fr; }
  if (!h && m[2].toLowerCase() !== "source") h = Number(m[2]) || 0;
  if (!h && m[2].toLowerCase() === "source" && meta) {
    // source は解像度が URL に無いので、同じ向きの最大解像度から引く
    let best = null;
    meta.forEach((v, k) => { if (k.startsWith(o + "/") && v.h && (!best || v.h > best.h)) best = v; });
    if (best) { h = best.h; fr = best.fr; }
  }
  const res = h ? h + "p" + (fr || "") : "ソース";
  return [codec, res].filter(Boolean).join(" ");
};
router.get(["/c/:id", "/c/:id/:u"], page("clip", async (req) => {
  const id = need(slug(str(req.params.id, 100)));
  const u = login(str(req.params.u, 25));
  // 再生に必要なのは1つ目だけ。詳細とダウンロードは補助なので、失敗してもページは表示する
  const [[d], info, dl] = await Promise.all([
    gql([["VideoAccessTokenClipQuery", { slug: id, platform: "web", supportedCodecs: ["AVC"] }]], 0),
    soft(gql([["ShareClipRenderStatusQuery", { slug: id }]], 0)),
    soft(gql([["ClipsDownloadButtonQuery", { slug: id }]], 0)),
  ]);
  if (!d.clip) throw fail(404);
  const t = d.clip.playbackAccessToken;
  const qualities = d.clip.videoQualities && d.clip.videoQualities.length ? d.clip.videoQualities : (d.clip.assets && d.clip.assets[0] && d.clip.assets[0].videoQualities) || [];

  const c = info && info[0].clip;
  const dc = dl && dl[0].clip;
  const dt = dc && dc.playbackAccessToken;
  // ダウンロード画質の解像度/フレームレートは、再生用クリップ(d.clip)の videoQualities から引く
  // （Twitch が frameRate を返した時だけ「1080p60」になり、無ければ「1080p」のまま）
  const meta = metaByPath(d.clip);
  return {
    id, u,
    qualities: t ? qualities.map((x) => ({ name: qlabel(x), url: signed(x.sourceURL, t) })) : [],
    info: c && {
      title: c.title || "",
      views: c.viewCount,
      date: day(c.createdAt),
      game: c.game ? { name: c.game.displayName || c.game.name, slug: c.game.slug } : null,
      channel: c.broadcaster ? { login: c.broadcaster.login, name: c.broadcaster.displayName, avatar: c.broadcaster.profileImageURL, followers: c.broadcaster.followers ? c.broadcaster.followers.totalCount : null } : null,
      curator: c.curator ? c.curator.displayName : "",
    },
    downloads: dt ? meta && (dc.assets || []).flatMap((a) => (a.downloadQualities || []).filter((q) => httpUrl(q.sourceURL)).map((q) => ({
      name: `${CLIP_TYPES[a.type] || a.type} ${dlLabel(q.sourceURL, meta) || qlabel(q)}`.trim(),
      url: signed(q.sourceURL, dt),
    }))) : [],
  };
}));

module.exports = router;

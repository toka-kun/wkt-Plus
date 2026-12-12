const axios = require("axios");
const express = require("express");
const router = express.Router();
const path = require("path");
const http = require('http');
const undici = require("undici");
const miniget = require("miniget");

// undici v6以降は maxRedirections を request() に渡せないため
// redirect interceptor を使ったディスパッチャーを作成する
const redirectDispatcher = new undici.Agent().compose(
  undici.interceptors.redirect({ maxRedirections: 4 })
);
const bodyParser = require("body-parser");
const serverYt = require("../../server/youtube.js");
const wakamess = require("../../server/wakame.js");

router.use(express.urlencoded({ extended: true }));
router.use(express.json());

const user_agent = process.env.USER_AGENT || "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/86.0.4240.198 Safari/537.36";

// ★ 修正ポイント: 環境変数に依存せず、Netlify特有のリクエストヘッダーで動的に確実に判定する
function isNetlifyReq(req) {
  return process.env.NETLIFY === 'true' || !!req.headers['x-nf-request-id'];
}

function redirectNetlifyImage(res, url) {
  return res.redirect(
    302, 
    `/.netlify/images?url=${encodeURIComponent(url)}`
  );
}

// ★ サムネの転送先ドメイン一覧。
// ブラウザ(public/js/tailwindcss.js)が「通信できた一番上のドメイン」を cookie wkt_ytimg にホスト名で入れてくれる。
// それをここで転送先URLに変換する。cookieが無い / none(全部ブロック) / 知らない値 のときは undefined になり、
// 今まで通りサーバーが中継(プロキシ)する。優先順位は tailwindcss.js 側の並び順で決まる。
const THUMB_HOSTS = new Map([
  ["i.ytimg.com", (id, q) => `https://i.ytimg.com/vi/${id}/${q}`],
  ["s.ytimg.com", (id, q) => `https://s.ytimg.com/vi/${id}/${q}`],
  ["img.youtube.com", (id, q) => `https://img.youtube.com/vi/${id}/${q}`],
  ["ytimg.googleusercontent.com", (id, q) => `https://ytimg.googleusercontent.com/vi/${id}/${q}`],
  ["wsrv.nl", (id, q) => `https://wsrv.nl/?url=https://i.ytimg.com/vi/${id}/${q}`]
]);

router.get('/suggest', (req, res) => {
    const keyword = req.query.keyword;
    const options = {
        hostname: 'www.google.com',
        path: `/complete/search?client=youtube&hl=ja&ds=yt&q=${encodeURIComponent(keyword)}`,
        method: 'GET',
        headers: {
            'User-Agent': 'Mozilla/5.0'
        }
    };
    const request = http.request(options, (response) => {
        let data = '';
        response.on('data', (chunk) => {
            data += chunk;
        });
        response.on('end', () => {
            const jsonString = data.substring(data.indexOf('['), data.lastIndexOf(']') + 1);

            try {
                const suggestionsArray = JSON.parse(jsonString);
                const suggestions = suggestionsArray[1].map(i => i[0]);
                res.setHeader('Content-Type', 'application/json; charset=utf-8');
                res.json(suggestions);
            } catch (error) {
                console.error('JSON parse error:', error);
                res.status(500).send({ error: 'えらー。あらら' });
            }
        });
    });
    request.on('error', (error) => {
        console.error('Request error:', error);
        res.status(500).send({ error: 'えらー。あらら' });
    });
    request.end();
});

// ★ サムネイル取得（NetlifyのCDN委譲＋フォールバックの完全ハイブリッド化）
router.get("/vi*", async (req, res) => {
  const isNetlify = isNetlifyReq(req); // 動的判定
  const range = req.headers.range;
  const urlPath = req.url.split("?")[0];
  const parts = urlPath.split("/");
  
  let videoId = "";
  let requestedQuality = "";
  
  // /vi/動画ID/画質.jpg の形式からIDと画質を抽出
  if (parts.length >= 4 && parts[1] === "vi") {
    videoId = parts[2];
    requestedQuality = parts[3];
  }
  
  // フォールバックする順番
  const fallbackList = ['maxresdefault.jpg', 'sddefault.jpg', 'hqdefault.jpg', 'mqdefault.jpg', 'default.jpg'];
  const qualitiesToTry = [];
  
  // まず最初に要求された画質を試す
  if (requestedQuality) {
    qualitiesToTry.push(requestedQuality);
  }
  
  // 指定された順番でフォールバックリストを追加 (重複排除)
  fallbackList.forEach(q => {
    if (!qualitiesToTry.includes(q)) {
      qualitiesToTry.push(q);
    }
  });
  
  // ユーザーが通信できるドメインが分かっていれば、そこへリダイレクトする(中継しない)
  const toThumbUrl = THUMB_HOSTS.get(req.cookies && req.cookies.wkt_ytimg);
  // 転送先URLに入れるのは「動画ID・画質が正しい形」のときだけ(変な文字でURLを細工されないため)
  const redirectable = !!toThumbUrl && /^[\w-]{11}$/.test(videoId) && /^[a-z0-9_]+\.(jpg|webp)$/i.test(requestedQuality);
  const redirectThumb = (quality) => {
    res.set("Cache-Control", "private, max-age=3600"); // 転送先はユーザーごとに違うので、CDNには保存させない
    return res.redirect(302, toThumbUrl(videoId, quality));
  };

  let headersForwarded = false;
  let success = false;
  
  for (const quality of qualitiesToTry) {
    const targetUrl = videoId ? `https://i.ytimg.com/vi/${videoId}/${quality}` : `https://i.ytimg.com${urlPath}`;
    
    try {
      // リダイレクトするときは HEAD で「その画質があるか」だけ確認する(画像の中身は中継しない)
      const request = await undici.request(targetUrl, {
        method: redirectable ? "HEAD" : "GET",
        headers: {
          "User-Agent": user_agent,
          ...(range && { range })
        },
        dispatcher: redirectDispatcher
      });
      
      // 画像が存在した場合 (200 OK または 206 Partial Content)
      if (request.statusCode === 200 || request.statusCode === 206) {
        
        // 【通信できるドメインが分かっている場合】あった画質のURLへリダイレクトして終了
        if (redirectable) {
          await request.body.dump();
          return redirectThumb(quality);
        }
        
        // 【Netlify環境の場合】
        // 存在するURL（画質）が確定した時点で、Netlify Image CDNへリダイレクトして終了！
        if (isNetlify) {
          await request.body.dump(); // 読みかけのレスポンスボディを破棄
          return redirectNetlifyImage(res, targetUrl);
        }

        // 【ローカルなどの通常環境の場合】
        res.status(request.statusCode);
        if (!headersForwarded) {
          for (const h of ["Accept-Ranges", "Content-Type", "Content-Range", "Content-Length", "Cache-Control"]) {
            const headerValue = request.headers[h.toLowerCase()];
            if (headerValue) res.setHeader(h, headerValue);
          }
          headersForwarded = true;
        }
        request.body.pipe(res);
        request.body.on('error', err => {
          console.error(err);
          if (!res.headersSent) res.status(500).send(err.toString());
        });
        success = true;
        break; // 成功したため、フォールバックのループを抜ける
      } else {
        // 404などで画像がない場合はデータを破棄して次の画質へ
        await request.body.dump();
      }
    } catch (err) {
      console.error(`Fetch failed for ${targetUrl}:`, err.message);
      // エラー時も次の画質を試す
    }
  }
  
  // 全ての画質が取得できなかった場合の最終手段
  if (!success) {
    if (redirectable) return redirectThumb(requestedQuality);

    if (isNetlify) {
      // Netlifyで万が一全て失敗した場合は、デフォルトURLを投げて委譲
      return redirectNetlifyImage(res, `https://i.ytimg.com${urlPath}`);
    }

    try {
      const stream = miniget(`https://i.ytimg.com${urlPath}`, {
        headers: {
          "User-Agent": user_agent
        }
      });
      stream.on('error', err => {
        console.error("minigetエラー:", err);
        if (!res.headersSent) res.status(500).send(err.toString());
      });
      stream.pipe(res);
    } catch (err) {
      if (!res.headersSent) res.status(500).send(err.toString());
    }
  }
});

// ★ リリース(アルバム)カバー画像など、i9.ytimg.com/s_p/{id}/{quality}.jpg 形式のサムネ用プロキシ
// /vi/{videoId}/{quality} と違い、こちらは番号付きサブドメイン間でミラーされておらず、
// 元のホスト（例: i9.ytimg.com）にそのまま当てないと404になる。そのため toProxyThumb 側で
// クエリに __h=元のホスト名 を付与してもらい、ここでそれを見て転送先ホストを決める。
router.get("/s_p/*", async (req, res) => {
  const range = req.headers.range;

  const reqUrl = new URL(req.url, "http://dummy");
  const hostParam = reqUrl.searchParams.get("__h") || "";
  // __h は i0〜i9.ytimg.com / i.ytimg.com のみ許可（他ホストへの転送を防ぐ）
  const host = /^i\d*\.ytimg\.com$/.test(hostParam) ? hostParam : "i.ytimg.com";
  reqUrl.searchParams.delete("__h");

  const targetUrl = `https://${host}${reqUrl.pathname}${reqUrl.search}`;

  try {
    const request = await undici.request(targetUrl, {
      headers: {
        "User-Agent": user_agent,
        ...(range && { range })
      },
      dispatcher: redirectDispatcher
    });

    res.status(request.statusCode);
    for (const h of ["Accept-Ranges", "Content-Type", "Content-Range", "Content-Length", "Cache-Control"]) {
      const headerValue = request.headers[h.toLowerCase()];
      if (headerValue) res.setHeader(h, headerValue);
    }
    request.body.pipe(res);
    request.body.on('error', err => {
      console.error(err);
      if (!res.headersSent) res.status(500).send(err.toString());
    });
  } catch (err) {
    console.error(`Fetch failed for ${targetUrl}:`, err.message);
    if (!res.headersSent) res.status(500).send({ error: 'えらー。あらら' });
  }
});

router.get(["/yt3/*", "/ytc/*"], async (req, res) => {
  const isNetlify = isNetlifyReq(req); // 動的判定

  // Netlifyでは画像CDNへ委譲 (netlify.tomlで許可されているため動作します)
  if (isNetlify) {
    let url;

    if (req.url.startsWith("/yt3/")) {
      url = "https://yt3.ggpht.com" + req.url.slice(4);
    } else {
      url = "https://yt3.ggpht.com" + req.url;
    }

    return redirectNetlifyImage(res, url);
  }

  let url = null;
  if (req.url.startsWith("/yt3/")){
    url = req.url.slice(4);
  }else{
    url = req.url;
  }
  let headersForwarded = false;
  let errLength = 0;
  const range = req.headers.range;
  try {
    const request = await undici.request("https://yt3.ggpht.com" + url, {
      headers: {
        "User-Agent": user_agent,
        range
      },
      dispatcher: redirectDispatcher
    })
    if (!headersForwarded) {
      res.status(request.statusCode);
      for (const h of ["Accept-Ranges", "Content-Type", "Content-Range", "Content-Length", "Cache-Control"]) {
        const headerValue = request.headers[h.toLowerCase()];
        if (headerValue) res.setHeader(h, headerValue);
      }
    }
    errLength = 0;
    request.body.pipe(res);
  } catch (err) {
    res.destroy();
  }
});

router.get('/comment/:id', async (req, res) => {
    const id = req.params.id;
    try {
        const cm = await serverYt.getComments(id);
        res.render('tube/back/comment', { cm });
   } catch (error) {
        res.status(500).render('error', { 
      id, 
      error: 'コメントを取得できません', 
      details: error.message 
    });
  }
});

router.get('/next/:id', async (req, res) => {
    const id = req.params.id;
    try {
        const info = await serverYt.infoGet(id);
        // 生の関連動画は新形式(LockupView)で返ってくるため、そのまま渡すと next.ejs は1件も表示できない。
        // 動画ページと同じ変換済みの関連動画を渡す。
        const videoInfo = { watch_next_feed: serverYt.normalizeWatchNextFeed(info.watch_next_feed) };
        res.render('tube/back/next', { videoInfo });
   } catch (error) {
        res.status(500).render('error', { 
      id, 
      error: 'コメントを取得できません', 
      details: error.message 
    });
  }
});

router.get("/info/:id", async (req, res) => {
  try {
                res.json(await serverYt.infoGet(req.params.id));
        } catch (error) {
                console.error(error);
                try {
                        res.status(500).render("error.ejs", {
                                title: "youtube.js Error",
                                content: error
                        });
                } catch (error) {
                        console.error(error);
                }
        }
});

router.get("/nextvideo/:id", async (req, res) => {
  try {
    const info = await serverYt.infoGet(req.params.id)
    if(info.watch_next_feed){
      res.json(info.watch_next_feed);
    }
    
    throw new Error(`Failed to get nextvideo`);
        } catch (error) {
                console.error(error);
                try {
                        res.status(500).render("error.ejs", {
                                title: "youtube.js Error",
                                content: error
                        });
                } catch (error) {
                        console.error(error);
                }
        }
});

router.get('/stream/api/:id', async (req, res) => {
  try {
    const videoData = await wakamess.getYouTube(req.params.id);
    res.json(videoData);
  } catch (error) {
    res.json(error);
  }
});

router.get("/search", async (req, res) => {
        let query = req.query.q;
        let page = Math.min(Math.max(1, Math.floor(Number(req.query.p)) || 1), 10); // 10ページまで
    try {
                res.render("tube/back/search.ejs", {
                        res: await serverYt.search(query, page),
                        query: query,
                        page
                });
        } catch (error) {
                console.error(error);
                try {
                        res.status(500).render("error.ejs", {
                                title: "ytsr Error",
                                content: error
                        });
                } catch (error) {
                        console.error(error);
                }
        }
});

router.get("/wakame/refresh", async (req, res) => {
  try {
    await serverYt.getapis();
                res.json("ok");
        } catch (error) {
                console.error(error);
                try {
                        res.status(500).render("error.ejs", {
                                title: "Error",
                                content: error
                        });
                } catch (error) {
                        console.error(error);
                }
        }
});

module.exports = router;

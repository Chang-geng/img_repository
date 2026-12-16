export default {
  async fetch(request, env, ctx) {
    const OWNER = "Chang-geng";
    const REPO = "img_repository";
    const BRANCH = "main";
    const CACHE_TTL = 3600;

    const url = new URL(request.url);
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    };

    // 处理浏览器预检请求
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const jsonHeaders = {
      ...corsHeaders,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    };

    try {
      const allImages = await getImageList({ OWNER, REPO, BRANCH, CACHE_TTL, env, ctx });

      // 可选筛选参数：
      // ?dir=壁纸 或 ?dir=avatars/dark （按目录前缀过滤）
      // ?ext=webp,jpg （按后缀过滤）
      const dirParam = (url.searchParams.get("dir") || "").replace(/^\/+|\/+$/g, "");
      const extParam = (url.searchParams.get("ext") || "")
        .split(",")
        .map(s => s.trim().toLowerCase().replace(/^\./, ""))
        .filter(Boolean);

      let candidates = allImages;

      if (dirParam) {
        const prefix = `${dirParam}/`;
        candidates = candidates.filter(p => p.startsWith(prefix));
      }

      if (extParam.length > 0) {
        const allowed = new Set(extParam);
        candidates = candidates.filter(p => {
          const ext = p.split(".").pop()?.toLowerCase() || "";
          return allowed.has(ext);
        });
      }

      if (candidates.length === 0) {
        return new Response(
          JSON.stringify({
            error: "没有匹配的图片",
            filters: { dir: dirParam || null, ext: extParam.length ? extParam : null }
          }),
          { status: 404, headers: jsonHeaders }
        );
      }

      const randomPath = candidates[Math.floor(Math.random() * candidates.length)];
      const encodedPath = randomPath
        .split("/")
        .map(segment => encodeURIComponent(segment))
        .join("/");

      // 主 CDN：jsDelivr；可选备用：?cdn=ghraw 切到 raw.githubusercontent.com
      const cdnMode = url.searchParams.get("cdn");
      const cdnUrl =
        cdnMode === "ghraw"
          ? `https://raw.githubusercontent.com/${OWNER}/${REPO}/${BRANCH}/${encodedPath}`
          : `https://cdn.jsdelivr.net/gh/${OWNER}/${REPO}@${BRANCH}/${encodedPath}`;

      const format = url.searchParams.get("format");
      if (format === "json") {
        return new Response(
          JSON.stringify({
            url: cdnUrl,
            path: randomPath,
            totalMatched: candidates.length
          }),
          { status: 200, headers: jsonHeaders }
        );
      }

      if (format === "text") {
        return new Response(cdnUrl, {
          status: 200,
          headers: {
            ...corsHeaders,
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "no-store"
          }
        });
      }

      // 默认 302 跳转，加上 no-store 减少中间层把“随机结果”缓存成同一张图
      return new Response(null, {
        status: 302,
        headers: {
          ...corsHeaders,
          "Location": cdnUrl,
          "Cache-Control": "no-store, no-cache, must-revalidate",
          "Pragma": "no-cache"
        }
      });
    } catch (err) {
      return new Response(
        JSON.stringify({
          error: "服务异常",
          message: err instanceof Error ? err.message : String(err)
        }),
        { status: 502, headers: jsonHeaders }
      );
    }
  }
};

async function getImageList({ OWNER, REPO, BRANCH, CACHE_TTL, env, ctx }) {
  const cache = caches.default;
  const cacheKey = new Request(
    `https://cache.local/gh-images/${OWNER}/${REPO}@${BRANCH}`,
    { method: "GET" }
  );

  const cached = await cache.match(cacheKey);
  if (cached) {
    return await cached.json();
  }

  const apiUrl = `https://api.github.com/repos/${OWNER}/${REPO}/git/trees/${BRANCH}?recursive=1`;
  const headers = {
    "User-Agent": "Cloudflare-Worker-Random-Image",
    "Accept": "application/vnd.github+json"
  };

  if (env?.GITHUB_TOKEN) {
    headers["Authorization"] = `Bearer ${env.GITHUB_TOKEN}`;
  }

  const ghRes = await fetch(apiUrl, {
    headers,
    cf: { cacheTtl: CACHE_TTL, cacheEverything: true }
  });

  if (!ghRes.ok) {
    throw new Error(`GitHub API 请求失败 (${ghRes.status})`);
  }

  const data = await ghRes.json();
  const images = (data.tree || [])
    .filter(item => item.type === "blob" && typeof item.path === "string")
    .map(item => item.path)
    .filter(path => /\.(jpg|jpeg|png|webp|gif|avif)$/i.test(path));

  const cacheResp = new Response(JSON.stringify(images), {
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": `public, max-age=${CACHE_TTL}`
    }
  });

  if (ctx?.waitUntil) {
    ctx.waitUntil(cache.put(cacheKey, cacheResp));
  } else {
    await cache.put(cacheKey, cacheResp);
  }

  return images;
}
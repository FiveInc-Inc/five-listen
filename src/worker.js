/**
 * 五分聽 FiveListen — Cloudflare Workers (ES Module) 正式入口
 *
 * 搭配 wrangler.jsonc 的 `"run_worker_first": ["/api/*", "/audio/*"]`：
 * - HTML / CSS / JS / 6 級詞庫 JSON 直接由 Static Assets 免費無上限回應，不消耗 Worker 請求數。
 * - /api/sync -> 存取獨立 D1 Binding (`env.DB`) 提供免個資跨裝置同步。
 * - /audio/*  -> 存取獨立 R2 Binding (`env.AUDIO_BUCKET`) 同網域提供預錄神經語音 MP3，
 *                完整支援 iOS Safari 必備的 HTTP Range (206 Partial Content) 與 1 年邊緣快取。
 */

import { onRequestGet as syncGet, onRequestPut as syncPut } from "../functions/api/sync.js";
import { handleStatsBatchPost, handleStatsTodayGet } from "../functions/api/stats.js";

const AUDIO_KEY_RE = /^(?:manifest\.json|(?:us|uk)\/L[1-6]-\d{4}(?:_ex)?\.mp3)$/;

function parseByteRange(rangeHeader, totalSize) {
  if (!rangeHeader || !rangeHeader.startsWith("bytes=")) return null;
  const spec = rangeHeader.slice(6).split(",")[0].trim();
  const [startStr, endStr] = spec.split("-");
  let start = startStr === "" ? NaN : Number(startStr);
  let end = endStr === "" ? totalSize - 1 : Number(endStr);

  if (Number.isNaN(start)) {
    const suffixLen = Number(endStr);
    if (!Number.isFinite(suffixLen) || suffixLen <= 0) return null;
    start = Math.max(0, totalSize - suffixLen);
    end = totalSize - 1;
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize) {
    return null;
  }
  end = Math.min(end, totalSize - 1);
  if (end < start) return null;
  return { offset: start, length: end - start + 1, start, end };
}

async function handleAudioRequest(request, env, ctx, pathname) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
  }

  const key = pathname.replace(/^\/audio\//, "");
  if (!AUDIO_KEY_RE.test(key)) {
    return new Response("Not Found", { status: 404 });
  }

  // 若尚未綁定 R2 AUDIO_BUCKET，manifest.json 退回靜態預設檔避免前端報錯
  if (!env.AUDIO_BUCKET) {
    if (env.ASSETS && key === "manifest.json") {
      return env.ASSETS.fetch(request);
    }
    return new Response("Audio bucket not bound", { status: 404 });
  }

  const isManifest = key === "manifest.json";
  const rangeHeader = request.headers.get("Range");

  // 優先查 Cloudflare Edge Cache（省 R2 Class B 讀取；含 206 Range 探測也能直接從快取切片）
  const cache = typeof caches !== "undefined" ? caches.default : null;
  const cacheKey = cache && request.method === "GET" ? new Request(request.url, { method: "GET" }) : null;
  const cachedFull = cacheKey ? await cache.match(cacheKey) : null;
  if (cachedFull && !rangeHeader) {
    return cachedFull;
  }

  const headers = new Headers();
  headers.set("Accept-Ranges", "bytes");
  headers.set(
    "Content-Type",
    isManifest ? "application/json; charset=utf-8" : "audio/mpeg"
  );
  headers.set(
    "Cache-Control",
    isManifest ? "public, max-age=3600" : "public, max-age=31536000, immutable"
  );

  // iOS Safari 播 MP3 常先送 Range: bytes=0-1 探測
  if (rangeHeader && !isManifest) {
    if (cachedFull) {
      const buf = await cachedFull.arrayBuffer();
      const parsed = parseByteRange(rangeHeader, buf.byteLength);
      if (!parsed) {
        return new Response("Range Not Satisfiable", {
          status: 416,
          headers: { "Content-Range": `bytes */${buf.byteLength}` },
        });
      }
      headers.set("Content-Range", `bytes ${parsed.start}-${parsed.end}/${buf.byteLength}`);
      headers.set("Content-Length", String(parsed.length));
      const etag = cachedFull.headers.get("ETag");
      if (etag) headers.set("ETag", etag);
      return new Response(request.method === "HEAD" ? null : buf.slice(parsed.start, parsed.end + 1), {
        status: 206,
        headers,
      });
    }

    const headObj = await env.AUDIO_BUCKET.head(key);
    if (!headObj) return new Response("Not Found", { status: 404 });

    const parsed = parseByteRange(rangeHeader, headObj.size);
    if (!parsed) {
      return new Response("Range Not Satisfiable", {
        status: 416,
        headers: { "Content-Range": `bytes */${headObj.size}` },
      });
    }

    const part = await env.AUDIO_BUCKET.get(key, {
      range: { offset: parsed.offset, length: parsed.length },
    });
    if (!part) return new Response("Not Found", { status: 404 });

    headers.set("Content-Range", `bytes ${parsed.start}-${parsed.end}/${headObj.size}`);
    headers.set("Content-Length", String(parsed.length));
    if (part.httpEtag) headers.set("ETag", part.httpEtag);
    return new Response(request.method === "HEAD" ? null : part.body, {
      status: 206,
      headers,
    });
  }

  const obj = await env.AUDIO_BUCKET.get(key);
  if (!obj) {
    // R2 尚未上傳 manifest.json 前，優雅退回靜態預設檔
    if (isManifest && env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response("Not Found", { status: 404 });
  }

  headers.set("Content-Length", String(obj.size));
  if (obj.httpEtag) headers.set("ETag", obj.httpEtag);

  // 若 manifest.json 來自 R2，強制使用同網域空 baseUrl（避免跨網域與 SSL 問題）
  if (isManifest) {
    const rawText = await obj.text();
    let patched = rawText;
    try {
      const parsed = JSON.parse(rawText);
      parsed.baseUrl = "";
      delete parsed.remoteManifestUrl;
      patched = JSON.stringify(parsed);
    } catch {
      // keep raw
    }
    headers.set("Content-Length", String(new TextEncoder().encode(patched).byteLength));
    const res = new Response(request.method === "HEAD" ? null : patched, { status: 200, headers });
    if (cacheKey && ctx?.waitUntil) ctx.waitUntil(cache.put(cacheKey, res.clone()));
    return res;
  }

  const res = new Response(request.method === "HEAD" ? null : obj.body, { status: 200, headers });
  if (cacheKey && ctx?.waitUntil) {
    ctx.waitUntil(cache.put(cacheKey, res.clone()));
  }
  return res;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/api/sync") {
      if (request.method === "GET") {
        return syncGet({ request, env, ctx });
      }
      if (request.method === "PUT") {
        return syncPut({ request, env, ctx });
      }
      if (request.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: { Allow: "GET, PUT, OPTIONS" },
        });
      }
      return new Response(JSON.stringify({ ok: false, error: "Method Not Allowed" }), {
        status: 405,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          Allow: "GET, PUT, OPTIONS",
        },
      });
    }

    if (url.pathname === "/api/stats/batch") {
      if (request.method === "POST") {
        return handleStatsBatchPost({ request, env, ctx });
      }
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: { Allow: "POST, OPTIONS" } });
      }
      return new Response(JSON.stringify({ ok: false, error: "Method Not Allowed" }), {
        status: 405,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          Allow: "POST, OPTIONS",
        },
      });
    }

    if (url.pathname === "/api/stats/today") {
      if (request.method === "GET") {
        return handleStatsTodayGet({ request, env, ctx });
      }
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: { Allow: "GET, OPTIONS" } });
      }
      return new Response(JSON.stringify({ ok: false, error: "Method Not Allowed" }), {
        status: 405,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          Allow: "GET, OPTIONS",
        },
      });
    }

    if (url.pathname.startsWith("/audio/")) {
      return handleAudioRequest(request, env, ctx, url.pathname);
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response("Not Found", { status: 404 });
  },
};

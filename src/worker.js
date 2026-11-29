/**
 * 五分聽 FiveListen — Cloudflare Workers (ES Module) 正式入口
 *
 * 搭配 wrangler.jsonc 的 `"run_worker_first": ["/api/*"]`：
 * - 所有靜態資源（HTML / CSS / JS / 6 級詞庫 JSON）直接由 Cloudflare Static Assets 免費無上限回應，不消耗 Worker 請求數。
 * - 僅 /api/* 請求進入本 ES Module Worker，存取獨立 D1 Binding (`env.DB`)。
 */

import { onRequestGet as syncGet, onRequestPut as syncPut } from "../functions/api/sync.js";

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

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response("Not Found", { status: 404 });
  },
};

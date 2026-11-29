/**
 * Cloudflare Pages Function — /api/sync
 *
 * 提供五分聽 FiveListen 免帳號、免個資的跨裝置進度同步 API（綁定獨立 D1：`DB`）。
 *
 * - GET  /api/sync/status  -> 檢查是否已綁定 D1（未綁定時前端優雅降級純本機模式）
 * - GET  /api/sync         -> 帶 Header `X-Sync-Code: FL-XXXX-XXXX-XXXX` 讀取雲端進度
 * - PUT  /api/sync         -> 帶 Header `X-Sync-Code` 與 JSON payload 寫入雲端進度
 *
 * 安全設計：
 * - 伺服器僅存 SHA-256(syncCode) 作為主鍵，不存明文同步碼、不記 IP、無任何個資
 * - 限制單筆 payload 上限 1.5 MB 防濫用
 */

const SYNC_CODE_RE = /^FL-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}$/;
const MAX_PAYLOAD_BYTES = 1_500_000;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

async function hashSyncCode(code) {
  const data = new TextEncoder().encode(`fivelisten:v1:${code}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function readSyncCode(request) {
  const raw = (request.headers.get("X-Sync-Code") || "").trim().toUpperCase();
  return SYNC_CODE_RE.test(raw) ? raw : null;
}

export async function onRequestGet(context) {
  const { request, env } = context;
  if (!env.DB) {
    return json({ ok: false, configured: false, error: "尚未於 Cloudflare Pages 綁定 D1 資料庫 (DB)" }, 503);
  }

  const code = readSyncCode(request);
  if (!code) {
    return json({ ok: false, configured: true, error: "無效的同步碼格式（應為 FL-XXXX-XXXX-XXXX）" }, 400);
  }

  try {
    const syncHash = await hashSyncCode(code);
    const row = await env.DB.prepare(
      "SELECT payload_json, updated_at FROM sync_profiles WHERE sync_hash = ? LIMIT 1"
    )
      .bind(syncHash)
      .first();

    if (!row) {
      return json({ ok: true, configured: true, exists: false, state: null });
    }

    return json({
      ok: true,
      configured: true,
      exists: true,
      updatedAt: row.updated_at,
      state: JSON.parse(row.payload_json),
    });
  } catch (err) {
    const msg = String(err?.message || err);
    if (/no such table/i.test(msg)) {
      return json(
        { ok: false, configured: false, error: "D1 尚未套用 0001_sync_profiles.sql migration" },
        503
      );
    }
    return json({ ok: false, configured: true, error: `讀取雲端進度失敗：${msg}` }, 500);
  }
}

export async function onRequestPut(context) {
  const { request, env } = context;
  if (!env.DB) {
    return json({ ok: false, configured: false, error: "尚未於 Cloudflare Pages 綁定 D1 資料庫 (DB)" }, 503);
  }

  const code = readSyncCode(request);
  if (!code) {
    return json({ ok: false, configured: true, error: "無效的同步碼格式（應為 FL-XXXX-XXXX-XXXX）" }, 400);
  }

  const contentType = request.headers.get("Content-Type") || "";
  if (!contentType.includes("application/json")) {
    return json({ ok: false, error: "請求格式必須為 application/json" }, 415);
  }

  const rawBody = await request.text();
  if (rawBody.length > MAX_PAYLOAD_BYTES) {
    return json({ ok: false, error: "進度資料超過大小上限 (1.5 MB)" }, 413);
  }

  let parsed;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return json({ ok: false, error: "JSON 格式解析失敗" }, 400);
  }

  if (!parsed || typeof parsed !== "object" || typeof parsed.progress !== "object") {
    return json({ ok: false, error: "缺少有效的學習進度結構" }, 400);
  }

  const cleanPayload = JSON.stringify({
    version: 1,
    settings: parsed.settings && typeof parsed.settings === "object" ? parsed.settings : {},
    progress: parsed.progress,
    daily: parsed.daily && typeof parsed.daily === "object" ? parsed.daily : {},
    updatedAt: Number(parsed.updatedAt) || Date.now(),
  });

  try {
    const syncHash = await hashSyncCode(code);
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO sync_profiles (sync_hash, payload_json, updated_at, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(sync_hash) DO UPDATE SET
         payload_json = excluded.payload_json,
         updated_at = excluded.updated_at`
    )
      .bind(syncHash, cleanPayload, now, now)
      .run();

    return json({ ok: true, configured: true, updatedAt: now });
  } catch (err) {
    const msg = String(err?.message || err);
    if (/no such table/i.test(msg)) {
      return json(
        { ok: false, configured: false, error: "D1 尚未套用 0001_sync_profiles.sql migration" },
        503
      );
    }
    return json({ ok: false, configured: true, error: `寫入雲端進度失敗：${msg}` }, 500);
  }
}

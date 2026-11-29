/**
 * 五分聽 FiveListen — 跨裝置雲端同步客戶端（對接 Pages Function /api/sync + D1）
 */

import { isValidSyncCode, mergeStates, normalizeSyncCode } from "./sync-logic.js";

const SYNC_CODE_KEY = "fivelisten_sync_code_v1";

export function getSavedSyncCode() {
  try {
    const raw = localStorage.getItem(SYNC_CODE_KEY) || "";
    const norm = normalizeSyncCode(raw);
    return isValidSyncCode(norm) ? norm : "";
  } catch {
    return "";
  }
}

export function setSavedSyncCode(code) {
  try {
    if (!code) localStorage.removeItem(SYNC_CODE_KEY);
    else localStorage.setItem(SYNC_CODE_KEY, code);
  } catch {
    // ignore
  }
}

/**
 * 雙向同步流程：
 *   1. GET /api/sync 取得雲端進度（若存在）
 *   2. mergeStates(localState, remoteState) 進行無損合併
 *   3. PUT /api/sync 將合併後最新進度寫回雲端
 */
export async function syncWithCloud(syncCode, localState) {
  const code = normalizeSyncCode(syncCode);
  if (!isValidSyncCode(code)) {
    throw new Error("同步碼格式不正確，應為 FL-XXXX-XXXX-XXXX");
  }

  const headers = { "X-Sync-Code": code };
  const getRes = await fetch("/api/sync", { method: "GET", headers, cache: "no-store" });
  const getJson = await getRes.json().catch(() => ({}));

  if (getRes.status === 503 && getJson.configured === false) {
    throw new Error(getJson.error || "雲端同步尚未啟用：請先在 Cloudflare Pages 綁定 D1 資料庫 (DB)");
  }
  if (!getRes.ok || !getJson.ok) {
    throw new Error(getJson.error || `讀取雲端進度失敗 (${getRes.status})`);
  }

  const merged = getJson.exists && getJson.state ? mergeStates(localState, getJson.state) : localState;

  const putRes = await fetch("/api/sync", {
    method: "PUT",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(merged),
  });
  const putJson = await putRes.json().catch(() => ({}));
  if (!putRes.ok || !putJson.ok) {
    throw new Error(putJson.error || `寫入雲端進度失敗 (${putRes.status})`);
  }

  return {
    state: merged,
    existedOnCloud: Boolean(getJson.exists),
    updatedAt: putJson.updatedAt || Date.now(),
  };
}

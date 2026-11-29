/**
 * 五分聽 FiveListen — 跨裝置匿名同步碼純函式（瀏覽器與 Node 單元測試共用）
 *
 * 1. 同步碼格式：FL-XXXX-XXXX-XXXX（排除易混淆字元 0/O/1/I/L，12 碼 Base32 ≈ 60-bit 熵值，
 *    外加伺服器只存 SHA-256 雜湊，無個資風險）
 * 2. 智慧雙向合併 mergeStates(local, remote)：
 *    - 每個單字以 lastReviewedAt 較新者勝出（離線在兩台裝置分別練不同單字，不會互蓋！）
 *    - 每日活動紀錄取 reviewed / correct / listened 的較大值
 *    - 個人偏好設定以 updatedAt 較新一方為主
 */

const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const SYNC_CODE_RE = /^FL-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}$/;

export function normalizeSyncCode(raw = "") {
  const cleaned = String(raw || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
  const body = cleaned.startsWith("FL") ? cleaned.slice(2) : cleaned;
  if (body.length !== 12) return "";
  return `FL-${body.slice(0, 4)}-${body.slice(4, 8)}-${body.slice(8, 12)}`;
}

export function isValidSyncCode(code) {
  return SYNC_CODE_RE.test(String(code || ""));
}

/** 使用密碼學安全亂數產生匿名同步碼 */
export function generateSyncCode() {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  let chars = "";
  for (let i = 0; i < 12; i++) {
    chars += ALPHABET[bytes[i] % ALPHABET.length];
  }
  return `FL-${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
}

/** 雙向無損合併本機與雲端狀態 */
export function mergeStates(localState, remoteState) {
  if (!remoteState || typeof remoteState !== "object") return localState;
  if (!localState || typeof localState !== "object") return remoteState;

  const mergedProgress = { ...(localState.progress || {}) };
  const remoteProgress = remoteState.progress || {};
  for (const [wordId, rCard] of Object.entries(remoteProgress)) {
    if (!rCard || typeof rCard !== "object") continue;
    const lCard = mergedProgress[wordId];
    if (!lCard) {
      mergedProgress[wordId] = rCard;
      continue;
    }
    const lTime = Number(lCard.lastReviewedAt || 0);
    const rTime = Number(rCard.lastReviewedAt || 0);
    if (rTime > lTime) {
      mergedProgress[wordId] = rCard;
    } else if (rTime === lTime && Number(rCard.reps || 0) > Number(lCard.reps || 0)) {
      mergedProgress[wordId] = rCard;
    }
  }

  const mergedDaily = { ...(localState.daily || {}) };
  const remoteDaily = remoteState.daily || {};
  for (const [dateKey, rDay] of Object.entries(remoteDaily)) {
    if (!rDay || typeof rDay !== "object") continue;
    const lDay = mergedDaily[dateKey];
    if (!lDay) {
      mergedDaily[dateKey] = rDay;
    } else {
      mergedDaily[dateKey] = {
        reviewed: Math.max(Number(lDay.reviewed || 0), Number(rDay.reviewed || 0)),
        correct: Math.max(Number(lDay.correct || 0), Number(rDay.correct || 0)),
        listened: Math.max(Number(lDay.listened || 0), Number(rDay.listened || 0)),
      };
    }
  }

  const useRemoteSettings = Number(remoteState.updatedAt || 0) > Number(localState.updatedAt || 0);
  return {
    version: 1,
    settings: useRemoteSettings
      ? { ...(localState.settings || {}), ...(remoteState.settings || {}) }
      : { ...(remoteState.settings || {}), ...(localState.settings || {}) },
    progress: mergedProgress,
    daily: mergedDaily,
    updatedAt: Math.max(Number(localState.updatedAt || 0), Number(remoteState.updatedAt || 0), Date.now()),
  };
}

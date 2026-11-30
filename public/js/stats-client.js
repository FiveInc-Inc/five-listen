/**
 * 五分聽 FiveListen — 全台匿名熱度批次上報與排行榜讀取客戶端
 *
 * 寫入省量策略：
 * - 不逐題送請求，先累積在記憶體與 localStorage（離線或重整不遺失）。
 * - 滿 15 筆、每輪結算、通勤暫停、或切換分頁離開（visibilitychange / pagehide）時，
 *   一次打包 POST /api/stats/batch。
 */

const QUEUE_STORAGE_KEY = "fivelisten_stats_queue_v1";
const DAILY_TOKEN_STORAGE_KEY = "fivelisten_daily_anon_v1";
const AUTO_FLUSH_THRESHOLD = 15;
const WORD_ID_RE = /^L[1-6]-\d{4}$/;
const LEARNER_TOKEN_RE = /^[A-Za-z0-9_-]{8,64}$/;

/** 計算台灣時區（UTC+8）日期鍵 YYYY-MM-DD */
export function taiwanDateKey(nowMs = Date.now()) {
  const tw = new Date(nowMs + 8 * 60 * 60 * 1000);
  const y = tw.getUTCFullYear();
  const m = String(tw.getUTCMonth() + 1).padStart(2, "0");
  const d = String(tw.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function generateRandomToken() {
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return `${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`.slice(0, 24);
}

function createEmptyQueue() {
  return {
    words: {}, // { [wordId]: { count, mistakeCount } }
    quizCount: 0,
    commuteCount: 0,
  };
}

export class StatsCollector {
  constructor({
    endpoint = "/api/stats",
    storage = typeof localStorage !== "undefined" ? localStorage : null,
    nowFn = () => Date.now(),
  } = {}) {
    this.endpoint = endpoint;
    this.storage = storage;
    this.nowFn = nowFn;
    this.flushing = false;
    this._dailyToken = null;
    this.queue = this._loadQueue();
  }

  /** 依台灣時區（UTC+8）產生當日匿名隨機 token，隔日自動換新、跨日不可追蹤 */
  getDailyLearnerToken(nowMs = this.nowFn()) {
    const today = taiwanDateKey(nowMs);
    if (this._dailyToken && this._dailyToken.date === today && LEARNER_TOKEN_RE.test(this._dailyToken.token)) {
      return this._dailyToken.token;
    }

    if (this.storage) {
      try {
        const raw = this.storage.getItem(DAILY_TOKEN_STORAGE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (
            parsed &&
            parsed.date === today &&
            typeof parsed.token === "string" &&
            LEARNER_TOKEN_RE.test(parsed.token)
          ) {
            this._dailyToken = { date: today, token: parsed.token };
            return parsed.token;
          }
        }
      } catch {
        // ignore corrupted storage
      }
    }

    const token = generateRandomToken();
    this._dailyToken = { date: today, token };
    if (this.storage) {
      try {
        this.storage.setItem(DAILY_TOKEN_STORAGE_KEY, JSON.stringify(this._dailyToken));
      } catch {
        // ignore quota / private mode
      }
    }
    return token;
  }

  _loadQueue() {
    if (!this.storage) return createEmptyQueue();
    try {
      const raw = this.storage.getItem(QUEUE_STORAGE_KEY);
      if (!raw) return createEmptyQueue();
      const parsed = JSON.parse(raw);
      return {
        words: parsed.words && typeof parsed.words === "object" ? parsed.words : {},
        quizCount: Number(parsed.quizCount || 0),
        commuteCount: Number(parsed.commuteCount || 0),
      };
    } catch {
      return createEmptyQueue();
    }
  }

  _saveQueue() {
    if (!this.storage) return;
    try {
      if (this.pendingCount() === 0) {
        this.storage.removeItem(QUEUE_STORAGE_KEY);
      } else {
        this.storage.setItem(QUEUE_STORAGE_KEY, JSON.stringify(this.queue));
      }
    } catch {
      // ignore quota / private mode
    }
  }

  pendingCount() {
    return this.queue.quizCount + this.queue.commuteCount;
  }

  /** 記錄單次單字練習（盲聽／短句／通勤），累積滿 15 題自動批次送出 */
  record(wordId, { isMistake = false, mode = "quiz" } = {}) {
    if (!WORD_ID_RE.test(String(wordId || ""))) return;
    const prev = this.queue.words[wordId] || { count: 0, mistakeCount: 0 };
    prev.count += 1;
    if (isMistake) prev.mistakeCount += 1;
    this.queue.words[wordId] = prev;

    if (mode === "commute") {
      this.queue.commuteCount += 1;
    } else {
      this.queue.quizCount += 1;
    }

    this._saveQueue();

    if (this.pendingCount() >= AUTO_FLUSH_THRESHOLD) {
      this.flush();
    }
  }

  _takeSnapshotPayload() {
    const words = Object.entries(this.queue.words).map(([id, v]) => ({
      id,
      count: v.count,
      mistakeCount: v.mistakeCount,
    }));
    const payload = {
      words,
      quizCount: this.queue.quizCount,
      commuteCount: this.queue.commuteCount,
      learnerToken: this.getDailyLearnerToken(),
    };
    this.queue = createEmptyQueue();
    this._saveQueue();
    return payload;
  }

  _mergeBack(snapshot) {
    for (const w of snapshot.words || []) {
      const prev = this.queue.words[w.id] || { count: 0, mistakeCount: 0 };
      prev.count += w.count;
      prev.mistakeCount += w.mistakeCount;
      this.queue.words[w.id] = prev;
    }
    this.queue.quizCount += snapshot.quizCount || 0;
    this.queue.commuteCount += snapshot.commuteCount || 0;
    this._saveQueue();
  }

  /** 將暫存紀錄打包一次送往 /api/stats/batch */
  async flush({ useBeacon = false } = {}) {
    if (this.flushing || this.pendingCount() === 0) return false;

    const snapshot = this._takeSnapshotPayload();
    const bodyText = JSON.stringify(snapshot);
    const url = `${this.endpoint}/batch`;

    if (useBeacon && typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
      try {
        const blob = new Blob([bodyText], { type: "application/json" });
        const sent = navigator.sendBeacon(url, blob);
        if (sent) return true;
      } catch {
        // fallback to fetch below
      }
    }

    if (typeof fetch !== "function") {
      this._mergeBack(snapshot);
      return false;
    }

    this.flushing = true;
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: bodyText,
        keepalive: Boolean(useBeacon),
      });
      if (!res.ok) {
        this._mergeBack(snapshot);
        return false;
      }
      return true;
    } catch {
      this._mergeBack(snapshot);
      return false;
    } finally {
      this.flushing = false;
    }
  }

  /** 取得今日全台熱度榜（由後端與 Cloudflare 邊緣快取 5 分鐘） */
  async fetchTodayTrends() {
    if (typeof fetch !== "function") return null;
    try {
      const res = await fetch(`${this.endpoint}/today`);
      if (!res.ok) return null;
      const data = await res.json();
      return data && data.ok ? data : null;
    } catch {
      return null;
    }
  }
}

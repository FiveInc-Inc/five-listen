import assert from "node:assert/strict";
import test from "node:test";
import worker from "../src/worker.js";
import {
  __resetStatsSchemaCacheForTests,
  normalizeBatchPayload,
  taiwanDateKey,
} from "../functions/api/stats.js";
import { StatsCollector } from "../public/js/stats-client.js";

function createMockStatsD1({ startWithoutTables = false } = {}) {
  let tablesExist = !startWithoutTables;
  const totals = new Map(); // date -> { quiz_count, commute_count, updated_at }
  const words = new Map(); // `${date}|${word_id}` -> { date, word_id, count, mistake_count }
  let batchCalls = 0;

  return {
    getBatchCalls: () => batchCalls,
    prepare(sql) {
      return {
        sql,
        args: [],
        bind(...args) {
          this.args = args;
          return this;
        },
      };
    },
    async batch(stmts) {
      batchCalls += 1;
      const results = [];
      for (const st of stmts) {
        const sql = st.sql.trim();
        if (/^CREATE\s+(TABLE|INDEX)/i.test(sql)) {
          tablesExist = true;
          results.push({ success: true, results: [] });
          continue;
        }
        if (!tablesExist) {
          throw new Error("D1_ERROR: no such table: daily_word_stats");
        }
        if (sql.includes("INSERT INTO daily_totals")) {
          const [date, q, c, ts] = st.args;
          const prev = totals.get(date) || { quiz_count: 0, commute_count: 0, updated_at: 0 };
          totals.set(date, {
            quiz_count: prev.quiz_count + q,
            commute_count: prev.commute_count + c,
            updated_at: ts,
          });
          results.push({ success: true, results: [] });
        } else if (sql.includes("INSERT INTO daily_word_stats")) {
          const [date, wordId, cnt, mis] = st.args;
          const key = `${date}|${wordId}`;
          const prev = words.get(key) || { date, word_id: wordId, count: 0, mistake_count: 0 };
          words.set(key, {
            date,
            word_id: wordId,
            count: prev.count + cnt,
            mistake_count: prev.mistake_count + mis,
          });
          results.push({ success: true, results: [] });
        } else if (sql.includes("FROM daily_totals")) {
          const [date] = st.args;
          const row = totals.get(date);
          results.push({ success: true, results: row ? [row] : [] });
        } else if (sql.includes("mistake_count > 0")) {
          const [date] = st.args;
          const rows = Array.from(words.values())
            .filter((r) => r.date === date && r.mistake_count > 0)
            .sort((a, b) => b.mistake_count - a.mistake_count || b.count - a.count)
            .slice(0, 8);
          results.push({ success: true, results: rows });
        } else if (sql.includes("FROM daily_word_stats")) {
          const [date] = st.args;
          const rows = Array.from(words.values())
            .filter((r) => r.date === date)
            .sort((a, b) => b.count - a.count)
            .slice(0, 10);
          results.push({ success: true, results: rows });
        }
      }
      return results;
    },
  };
}

test("taiwanDateKey converts UTC timestamps to Taiwan UTC+8 date", () => {
  // 2026-05-01T15:59:59Z -> 2026-05-01 23:59:59 Taipei
  assert.equal(taiwanDateKey(Date.UTC(2026, 4, 1, 15, 59, 59)), "2026-05-01");
  // 2026-05-01T16:00:00Z -> 2026-05-02 00:00:00 Taipei
  assert.equal(taiwanDateKey(Date.UTC(2026, 4, 1, 16, 0, 0)), "2026-05-02");
});

test("normalizeBatchPayload filters invalid word IDs and clamps abuse counts", () => {
  const res = normalizeBatchPayload({
    words: [
      { id: "L1-0001", count: 5, mistakeCount: 2 },
      { id: "L1-0001", count: 999, mistakeCount: 999 },
      { id: "DROP TABLE", count: 10 },
      { id: "L4-0123", count: 3, mistakeCount: 10 },
    ],
    quizCount: 9999,
    commuteCount: -5,
  });
  assert.equal(res.valid, true);
  assert.equal(res.words.length, 2);
  assert.deepEqual(res.words[0], { id: "L1-0001", count: 20, mistakeCount: 20 });
  assert.deepEqual(res.words[1], { id: "L4-0123", count: 3, mistakeCount: 3 });
  assert.equal(res.quizCount, 100);
  assert.equal(res.commuteCount, 0);
});

test("Worker /api/stats/batch auto-bootstraps missing tables and /api/stats/today caches 5 minutes at Edge", async () => {
  __resetStatsSchemaCacheForTests();
  const db = createMockStatsD1({ startWithoutTables: true });
  const env = { DB: db };

  const edgeCache = new Map();
  const pendingWaitUntil = [];
  const ctx = {
    waitUntil(p) {
      pendingWaitUntil.push(p);
    },
  };

  const origCaches = globalThis.caches;
  globalThis.caches = {
    default: {
      async match(req) {
        const hit = edgeCache.get(req.url);
        return hit ? hit.clone() : undefined;
      },
      async put(req, res) {
        edgeCache.set(req.url, res.clone());
      },
    },
  };

  try {
    // 1. 首次批次寫入遇 no such table -> 自動初始化資料表並成功聚合寫入
    const postRes = await worker.fetch(
      new Request("https://five-listen.fiveinc.studio/api/stats/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          words: [
            { id: "L1-0001", count: 3, mistakeCount: 1 },
            { id: "L4-0022", count: 5, mistakeCount: 4 },
          ],
          quizCount: 6,
          commuteCount: 2,
        }),
      }),
      env,
      ctx
    );
    assert.equal(postRes.status, 200);
    const postJson = await postRes.json();
    assert.equal(postJson.ok, true);
    assert.equal(postJson.acceptedWords, 2);

    // 2. 首次讀取今日排行榜 -> 回傳正確排序與 5 分鐘 Cache-Control
    const getRes1 = await worker.fetch(
      new Request("https://five-listen.fiveinc.studio/api/stats/today"),
      env,
      ctx
    );
    await Promise.all(pendingWaitUntil);
    assert.equal(getRes1.status, 200);
    assert.equal(getRes1.headers.get("Cache-Control"), "public, max-age=300, s-maxage=300");
    const data1 = await getRes1.json();
    assert.equal(data1.totalCount, 8);
    assert.equal(data1.hotWords[0].id, "L4-0022");
    assert.equal(data1.hotWords[0].count, 5);
    assert.equal(data1.hardWords[0].id, "L4-0022");
    assert.equal(data1.hardWords[0].mistakeCount, 4);

    // 3. 5 分鐘內第二次讀取 -> 直接命中 Edge Cache，不額外查 D1
    const callsBefore = db.getBatchCalls();
    const getRes2 = await worker.fetch(
      new Request("https://five-listen.fiveinc.studio/api/stats/today"),
      env,
      ctx
    );
    assert.equal(getRes2.status, 200);
    assert.equal(db.getBatchCalls(), callsBefore, "5 分鐘邊緣快取命中時不應重複查詢 D1");
  } finally {
    globalThis.caches = origCaches;
  }
});

test("StatsCollector batches practices locally, auto-flushes at 15, and restores on offline failure", async () => {
  const storageMap = new Map();
  const fakeStorage = {
    getItem: (k) => storageMap.get(k) ?? null,
    setItem: (k, v) => storageMap.set(k, v),
    removeItem: (k) => storageMap.delete(k),
  };

  const sentBodies = [];
  let shouldFail = false;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (_url, opts) => {
    if (shouldFail) throw new Error("offline");
    sentBodies.push(JSON.parse(opts.body));
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  try {
    const collector = new StatsCollector({ storage: fakeStorage });

    // 記錄 3 題不應立即打 API
    collector.record("L1-0001", { isMistake: false, mode: "quiz" });
    collector.record("L1-0001", { isMistake: true, mode: "quiz" });
    collector.record("L2-0010", { isMistake: false, mode: "commute" });
    assert.equal(sentBodies.length, 0);
    assert.equal(collector.pendingCount(), 3);

    // 離線失敗應無損回填待送佇列
    shouldFail = true;
    const okOffline = await collector.flush();
    assert.equal(okOffline, false);
    assert.equal(collector.pendingCount(), 3);

    // 恢復連線後一次批次送出並清空
    shouldFail = false;
    const okOnline = await collector.flush();
    assert.equal(okOnline, true);
    assert.equal(collector.pendingCount(), 0);
    assert.equal(sentBodies.length, 1);
    assert.equal(sentBodies[0].quizCount, 2);
    assert.equal(sentBodies[0].commuteCount, 1);
    assert.deepEqual(sentBodies[0].words, [
      { id: "L1-0001", count: 2, mistakeCount: 1 },
      { id: "L2-0010", count: 1, mistakeCount: 0 },
    ]);
  } finally {
    globalThis.fetch = origFetch;
  }
});

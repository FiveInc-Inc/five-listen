import assert from "node:assert/strict";
import test from "node:test";
import worker from "../src/worker.js";
import {
  __resetStatsSchemaCacheForTests,
  hashDailyLearner,
  normalizeBatchPayload,
  taiwanDateKey,
} from "../functions/api/stats.js";
import { StatsCollector } from "../public/js/stats-client.js";

function createMockStatsD1({ startWithoutTables = false, missingLearnersOnly = false, seedTotals = [] } = {}) {
  let baseTablesExist = !startWithoutTables;
  let learnersTableExists = !startWithoutTables && !missingLearnersOnly;
  const totals = new Map(); // date -> { quiz_count, commute_count, updated_at }
  const words = new Map(); // `${date}|${word_id}` -> { date, word_id, count, mistake_count }
  const learners = new Set(); // `${date}|${learner_hash}`
  let batchCalls = 0;

  for (const row of seedTotals) {
    totals.set(row.date, {
      quiz_count: row.quiz_count || 0,
      commute_count: row.commute_count || 0,
      updated_at: row.updated_at || Date.now(),
    });
  }

  return {
    getBatchCalls: () => batchCalls,
    getLearnerRows: () => Array.from(learners),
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
      // 模擬真實 D1 batch 交易特性：若批次內任一語句缺表失敗，整批 rollback 不留半套寫入
      for (const st of stmts) {
        const sql = st.sql.trim();
        if (/^CREATE\s+(TABLE|INDEX)/i.test(sql)) continue;
        if (!baseTablesExist) {
          throw new Error("D1_ERROR: no such table: daily_word_stats");
        }
        if (sql.includes("daily_learners") && !learnersTableExists) {
          throw new Error("D1_ERROR: no such table: daily_learners");
        }
      }
      const results = [];
      for (const st of stmts) {
        const sql = st.sql.trim();
        if (/^CREATE\s+(TABLE|INDEX)/i.test(sql)) {
          if (sql.includes("daily_learners")) {
            learnersTableExists = true;
          } else {
            baseTablesExist = true;
          }
          results.push({ success: true, results: [] });
          continue;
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
        } else if (sql.includes("INSERT OR IGNORE INTO daily_learners")) {
          const [date, hash] = st.args;
          learners.add(`${date}|${hash}`);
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
        } else if (sql.includes("FROM daily_learners")) {
          const [date] = st.args;
          let count = 0;
          for (const key of learners) {
            if (key.startsWith(`${date}|`)) count += 1;
          }
          results.push({ success: true, results: [{ count }] });
        } else if (sql.includes("SUM(quiz_count + commute_count)")) {
          let total = 0;
          for (const row of totals.values()) {
            total += row.quiz_count + row.commute_count;
          }
          results.push({ success: true, results: [{ total }] });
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

test("normalizeBatchPayload filters invalid word IDs, clamps abuse counts, and validates learnerToken", () => {
  const res = normalizeBatchPayload({
    words: [
      { id: "L1-0001", count: 5, mistakeCount: 2 },
      { id: "L1-0001", count: 999, mistakeCount: 999 },
      { id: "DROP TABLE", count: 10 },
      { id: "L4-0123", count: 3, mistakeCount: 10 },
    ],
    quizCount: 9999,
    commuteCount: -5,
    learnerToken: "abc12345_VALID-token",
  });
  assert.equal(res.valid, true);
  assert.equal(res.words.length, 2);
  assert.deepEqual(res.words[0], { id: "L1-0001", count: 20, mistakeCount: 20 });
  assert.deepEqual(res.words[1], { id: "L4-0123", count: 3, mistakeCount: 3 });
  assert.equal(res.quizCount, 100);
  assert.equal(res.commuteCount, 0);
  assert.equal(res.learnerToken, "abc12345_VALID-token");

  // 不合法 learnerToken 應忽略但不阻擋批次送出
  const badTokenRes = normalizeBatchPayload({
    words: [{ id: "L1-0001", count: 1 }],
    learnerToken: "bad token!",
  });
  assert.equal(badTokenRes.valid, true);
  assert.equal(badTokenRes.learnerToken, null);
});

test("Worker /api/stats/batch auto-bootstraps missing tables and /api/stats/today caches 5 minutes at Edge with v=2 key", async () => {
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
          learnerToken: "learner_alpha_0001",
        }),
      }),
      env,
      ctx
    );
    assert.equal(postRes.status, 200);
    const postJson = await postRes.json();
    assert.equal(postJson.ok, true);
    assert.equal(postJson.acceptedWords, 2);

    // 2. 首次讀取今日排行榜 -> 回傳正確排序、activeLearners、allTimeCount 與 5 分鐘 Cache-Control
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
    assert.equal(data1.activeLearners, 1);
    assert.equal(data1.allTimeCount, 8);
    assert.equal(data1.hotWords[0].id, "L4-0022");
    assert.equal(data1.hotWords[0].count, 5);
    assert.equal(data1.hardWords[0].id, "L4-0022");
    assert.equal(data1.hardWords[0].mistakeCount, 4);

    // 確認 Edge cache key 包含 &v=2 避開舊版快取
    const cachedKeys = Array.from(edgeCache.keys());
    assert.equal(cachedKeys.length, 1);
    assert.match(cachedKeys[0], /\/api\/stats\/today\?d=\d{4}-\d{2}-\d{2}&v=2$/);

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

test("Worker /api/stats deduplicates same-day learnerToken, counts distinct learners, and sums allTimeCount", async () => {
  __resetStatsSchemaCacheForTests();
  const db = createMockStatsD1({
    missingLearnersOnly: true,
    seedTotals: [{ date: "2026-01-01", quiz_count: 100, commute_count: 50, updated_at: 1 }],
  });
  const env = { DB: db };
  const ctx = { waitUntil() {} };

  const postBatch = (payload) =>
    worker.fetch(
      new Request("https://five-listen.fiveinc.studio/api/stats/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }),
      env,
      ctx
    );

  // 同一個人（aliceToken）今天連送 2 次批次 -> 人數應去重為 1 人
  const aliceToken = "alice_token_12345678";
  const bobToken = "bob_token_87654321";

  const r1 = await postBatch({
    words: [{ id: "L1-0001", count: 2 }],
    quizCount: 2,
    learnerToken: aliceToken,
  });
  assert.equal(r1.status, 200);

  const r2 = await postBatch({
    words: [{ id: "L1-0002", count: 3 }],
    quizCount: 3,
    learnerToken: aliceToken,
  });
  assert.equal(r2.status, 200);

  // 另一位使用者（bobToken）送 1 次批次 -> 人數應為 2 人
  const r3 = await postBatch({
    words: [{ id: "L2-0005", count: 4 }],
    commuteCount: 4,
    learnerToken: bobToken,
  });
  assert.equal(r3.status, 200);

  // 舊版快取客戶端沒帶 learnerToken -> 不會報錯，題數照算，人數維持 2 人
  const r4 = await postBatch({
    words: [{ id: "L3-0010", count: 1 }],
    quizCount: 1,
  });
  assert.equal(r4.status, 200);

  // 確認資料庫只存 24 字元 SHA-256 hex，不存明文 token
  const storedLearners = db.getLearnerRows();
  assert.equal(storedLearners.length, 2);
  const today = taiwanDateKey();
  const expectedAliceHash = await hashDailyLearner(today, aliceToken);
  assert.equal(expectedAliceHash.length, 24);
  assert.match(expectedAliceHash, /^[0-9a-f]{24}$/);
  assert.ok(storedLearners.includes(`${today}|${expectedAliceHash}`));
  assert.ok(storedLearners.every((row) => !row.includes(aliceToken) && !row.includes(bobToken)));

  // 查詢 /api/stats/today（無 caches.default 時直接讀 D1）
  const origCaches = globalThis.caches;
  globalThis.caches = undefined;
  try {
    const getRes = await worker.fetch(
      new Request("https://five-listen.fiveinc.studio/api/stats/today"),
      env,
      ctx
    );
    assert.equal(getRes.status, 200);
    const data = await getRes.json();
    assert.equal(data.activeLearners, 2);
    assert.equal(data.totalCount, 10); // 2 + 3 + 4 + 1
    assert.equal(data.allTimeCount, 160); // 150 (history) + 10 (today)
  } finally {
    globalThis.caches = origCaches;
  }
});

test("StatsCollector batches practices locally, attaches daily learnerToken, rotates next Taiwan day, and restores on offline failure", async () => {
  const storageMap = new Map();
  const fakeStorage = {
    getItem: (k) => storageMap.get(k) ?? null,
    setItem: (k, v) => storageMap.set(k, v),
    removeItem: (k) => storageMap.delete(k),
  };

  let fakeNow = Date.UTC(2026, 4, 1, 15, 59, 0); // 2026-05-01 23:59:00 UTC+8
  const sentBodies = [];
  let shouldFail = false;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (_url, opts) => {
    if (shouldFail) throw new Error("offline");
    sentBodies.push(JSON.parse(opts.body));
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  try {
    const collector = new StatsCollector({ storage: fakeStorage, nowFn: () => fakeNow });

    // 同日多次呼叫應回傳相同 token，且存於 fivelisten_daily_anon_v1
    const day1TokenA = collector.getDailyLearnerToken();
    const day1TokenB = collector.getDailyLearnerToken();
    assert.equal(day1TokenA, day1TokenB);
    assert.match(day1TokenA, /^[A-Za-z0-9_-]{8,64}$/);
    const storedDay1 = JSON.parse(storageMap.get("fivelisten_daily_anon_v1"));
    assert.equal(storedDay1.date, "2026-05-01");
    assert.equal(storedDay1.token, day1TokenA);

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

    // 恢復連線後一次批次送出並清空，且附帶當日 learnerToken
    shouldFail = false;
    const okOnline = await collector.flush();
    assert.equal(okOnline, true);
    assert.equal(collector.pendingCount(), 0);
    assert.equal(sentBodies.length, 1);
    assert.equal(sentBodies[0].quizCount, 2);
    assert.equal(sentBodies[0].commuteCount, 1);
    assert.equal(sentBodies[0].learnerToken, day1TokenA);
    assert.deepEqual(sentBodies[0].words, [
      { id: "L1-0001", count: 2, mistakeCount: 1 },
      { id: "L2-0010", count: 1, mistakeCount: 0 },
    ]);

    // 跨台灣午夜（隔日 2026-05-02 00:01:00 UTC+8）應自動換新 token
    fakeNow = Date.UTC(2026, 4, 1, 16, 1, 0);
    collector.record("L1-0003", { isMistake: false, mode: "quiz" });
    const okDay2 = await collector.flush();
    assert.equal(okDay2, true);
    assert.equal(sentBodies.length, 2);
    const day2Token = sentBodies[1].learnerToken;
    assert.match(day2Token, /^[A-Za-z0-9_-]{8,64}$/);
    assert.notEqual(day2Token, day1TokenA, "隔日應自動換新匿名 token，跨日不可追蹤");
    const storedDay2 = JSON.parse(storageMap.get("fivelisten_daily_anon_v1"));
    assert.equal(storedDay2.date, "2026-05-02");
    assert.equal(storedDay2.token, day2Token);
  } finally {
    globalThis.fetch = origFetch;
  }
});

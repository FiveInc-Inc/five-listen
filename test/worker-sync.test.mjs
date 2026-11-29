import assert from "node:assert/strict";
import test from "node:test";
import worker from "../src/worker.js";

function createMockD1() {
  const rows = new Map();
  return {
    prepare(sql) {
      return {
        _binds: [],
        bind(...args) {
          this._binds = args;
          return this;
        },
        async first() {
          if (sql.includes("SELECT")) {
            const key = this._binds[0];
            return rows.get(key) || null;
          }
          return null;
        },
        async run() {
          if (sql.includes("INSERT INTO sync_profiles")) {
            const [sync_hash, payload_json, updated_at, created_at] = this._binds;
            rows.set(sync_hash, { sync_hash, payload_json, updated_at, created_at });
          }
          return { success: true };
        },
      };
    },
    _rows: rows,
  };
}

test("ES Module worker handles /api/sync PUT & GET with hashed sync code and proxies static assets", async () => {
  const db = createMockD1();
  const env = {
    DB: db,
    ASSETS: {
      async fetch(req) {
        return new Response(`STATIC:${new URL(req.url).pathname}`, { status: 200 });
      },
    },
  };

  // 1. 靜態路徑應交由 ASSETS 處理
  const staticRes = await worker.fetch(new Request("https://five-listen.fiveinc.studio/index.html"), env, {});
  assert.equal(staticRes.status, 200);
  assert.equal(await staticRes.text(), "STATIC:/index.html");

  const code = "FL-7K9M-2P4X-8Q3R";

  // 2. 尚未建立前 GET 回傳 exists: false
  const beforeRes = await worker.fetch(
    new Request("https://five-listen.fiveinc.studio/api/sync", {
      method: "GET",
      headers: { "X-Sync-Code": code },
    }),
    env,
    {}
  );
  assert.equal(beforeRes.status, 200);
  assert.deepEqual(await beforeRes.json(), { ok: true, configured: true, exists: false, state: null });

  // 3. PUT 寫入後確認資料庫主鍵為 SHA-256 雜湊而非明文同步碼
  const payload = {
    version: 1,
    settings: { accent: "us" },
    progress: { "L1-0001": { reps: 2, intervalDays: 4, lastReviewedAt: 1700000000000 } },
    daily: { "2026-11-29": { reviewed: 5, correct: 5, listened: 0 } },
    updatedAt: 1700000000000,
  };
  const putRes = await worker.fetch(
    new Request("https://five-listen.fiveinc.studio/api/sync", {
      method: "PUT",
      headers: { "X-Sync-Code": code, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
    env,
    {}
  );
  assert.equal(putRes.status, 200);
  assert.equal(db._rows.has(code), false, "不可存明文同步碼");
  assert.equal(db._rows.size, 1);

  // 4. 再次 GET 應取回完整進度
  const afterRes = await worker.fetch(
    new Request("https://five-listen.fiveinc.studio/api/sync", {
      method: "GET",
      headers: { "X-Sync-Code": code },
    }),
    env,
    {}
  );
  const afterData = await afterRes.json();
  assert.equal(afterData.exists, true);
  assert.equal(afterData.state.progress["L1-0001"].reps, 2);

  // 5. 未綁定 DB 時回 503 configured: false
  const noDbRes = await worker.fetch(
    new Request("https://five-listen.fiveinc.studio/api/sync", {
      method: "GET",
      headers: { "X-Sync-Code": code },
    }),
    {},
    {}
  );
  assert.equal(noDbRes.status, 503);
  assert.equal((await noDbRes.json()).configured, false);
});

import assert from "node:assert/strict";
import test from "node:test";
import { buildSessionQueue, computeStats, DAY_MS, getMasteryState, reviewCard } from "../public/js/srs.js";

test("reviewCard advances intervals for correct answers and marks mistakes on failure", () => {
  const t0 = 1_700_000_000_000;

  // 新字一次秒對 (q=5) -> 3 天後複習
  const c1 = reviewCard(undefined, 5, t0);
  assert.equal(c1.reps, 1);
  assert.equal(c1.intervalDays, 3);
  assert.equal(c1.mistake, false);
  assert.equal(c1.dueAt, t0 + 3 * DAY_MS);

  // 第二次正常答對 (q=4) -> 4 天後複習
  const c2 = reviewCard(c1, 4, t0 + 3 * DAY_MS);
  assert.equal(c2.reps, 2);
  assert.equal(c2.intervalDays, 4);

  // 第三次正常答對 (q=4) -> 間隔拉長且達精熟門檻或接近
  const c3 = reviewCard(c2, 5, t0 + 7 * DAY_MS);
  assert.equal(c3.reps, 3);
  assert.ok(c3.intervalDays >= 12);

  // 答錯 (q=1) -> 歸零 reps、記進錯題本、10 分鐘後到期
  const failed = reviewCard(c3, 1, t0 + 20 * DAY_MS);
  assert.equal(failed.reps, 0);
  assert.equal(failed.mistake, true);
  assert.equal(failed.lapses, 1);
  assert.equal(failed.streakCorrect, 0);
  assert.equal(getMasteryState(failed), "mistake");

  // 錯題連續答對 2 次 -> 自動移出錯題本
  const recover1 = reviewCard(failed, 4, t0 + 21 * DAY_MS);
  assert.equal(recover1.mistake, true);
  assert.equal(recover1.streakCorrect, 1);

  const recover2 = reviewCard(recover1, 4, t0 + 22 * DAY_MS);
  assert.equal(recover2.mistake, false);
  assert.equal(recover2.streakCorrect, 2);
});

test("buildSessionQueue prioritizes due mistakes, then due reviews, then new words", () => {
  const now = 1_700_100_000_000;
  const words = [
    { id: "L1-0001", h: "new1", l: 1, vn: false, ss: false },
    { id: "L1-0002", h: "due1", l: 1, vn: false, ss: false },
    { id: "L1-0003", h: "miss1", l: 1, vn: true, ss: true },
    { id: "L1-0004", h: "future1", l: 1, vn: false, ss: false },
  ];
  const progress = {
    "L1-0002": { reps: 1, intervalDays: 1, ease: 2.5, dueAt: now - 5000, lastReviewedAt: now - DAY_MS, lapses: 0, streakCorrect: 1, mistake: false },
    "L1-0003": { reps: 0, intervalDays: 0, ease: 2.3, dueAt: now - 1000, lastReviewedAt: now - 60000, lapses: 1, streakCorrect: 0, mistake: true },
    "L1-0004": { reps: 4, intervalDays: 20, ease: 2.6, dueAt: now + 10 * DAY_MS, lastReviewedAt: now - DAY_MS, lapses: 0, streakCorrect: 4, mistake: false },
  };

  const q = buildSessionQueue(words, progress, { now, sessionSize: 3, dailyNewLimit: 2 });
  assert.deepEqual(
    q.map((w) => w.id),
    ["L1-0003", "L1-0002", "L1-0001"]
  );

  const stats = computeStats(words, progress, now);
  assert.equal(stats.total, 4);
  assert.equal(stats.mistakes, 1);
  assert.equal(stats.mastered, 1);
  assert.equal(stats.due, 2);
  assert.equal(stats.unseen, 1);
});

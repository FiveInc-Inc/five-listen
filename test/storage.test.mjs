import assert from "node:assert/strict";
import test from "node:test";
import { computeStreak, createEmptyState, exportBackupJson, parseBackupJson } from "../public/js/storage.js";

test("computeStreak counts consecutive active days including yesterday fallback", () => {
  const ref = new Date(2026, 10, 29); // 2026-11-29
  const daily = {
    "2026-11-29": { reviewed: 5, correct: 4, listened: 0 },
    "2026-11-28": { reviewed: 0, correct: 0, listened: 6 },
    "2026-11-27": { reviewed: 10, correct: 9, listened: 0 },
    "2026-11-25": { reviewed: 10, correct: 10, listened: 0 },
  };
  assert.equal(computeStreak(daily, ref), 3);

  // 今天還沒練習但昨天與前天有練習 -> 應維持連續 2 天
  const noToday = { ...daily };
  delete noToday["2026-11-29"];
  assert.equal(computeStreak(noToday, ref), 2);
});

test("exportBackupJson and parseBackupJson round-trip progress and reject invalid JSON", () => {
  const state = createEmptyState();
  state.settings.accent = "uk";
  state.settings.theme = "eink";
  state.progress["L1-0001"] = { reps: 2, intervalDays: 4, ease: 2.5, dueAt: 123456, lastReviewedAt: 1000, lapses: 0, streakCorrect: 2, mistake: false };

  const raw = exportBackupJson(state);
  const restored = parseBackupJson(raw);
  assert.equal(restored.settings.accent, "uk");
  assert.equal(restored.settings.theme, "eink");
  assert.equal(restored.progress["L1-0001"].reps, 2);

  assert.throws(() => parseBackupJson('{"not":"valid"}'), /格式不正確/);
});

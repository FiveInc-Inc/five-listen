import assert from "node:assert/strict";
import test from "node:test";
import { generateSyncCode, isValidSyncCode, mergeStates, normalizeSyncCode } from "../public/js/sync-logic.js";

test("generateSyncCode and normalizeSyncCode handle valid and messy user input", () => {
  const code = generateSyncCode();
  assert.equal(isValidSyncCode(code), true);
  assert.equal(normalizeSyncCode(code.toLowerCase().replace(/-/g, " ")), code);
  assert.equal(isValidSyncCode("FL-0000-1111-OOOO"), false); // 排除易混淆字元 0/1/O
});

test("mergeStates preserves newer per-word reviews across two offline devices without losing progress", () => {
  const local = {
    version: 1,
    settings: { accent: "us", theme: "paper" },
    progress: {
      "L1-0001": { reps: 1, intervalDays: 1, lastReviewedAt: 1000, mistake: false },
      "L1-0002": { reps: 2, intervalDays: 4, lastReviewedAt: 5000, mistake: false },
    },
    daily: {
      "2026-11-29": { reviewed: 12, correct: 10, listened: 5 },
    },
    updatedAt: 5000,
  };

  const remote = {
    version: 1,
    settings: { accent: "uk", theme: "dark" },
    progress: {
      "L1-0001": { reps: 3, intervalDays: 12, lastReviewedAt: 9000, mistake: false }, // 雲端較新
      "L1-0002": { reps: 1, intervalDays: 1, lastReviewedAt: 2000, mistake: true },   // 本機較新
      "L1-0003": { reps: 1, intervalDays: 3, lastReviewedAt: 7000, mistake: false },  // 僅雲端有
    },
    daily: {
      "2026-11-29": { reviewed: 8, correct: 7, listened: 20 },
      "2026-11-28": { reviewed: 15, correct: 14, listened: 0 },
    },
    updatedAt: 9000,
  };

  const merged = mergeStates(local, remote);
  assert.equal(merged.progress["L1-0001"].reps, 3);
  assert.equal(merged.progress["L1-0002"].reps, 2);
  assert.equal(merged.progress["L1-0003"].reps, 1);
  assert.deepEqual(merged.daily["2026-11-29"], { reviewed: 12, correct: 10, listened: 20 });
  assert.deepEqual(merged.daily["2026-11-28"], { reviewed: 15, correct: 14, listened: 0 });
  assert.equal(merged.settings.accent, "uk");
});

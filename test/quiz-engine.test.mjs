import assert from "node:assert/strict";
import test from "node:test";
import { buildBlindChoices, buildContextChoices, hasMeaningOverlap, maskExampleSentence } from "../public/js/quiz-engine.js";

const SAMPLE_POOL = [
  { id: "L1-1", w: "record", h: "record", p: "v./n.", l: 1, zh: "記錄；唱片", ex: { en: "Please record the meeting carefully.", zh: "請仔細記錄這場會議。", match: "record" } },
  { id: "L1-2", w: "remember", h: "remember", p: "v.", l: 1, zh: "記得；記住" },
  { id: "L1-3", w: "return", h: "return", p: "v./n.", l: 1, zh: "返回；歸還" },
  { id: "L1-4", w: "note", h: "note", p: "v./n.", l: 1, zh: "記錄；筆記" }, // 與 target 同義，應被排除
  { id: "L1-5", w: "accept", h: "accept", p: "v.", l: 1, zh: "接受；同意" },
  { id: "L1-6", w: "apple", h: "apple", p: "n.", l: 1, zh: "蘋果" },
];

test("hasMeaningOverlap detects overlapping Chinese definitions", () => {
  assert.equal(hasMeaningOverlap("記錄；唱片", "記錄；筆記"), true);
  assert.equal(hasMeaningOverlap("記錄；唱片", "接受；同意"), false);
});

test("buildBlindChoices returns 4 distinct choices without synonymous distractors", () => {
  const choices = buildBlindChoices(SAMPLE_POOL[0], SAMPLE_POOL, 4, () => 0.3);
  assert.equal(choices.length, 4);
  assert.equal(choices.filter((c) => c.isCorrect).length, 1);
  // 同義詞 note (記錄；筆記) 不可作為干擾項出現
  assert.equal(choices.some((c) => c.id === "L1-4"), false);
});

test("maskExampleSentence accurately masks target surface form", () => {
  const res = maskExampleSentence(SAMPLE_POOL[0].ex);
  assert.ok(res);
  assert.equal(res.surface, "record");
  assert.equal(res.maskedEn, "Please ______ the meeting carefully.");
});

test("buildContextChoices prioritizes acoustically similar initial-letter distractors", () => {
  const choices = buildContextChoices(SAMPLE_POOL[0], SAMPLE_POOL, 4, () => 0.2);
  assert.equal(choices.length, 4);
  assert.equal(choices.filter((c) => c.isCorrect).length, 1);
  // 應包含 r 開頭的干擾項 remember 或 return
  const rWords = choices.filter((c) => !c.isCorrect && c.label.startsWith("r"));
  assert.ok(rWords.length >= 1);
});

import assert from "node:assert/strict";
import test from "node:test";
import { parseDebugQuery, resolveScreenInfo, SCREEN_CATALOG } from "../public/js/screen-code.js";

test("SCREEN_CATALOG has unique FL-* / FLM-* screen codes", () => {
  const codes = SCREEN_CATALOG.map((x) => x.code);
  assert.equal(new Set(codes).size, codes.length, "畫面編碼不可重複");
  assert.ok(codes.every((c) => /^FLM?-/.test(c)), "所有編碼須採 FL-* 或 FLM-* 前綴避免與五分墨主站撞碼");
  assert.ok(codes.length >= 20);
});

test("parseDebugQuery supports debug=1, screen=list, sc=0, and bare ?debug", () => {
  assert.deepEqual(parseDebugQuery("?debug=1"), { action: "on", key: "debug" });
  assert.deepEqual(parseDebugQuery("?debug"), { action: "on", key: "debug" });
  assert.deepEqual(parseDebugQuery("?screen=list"), { action: "list", key: "screen" });
  assert.deepEqual(parseDebugQuery("?debug=print"), { action: "print", key: "debug" });
  assert.deepEqual(parseDebugQuery("?sc=0"), { action: "off", key: "sc" });
  assert.deepEqual(parseDebugQuery("?openExternalBrowser=1"), { action: "none", key: null });
});

test("resolveScreenInfo resolves base views, sub-states, and modal overlays accurately", () => {
  const home = resolveScreenInfo({ tab: "home", audioTag: "MP3/US", syncTag: "D1" });
  assert.equal(home.codeText, "FL-HOME");
  assert.equal(home.copyText, "[FL-HOME] 今日首頁｜五分鐘總覽 (MP3/US · D1)");

  const blindReveal = resolveScreenInfo({ tab: "blind", quizState: "reveal" });
  assert.equal(blindReveal.codeText, "FL-BLIND-02");

  const ctxSummary = resolveScreenInfo({ tab: "context", quizState: "summary" });
  assert.equal(ctxSummary.codeText, "FL-CTX-03");

  const commuteActive = resolveScreenInfo({ tab: "commute", commutePlaying: true });
  assert.equal(commuteActive.codeText, "FL-COMM-02");

  const libModal = resolveScreenInfo({ tab: "library", libraryFilter: "mistakes", modalCode: "FLM-WORD", inAppBanner: true });
  assert.equal(libModal.codeText, "FL-LIB-02 / FLM-INAPP / FLM-WORD");

  const licenseModal = resolveScreenInfo({ tab: "home", modalCode: "FLM-LICENSE" });
  assert.equal(licenseModal.codeText, "FL-HOME / FLM-LICENSE");
});

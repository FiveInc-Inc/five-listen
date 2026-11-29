import assert from "node:assert/strict";
import test from "node:test";
import { buildAndroidIntentUrl, buildLineShareUrl, detectInAppBrowser } from "../public/js/browser-guard.js";

test("detectInAppBrowser identifies LINE Android/iOS WebView vs standard browsers", () => {
  const lineAndroid = detectInAppBrowser("Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120.0.0.0 Mobile Safari/537.36 Line/14.2.0");
  assert.deepEqual(lineAndroid, { isInApp: true, app: "line", isAndroid: true, isIOS: false });

  const lineIOS = detectInAppBrowser("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari Line/14.2.0");
  assert.deepEqual(lineIOS, { isInApp: true, app: "line", isAndroid: false, isIOS: true });

  const desktopChrome = detectInAppBrowser("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36");
  assert.equal(desktopChrome.isInApp, false);
});

test("buildLineShareUrl appends openExternalBrowser=1 and buildAndroidIntentUrl strips it", () => {
  const share = buildLineShareUrl("https://five-listen.fiveinc.studio/");
  assert.equal(share, "https://five-listen.fiveinc.studio/?openExternalBrowser=1");

  const intent = buildAndroidIntentUrl(share);
  assert.ok(intent.startsWith("intent://five-listen.fiveinc.studio/#Intent;scheme=https;"));
  assert.ok(intent.includes("S.browser_fallback_url=https%3A%2F%2Ffive-listen.fiveinc.studio%2F"));
});

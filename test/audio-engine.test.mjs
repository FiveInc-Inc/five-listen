import assert from "node:assert/strict";
import test from "node:test";
import { AudioEngine } from "../public/js/audio-engine.js";

test("AudioEngine avoids calling cancel() when idle and falls back to default voice on Safari voice error", async () => {
  let cancelCount = 0;
  const spoken = [];

  class FakeUtterance {
    constructor(text) {
      this.text = text;
      this.lang = "";
      this.voice = null;
      this.rate = 1;
      this.onstart = null;
      this.onend = null;
      this.onerror = null;
    }
  }

  const fakeSynth = {
    speaking: false,
    pending: false,
    getVoices: () => [
      { name: "Samantha", lang: "en-US", localService: true, default: true },
      { name: "Daniel", lang: "en-GB", localService: true, default: false },
    ],
    cancel() {
      cancelCount += 1;
    },
    resume() {},
    speak(utter) {
      spoken.push({ text: utter.text, voice: utter.voice ? utter.voice.name : null, lang: utter.lang });
      // 第一次指定 Samantha 時模擬 Safari 聲線失敗 -> 應自動退回 voice=null 重試並成功
      if (utter.voice) {
        queueMicrotask(() => utter.onerror?.({ error: "synthesis-failed" }));
      } else {
        queueMicrotask(() => {
          utter.onstart?.();
          utter.onend?.();
        });
      }
    },
    addEventListener() {},
  };

  const origWindow = globalThis.window;
  const origUtter = globalThis.SpeechSynthesisUtterance;
  globalThis.window = { speechSynthesis: fakeSynth };
  globalThis.SpeechSynthesisUtterance = FakeUtterance;

  try {
    const engine = new AudioEngine();
    engine.isSafari = true;
    const ok = await engine.speakWord({ id: "L1-0001", h: "apple", l: 1 });
    assert.equal(ok, true);
    assert.equal(cancelCount, 0, "閒置狀態不可呼叫 cancel() 以免觸發 Safari 靜音 bug");
    assert.equal(spoken.length, 2, "第一次聲線報錯應自動退回系統預設聲線重試");
    assert.equal(spoken[0].voice, "Samantha");
    assert.equal(spoken[1].voice, null);
    assert.equal(spoken[1].lang, "en-US");
  } finally {
    globalThis.window = origWindow;
    globalThis.SpeechSynthesisUtterance = origUtter;
  }
});

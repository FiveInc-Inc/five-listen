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

test("AudioEngine speakZh fast-skips silent mobile speechSynthesis instead of stalling 4.5s", async () => {
  class SilentUtterance {
    constructor(text) {
      this.text = text;
      this.lang = "";
      this.onstart = null;
      this.onend = null;
      this.onerror = null;
    }
  }

  const fakeSynth = {
    speaking: false,
    pending: false,
    getVoices: () => [],
    cancel() {},
    resume() {},
    speak() {
      // 模擬 iOS/Android 靜音黑洞：不觸發 onstart 也不觸發 onend
    },
    addEventListener() {},
  };

  const origWindow = globalThis.window;
  const origUtter = globalThis.SpeechSynthesisUtterance;
  globalThis.window = { speechSynthesis: fakeSynth };
  globalThis.SpeechSynthesisUtterance = SilentUtterance;

  try {
    const engine = new AudioEngine();
    const t0 = Date.now();
    const ok = await engine.speakZh("蘋果");
    const elapsed = Date.now() - t0;
    assert.equal(ok, false);
    assert.ok(elapsed < 1800, `speakZh 應在 800ms 左右快速略過，實際耗時 ${elapsed}ms`);
  } finally {
    globalThis.window = origWindow;
    globalThis.SpeechSynthesisUtterance = origUtter;
  }
});

test("AudioEngine prefetches MP3 into Blob cache and replays cached Blob cleanly", async () => {
  const fetched = [];
  const srcAssigns = [];
  let playCount = 0;

  class FakeAudio {
    constructor() {
      this._src = "";
      this.readyState = 4;
      this.currentTime = 0;
      this.defaultPlaybackRate = 1;
      this.playbackRate = 1;
      this.onended = null;
      this.onerror = null;
      this.onloadedmetadata = null;
    }
    get src() {
      return this._src;
    }
    set src(val) {
      this._src = val;
      srcAssigns.push(val);
    }
    pause() {}
    play() {
      playCount += 1;
      queueMicrotask(() => {
        this.onloadedmetadata?.();
        this.onended?.();
      });
      return Promise.resolve();
    }
  }

  const origFetch = globalThis.fetch;
  const origAudio = globalThis.Audio;
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;

  globalThis.fetch = async (url) => {
    fetched.push(url);
    return {
      ok: true,
      async blob() {
        return new Blob(["mp3"]);
      },
      async json() {
        return { available: { us: [1] }, baseUrl: "/audio" };
      },
    };
  };
  globalThis.Audio = FakeAudio;
  let blobIdx = 0;
  URL.createObjectURL = () => `blob:https://five-listen.test/mp3-${++blobIdx}`;
  URL.revokeObjectURL = () => {};

  try {
    const engine = new AudioEngine();
    engine.audioManifest = { available: { us: [1] }, baseUrl: "/audio" };
    const item = { id: "L1-0001", h: "apple", l: 1, ex: { en: "An apple a day.", zh: "一天一蘋果。" } };

    // 預載單字與例句
    engine.prefetchWord(item);
    await Promise.all(Array.from(engine._blobCache.values()).map((v) => v.promise));

    const mp3Fetches = fetched.filter((u) => u.endsWith(".mp3"));
    assert.deepEqual(mp3Fetches, ["/audio/us/L1-0001.mp3", "/audio/us/L1-0001_ex.mp3"]);

    // 連續播放兩次同一單字（如慢速精聽或定錨重播）
    const ok1 = await engine.speakWord(item, { rate: 1.0 });
    const ok2 = await engine.speakWord(item, { rate: 0.78 });
    assert.equal(ok1, true);
    assert.equal(ok2, true);
    assert.equal(playCount, 2);
    assert.equal(srcAssigns.length, 1, "第二次連續重播同一快取 Blob 應直接 currentTime=0，不重設 src");
    assert.ok(srcAssigns[0].startsWith("blob:"), "應使用預載好的 Blob URL 播放");
    assert.equal(engine.activeAudio.playbackRate, 0.78, "語速應正確套用至 0.78x");
    assert.equal(fetched.filter((u) => u.endsWith(".mp3")).length, 2, "不應重複下載同一 MP3");
  } finally {
    globalThis.fetch = origFetch;
    globalThis.Audio = origAudio;
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
  }
});

test("AudioEngine persists MP3 in Cache Storage and skips network fetch on repeat visits", async () => {
  const networkCalls = [];
  const diskStore = new Map();

  const fakeCache = {
    async match(url) {
      const hit = diskStore.get(url);
      return hit ? hit.clone() : undefined;
    },
    async put(url, res) {
      diskStore.set(url, res.clone());
    },
    async keys() {
      return Array.from(diskStore.keys());
    },
    async delete(key) {
      diskStore.delete(key);
    },
  };

  const origFetch = globalThis.fetch;
  const origCaches = globalThis.caches;
  const origCreateObjectURL = URL.createObjectURL;

  globalThis.caches = {
    async open(name) {
      assert.equal(name, "fivelisten-audio-v2");
      return fakeCache;
    },
  };
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes(".mp3")) {
      networkCalls.push({ url, cache: opts?.cache });
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 200,
        headers: { "Content-Type": "audio/mpeg", "Cache-Control": "public, max-age=31536000, immutable" },
      });
    }
    return new Response(
      JSON.stringify({ available: { us: [1] }, baseUrl: "/audio", version: "azure-v2" }),
      { status: 200 }
    );
  };
  let idx = 0;
  URL.createObjectURL = () => `blob:https://five-listen.test/disk-${++idx}`;

  try {
    // 第一次開啟頁面：下載一次並存入 fivelisten-audio-v2，並確認 manifest.version 自動附加 ?v=azure-v2
    const engine1 = new AudioEngine();
    engine1.audioManifest = { available: { us: [1] }, baseUrl: "/audio", version: "azure-v2" };
    assert.equal(engine1._audioUrl("us/L1-0001.mp3"), "/audio/us/L1-0001.mp3?v=azure-v2");
    const url1 = await engine1.prefetchUrl("/audio/us/L1-0001.mp3?v=azure-v2");
    assert.ok(url1.startsWith("blob:"));
    assert.equal(networkCalls.length, 1);
    assert.equal(networkCalls[0].cache, "force-cache");

    // 模擬重開 App（全新 AudioEngine 實例，RAM _blobCache 為空）：應直接命中本機 Cache Storage，0 次網路請求
    const engine2 = new AudioEngine();
    const url2 = await engine2.prefetchUrl("/audio/us/L1-0001.mp3?v=azure-v2");
    assert.ok(url2.startsWith("blob:"));
    assert.equal(networkCalls.length, 1, "重開 App 重播同一單字應讀取手機本機快取，不應再打 Cloudflare");
  } finally {
    globalThis.fetch = origFetch;
    globalThis.caches = origCaches;
    URL.createObjectURL = origCreateObjectURL;
  }
});


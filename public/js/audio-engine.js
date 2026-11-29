/**
 * 五分聽 FiveListen — 雙引擎語音播放層
 *
 * 優先順序：
 *   1. 若存在預錄高品質神經語音音檔（public/audio/manifest.json 標記可用級別），
 *      優先播放 MP3 音檔（自然真人感、支援手機鎖屏穩定播放）。
 *   2. 否則無縫切換至瀏覽器內建 Web Speech API（零延遲、離線即用、支援美音/英音與語速調整）。
 */

export class AudioEngine {
  constructor() {
    this.accent = "us";
    this.rate = 0.95;
    this.voices = [];
    this.audioManifest = { available: {} };
    this.activeAudio = null;
    this.speakSeq = 0;
    this.onStateChange = null;

    this._initVoices();
    this._loadManifest();
  }

  _initVoices() {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
    const refresh = () => {
      this.voices = window.speechSynthesis.getVoices() || [];
    };
    refresh();
    window.speechSynthesis.addEventListener?.("voiceschanged", refresh);
  }

  async _loadManifest() {
    try {
      const res = await fetch("audio/manifest.json", { cache: "no-store" });
      if (res.ok) {
        this.audioManifest = await res.json();
      }
    } catch {
      // 尚未生成預錄音檔屬正常情況，預設使用 Web Speech API
    }
  }

  setConfig({ accent, rate }) {
    if (accent) this.accent = accent;
    if (typeof rate === "number") this.rate = rate;
  }

  isSupported() {
    return typeof window !== "undefined" && ("speechSynthesis" in window || typeof Audio !== "undefined");
  }

  hasPrebuiltAudio(level, accent = this.accent) {
    const list = this.audioManifest?.available?.[accent];
    return Array.isArray(list) && list.includes(level);
  }

  getEngineLabel(level) {
    if (this.hasPrebuiltAudio(level)) {
      return `自然語音 (${this.accent === "uk" ? "英音" : "美音"})`;
    }
    return `系統語音 (${this.accent === "uk" ? "英音" : "美音"})`;
  }

  stop() {
    this.speakSeq += 1;
    if (this.activeAudio) {
      try {
        this.activeAudio.pause();
        this.activeAudio.src = "";
      } catch {
        // ignore
      }
      this.activeAudio = null;
    }
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // ignore
      }
    }
    this.onStateChange?.(false);
  }

  _pickVoice(langCode) {
    if (!this.voices.length && typeof window !== "undefined" && "speechSynthesis" in window) {
      this.voices = window.speechSynthesis.getVoices() || [];
    }
    const lower = langCode.toLowerCase();
    // 優先挑選高品質系統神經／自然聲線（Google / Samantha / Daniel / Natural / Enhanced）
    const matches = this.voices.filter((v) => v.lang && v.lang.toLowerCase().startsWith(lower));
    const preferred =
      matches.find((v) => /natural|neural|google|samantha|daniel|aria|sonia|enhanced|premium/i.test(v.name)) ||
      matches[0];
    if (preferred) return preferred;

    const prefix = lower.split("-")[0];
    return this.voices.find((v) => v.lang && v.lang.toLowerCase().startsWith(prefix)) || null;
  }

  _playAudioFile(url, rate, seq) {
    return new Promise((resolve, reject) => {
      const audio = new Audio(url);
      audio.playbackRate = rate;
      this.activeAudio = audio;
      this.onStateChange?.(true);

      const cleanup = () => {
        if (this.activeAudio === audio) this.activeAudio = null;
        this.onStateChange?.(false);
      };

      audio.onended = () => {
        cleanup();
        resolve(this.speakSeq === seq);
      };
      audio.onerror = () => {
        cleanup();
        reject(new Error("audio_file_unavailable"));
      };
      audio.play().catch((err) => {
        cleanup();
        reject(err);
      });
    });
  }

  speakText(text, { lang, rate = this.rate } = {}) {
    const seq = ++this.speakSeq;
    const targetLang = lang || (this.accent === "uk" ? "en-GB" : "en-US");

    if (this.activeAudio) {
      try {
        this.activeAudio.pause();
      } catch {
        // ignore
      }
      this.activeAudio = null;
    }

    if (typeof window === "undefined" || !("speechSynthesis" in window)) {
      return Promise.resolve(false);
    }

    return new Promise((resolve) => {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // ignore
      }

      const utter = new SpeechSynthesisUtterance(text);
      utter.lang = targetLang;
      utter.rate = rate;
      const voice = this._pickVoice(targetLang);
      if (voice) utter.voice = voice;

      this.onStateChange?.(true);
      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        this.onStateChange?.(false);
        resolve(ok && this.speakSeq === seq);
      };

      utter.onend = () => finish(true);
      utter.onerror = () => finish(false);

      // 安全逾時防護（避免部分行動瀏覽器 onend 未觸發造成通勤連播卡死）
      const guardMs = Math.max(4500, Math.min(18000, text.length * 180));
      setTimeout(() => finish(true), guardMs);

      window.speechSynthesis.speak(utter);
    });
  }

  /** 播放單字（自動優先預錄神經音檔，失敗則無縫改用 Web Speech API） */
  async speakWord(wordItem, { rate = this.rate } = {}) {
    if (!wordItem) return false;
    const seq = ++this.speakSeq;
    if (this.hasPrebuiltAudio(wordItem.l)) {
      try {
        return await this._playAudioFile(`audio/${this.accent}/${wordItem.id}.mp3`, rate, seq);
      } catch {
        // fallback below
      }
    }
    return this.speakText(wordItem.h, { rate });
  }

  /** 播放自然例句 */
  async speakExample(wordItem, { rate = this.rate } = {}) {
    if (!wordItem || !wordItem.ex || !wordItem.ex.en) return false;
    const seq = ++this.speakSeq;
    if (this.hasPrebuiltAudio(wordItem.l)) {
      try {
        return await this._playAudioFile(`audio/${this.accent}/${wordItem.id}_ex.mp3`, rate, seq);
      } catch {
        // fallback below
      }
    }
    return this.speakText(wordItem.ex.en, { rate });
  }

  /** 播放中文提示（用於通勤磨耳朵模式） */
  async speakZh(zhText, { rate = 1.05 } = {}) {
    if (!zhText) return false;
    return this.speakText(zhText, { lang: "zh-TW", rate });
  }
}

export function waitMs(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(false);
    const timer = setTimeout(() => resolve(true), ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve(false);
      },
      { once: true }
    );
  });
}

/**
 * 五分聽 FiveListen — 雙引擎語音播放層（含 Safari / iOS 完整相容修復）
 *
 * 優先順序：
 *   1. 若存在預錄高品質神經語音音檔（public/audio/manifest.json 標記可用級別），
 *      優先播放 MP3 音檔（自然真人感、支援手機鎖屏穩定播放）。
 *   2. 否則無縫切換至瀏覽器內建 Web Speech API（離線即用、支援美音/英音與語速調整）。
 *
 * Safari / iOS 關鍵相容處理：
 *   - 同步呼叫 speechSynthesis.speak（避免多餘 async/await 切斷 user gesture）
 *   - 保留 utterance 強參考避免 Safari GC 提前回收
 *   - 僅在實際 speaking/pending 時才 cancel()，避免 Safari cancel+speak 靜音 bug
 *   - 優先選取 localService 穩定聲線；若 700ms 內未觸發 onstart，自動退回系統預設聲線重試
 */

function detectSafari() {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  return /Safari/i.test(ua) && !/Chrome|Chromium|CriOS|Edg|FxiOS|OPR|Android/i.test(ua);
}

function detectIOS() {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  return /iPhone|iPad|iPod/i.test(ua) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1);
}

export class AudioEngine {
  constructor() {
    this.accent = "us";
    this.rate = 0.95;
    this.voices = [];
    this.audioManifest = { available: {}, baseUrl: "" };
    this.activeAudio = null;
    this._activeUtterance = null;
    this._unlocked = false;
    this._safeDefaultVoiceMode = false;
    this._silentHintShown = false;
    this.isSafari = detectSafari();
    this.isIOS = detectIOS();
    this.speakSeq = 0;
    this.onStateChange = null;
    this.onSilentHint = null;

    this._initVoices();
    this._loadManifest();
  }

  _initVoices() {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
    const refresh = () => {
      try {
        this.voices = window.speechSynthesis.getVoices() || [];
      } catch {
        this.voices = [];
      }
    };
    refresh();
    window.speechSynthesis.addEventListener?.("voiceschanged", refresh);
    if (this.isSafari) {
      setTimeout(refresh, 300);
      setTimeout(refresh, 1200);
    }
  }

  async _loadManifest() {
    try {
      const res = await fetch("audio/manifest.json", { cache: "no-store" });
      if (res.ok) {
        const data = await res.json();
        this.audioManifest = { available: {}, baseUrl: "", ...data };
        if (data.remoteManifestUrl) {
          try {
            const remoteRes = await fetch(data.remoteManifestUrl, { cache: "no-cache" });
            if (remoteRes.ok) {
              const remoteData = await remoteRes.json();
              this.audioManifest = {
                ...this.audioManifest,
                ...remoteData,
                baseUrl: remoteData.baseUrl || this.audioManifest.baseUrl,
              };
            }
          } catch {
            // R2 尚未上傳音檔前保持靜默，退回系統語音
          }
        }
        this.onManifestLoaded?.(this.audioManifest);
      }
    } catch {
      // 尚未生成預錄音檔屬正常情況，預設使用 Web Speech API
    }
  }

  _audioUrl(relPath) {
    const base = (this.audioManifest?.baseUrl || "").replace(/\/+$/, "");
    return base ? `${base}/${relPath}` : `audio/${relPath}`;
  }

  setConfig({ accent, rate }) {
    if (accent) this.accent = accent;
    if (typeof rate === "number") this.rate = rate;
  }

  isSupported() {
    return typeof window !== "undefined" && ("speechSynthesis" in window || typeof Audio !== "undefined");
  }

  /** 在使用者點擊當下同步喚醒 iOS / macOS Safari 語音引擎（不額外塞入空白句避免與真實播音競態） */
  unlock() {
    if (this._unlocked) return;
    this._unlocked = true;
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
    try {
      window.speechSynthesis.resume?.();
    } catch {
      // ignore
    }
  }

  hasPrebuiltAudio(level, accent = this.accent) {
    const list = this.audioManifest?.available?.[accent];
    return Array.isArray(list) && list.includes(level);
  }

  getEngineLabel(level) {
    if (this.hasPrebuiltAudio(level)) {
      return `自然語音 MP3 (${this.accent === "uk" ? "英音" : "美音"})`;
    }
    return `系統語音 (${this.accent === "uk" ? "英音" : "美音"})`;
  }

  stop() {
    this.speakSeq += 1;
    if (this.activeAudio) {
      try {
        this.activeAudio.onended = null;
        this.activeAudio.onerror = null;
        this.activeAudio.pause();
      } catch {
        // ignore
      }
    }
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      try {
        const synth = window.speechSynthesis;
        if (synth.speaking || synth.pending) {
          synth.cancel();
        }
      } catch {
        // ignore
      }
    }
    this._activeUtterance = null;
    this.onStateChange?.(false);
  }

  _getSharedAudio() {
    if (!this.activeAudio && typeof Audio !== "undefined") {
      const el = new Audio();
      el.preload = "auto";
      el.playsInline = true;
      this.activeAudio = el;
    }
    return this.activeAudio;
  }

  _pickVoice(langCode) {
    // iOS 上不強制指定 voice 物件（只靠 utter.lang），避免選到未下載聲線導致第一次同步手勢靜音失敗
    if (this._safeDefaultVoiceMode || this.isIOS) return null;
    if (!this.voices.length && typeof window !== "undefined" && "speechSynthesis" in window) {
      try {
        this.voices = window.speechSynthesis.getVoices() || [];
      } catch {
        this.voices = [];
      }
    }
    if (!this.voices.length) return null;

    const lower = langCode.toLowerCase();
    const matches = this.voices.filter((v) => {
      const vl = (v.lang || "").replace("_", "-").toLowerCase();
      return vl === lower || vl.startsWith(lower + "-");
    });

    if (this.isSafari) {
      const localMatches = matches.filter((v) => v.localService !== false);
      const pool = localMatches.length ? localMatches : matches;
      const applePreferred =
        pool.find((v) => /\b(samantha|daniel|alex|karen|moira|tessa|serena|martha|aaron|nicky)\b/i.test(v.name)) ||
        pool.find((v) => v.default) ||
        pool[0];
      return applePreferred || null;
    }

    const preferred =
      matches.find((v) => /natural|neural|google|samantha|daniel|aria|sonia|enhanced|premium/i.test(v.name)) ||
      matches.find((v) => v.default) ||
      matches[0];
    if (preferred) return preferred;

    const prefix = lower.split("-")[0];
    return (
      this.voices.find((v) => (v.lang || "").replace("_", "-").toLowerCase().startsWith(prefix)) ||
      null
    );
  }

  _playAudioFile(url, rate, seq) {
    return new Promise((resolve, reject) => {
      const audio = this._getSharedAudio();
      if (!audio) return reject(new Error("audio_unsupported"));

      try {
        audio.onended = null;
        audio.onerror = null;
        audio.pause();
      } catch {
        // ignore
      }

      audio.src = url;
      audio.playbackRate = Math.max(0.5, Math.min(2.0, rate));
      this.onStateChange?.(true);

      let settled = false;
      const cleanup = () => {
        audio.onended = null;
        audio.onerror = null;
        this.onStateChange?.(false);
      };

      audio.onended = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(this.speakSeq === seq);
      };
      audio.onerror = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error("audio_file_unavailable"));
      };

      const playPromise = audio.play();
      if (playPromise && typeof playPromise.catch === "function") {
        playPromise.catch((err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        });
      }
    });
  }

  speakText(text, { lang, rate = this.rate, _isRetry = false } = {}) {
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

    const synth = window.speechSynthesis;

    return new Promise((resolve) => {
      const doSpeak = () => {
        if (this.speakSeq !== seq) return resolve(false);

        const utter = new SpeechSynthesisUtterance(text);
        utter.lang = targetLang;
        utter.rate = Math.max(0.5, Math.min(2.0, rate));
        utter.pitch = 1;
        utter.volume = 1;

        const voice = _isRetry ? null : this._pickVoice(targetLang);
        if (voice) {
          utter.voice = voice;
        }

        // 保留強參考防止 Safari GC 回收
        this._activeUtterance = utter;
        this.onStateChange?.(true);

        let started = false;
        let settled = false;
        let startWatch = null;
        let guardTimer = null;

        const finish = (ok) => {
          if (settled) return;
          settled = true;
          clearTimeout(startWatch);
          clearTimeout(guardTimer);
          if (this._activeUtterance === utter) this._activeUtterance = null;
          this.onStateChange?.(false);
          resolve(ok && this.speakSeq === seq);
        };

        utter.onstart = () => {
          started = true;
          clearTimeout(startWatch);
        };
        utter.onend = () => finish(true);
        utter.onerror = (ev) => {
          // 若指定 voice 出錯（常見於 Safari 未下載的聲線），退回系統預設聲線重試一次
          if (!_isRetry && voice && ev?.error !== "canceled" && ev?.error !== "interrupted") {
            this._safeDefaultVoiceMode = true;
            settled = true;
            clearTimeout(startWatch);
            clearTimeout(guardTimer);
            this.speakText(text, { lang: targetLang, rate, _isRetry: true }).then(resolve);
            return;
          }
          finish(false);
        };

        // Safari 無聲偵測救援：若 750ms 還沒觸發 onstart
        startWatch = setTimeout(() => {
          if (started || settled || this.speakSeq !== seq) return;
          if (!_isRetry && voice) {
            this._safeDefaultVoiceMode = true;
            try {
              if (synth.speaking || synth.pending) synth.cancel();
            } catch {
              // ignore
            }
            settled = true;
            clearTimeout(guardTimer);
            this.speakText(text, { lang: targetLang, rate, _isRetry: true }).then(resolve);
            return;
          }
          if (this.isSafari && !this._silentHintShown) {
            this._silentHintShown = true;
            this.onSilentHint?.("Safari 尚未播放語音：請先點一下聲波按鈕、確認裝置未靜音，或在系統設定確認已啟用英文語音。");
          }
        }, 750);

        const guardMs = Math.max(4500, Math.min(18000, text.length * 190));
        guardTimer = setTimeout(() => finish(true), guardMs);

        try {
          synth.resume?.();
          synth.speak(utter);
        } catch {
          finish(false);
        }
      };

      // 關鍵：只在真的正在播放或排隊中才呼叫 cancel()；在 Safari 若剛 cancel 則讓出 40ms 避免新 utterance 被一起取消
      try {
        if (synth.speaking || synth.pending) {
          synth.cancel();
          if (this.isSafari) {
            setTimeout(doSpeak, 40);
            return;
          }
        }
      } catch {
        // ignore
      }

      // 同步呼叫，完整保留 Safari 的 user gesture！
      doSpeak();
    });
  }

  /** 播放單字（保持同步呼叫以符合 Safari user gesture 限制） */
  speakWord(wordItem, { rate = this.rate } = {}) {
    if (!wordItem) return Promise.resolve(false);
    if (this.hasPrebuiltAudio(wordItem.l)) {
      const seq = ++this.speakSeq;
      return this._playAudioFile(this._audioUrl(`${this.accent}/${wordItem.id}.mp3`), rate, seq).catch(() =>
        this.speakText(wordItem.h, { rate })
      );
    }
    return this.speakText(wordItem.h, { rate });
  }

  /** 播放自然例句（保持同步呼叫以符合 Safari user gesture 限制） */
  speakExample(wordItem, { rate = this.rate } = {}) {
    if (!wordItem || !wordItem.ex || !wordItem.ex.en) return Promise.resolve(false);
    if (this.hasPrebuiltAudio(wordItem.l)) {
      const seq = ++this.speakSeq;
      return this._playAudioFile(this._audioUrl(`${this.accent}/${wordItem.id}_ex.mp3`), rate, seq).catch(() =>
        this.speakText(wordItem.ex.en, { rate })
      );
    }
    return this.speakText(wordItem.ex.en, { rate });
  }

  /** 播放中文提示（用於通勤磨耳朵模式） */
  speakZh(zhText, { rate = 1.05 } = {}) {
    if (!zhText) return Promise.resolve(false);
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

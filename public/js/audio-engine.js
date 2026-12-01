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
    this._blobCache = new Map(); // url -> { blobUrl, promise }
    this._activeStallTimer = null;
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
      const res = await fetch("audio/manifest.json?v=2");
      if (res.ok) {
        const data = await res.json();
        this.audioManifest = { available: {}, baseUrl: "", ...data };
        if (data.remoteManifestUrl) {
          try {
            const remoteRes = await fetch(data.remoteManifestUrl);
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
    const path = base ? `${base}/${relPath}` : `audio/${relPath}`;
    const ver = typeof this.audioManifest?.version === "string" ? this.audioManifest.version.trim() : "";
    return ver ? `${path}?v=${encodeURIComponent(ver)}` : path;
  }

  async _fetchAudioBlobWithDiskCache(url) {
    const AUDIO_CACHE = "fivelisten-audio-v2";
    let diskCache = null;

    // 1. 優先讀取裝置本機持久 Cache Storage（重開 App / 隔天複習也不會打 Cloudflare）
    if (typeof caches !== "undefined" && typeof caches.open === "function") {
      try {
        diskCache = await caches.open(AUDIO_CACHE);
        const hit = await diskCache.match(url);
        if (hit && hit.ok) {
          return await hit.blob();
        }
      } catch {
        diskCache = null;
      }
    }

    // 2. 走瀏覽器 HTTP Disk Cache (max-age=31536000, immutable) -> 未命中才向網路下載一次
    const res = await fetch(url, { cache: "force-cache" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    // 3. 背景寫入本機持久 Cache Storage（保留上限 600 個 MP3，約 8-10 MB）
    if (diskCache && typeof res.clone === "function") {
      try {
        await diskCache.put(url, res.clone());
        if (typeof diskCache.keys === "function") {
          const keys = await diskCache.keys();
          if (keys.length > 600) {
            const excess = keys.slice(0, keys.length - 550);
            await Promise.all(excess.map((k) => diskCache.delete(k)));
          }
        }
      } catch {
        // 無痕模式或配額滿時靜默略過
      }
    }
    return await res.blob();
  }

  /** 預載 MP3 至記憶體 Blob 與裝置本機快取（通勤連播消除網路等待與重複請求） */
  prefetchUrl(url) {
    if (typeof fetch !== "function" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
      return Promise.resolve(url);
    }
    const hit = this._blobCache.get(url);
    if (hit) {
      // 維持 LRU 順序
      this._blobCache.delete(url);
      this._blobCache.set(url, hit);
      return hit.blobUrl ? Promise.resolve(hit.blobUrl) : hit.promise;
    }

    const entry = { blobUrl: null, promise: null };
    entry.promise = this._fetchAudioBlobWithDiskCache(url)
      .then((blob) => {
        const blobUrl = URL.createObjectURL(blob);
        entry.blobUrl = blobUrl;
        // LRU 上限 36 個 MP3，避免長時間通勤佔過多記憶體
        while (this._blobCache.size > 36) {
          const oldestKey = this._blobCache.keys().next().value;
          const oldest = this._blobCache.get(oldestKey);
          this._blobCache.delete(oldestKey);
          if (oldest?.blobUrl) {
            try {
              URL.revokeObjectURL(oldest.blobUrl);
            } catch {
              // ignore
            }
          }
        }
        return blobUrl;
      })
      .catch(() => {
        this._blobCache.delete(url);
        return url;
      });

    this._blobCache.set(url, entry);
    return entry.promise;
  }

  /** 背景預載單字與例句 MP3 */
  prefetchWord(wordItem) {
    if (!wordItem || !this.hasPrebuiltAudio(wordItem.l)) return;
    this.prefetchUrl(this._audioUrl(`${this.accent}/${wordItem.id}.mp3`));
    if (wordItem.ex && wordItem.ex.en) {
      this.prefetchUrl(this._audioUrl(`${this.accent}/${wordItem.id}_ex.mp3`));
    }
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
    clearTimeout(this._activeStallTimer);
    this._activeStallTimer = null;
    if (this.activeAudio) {
      try {
        this.activeAudio.onended = null;
        this.activeAudio.onerror = null;
        this.activeAudio.onloadedmetadata = null;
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
    const clampedRate = Math.max(0.5, Math.min(2.0, rate));
    const cached = this._blobCache.get(url);
    const playUrl = cached?.blobUrl || url;
    // 若尚未預載，同時背景快取起來供下次重播（如通勤第 ⑤ 步）零延遲使用
    if (!cached) {
      this.prefetchUrl(url);
    }

    return new Promise((resolve, reject) => {
      const audio = this._getSharedAudio();
      if (!audio) return reject(new Error("audio_unsupported"));

      clearTimeout(this._activeStallTimer);
      this._activeStallTimer = null;

      try {
        audio.onended = null;
        audio.onerror = null;
        audio.onloadedmetadata = null;
        audio.pause();
      } catch {
        // ignore
      }

      audio.defaultPlaybackRate = clampedRate;
      if (playUrl.startsWith("blob:") && audio.src === playUrl && audio.readyState >= 2) {
        // 連續重播同一個已快取 Blob MP3（如慢速精聽或定錨重播）直接歸零，免重新解碼
        try {
          audio.currentTime = 0;
        } catch {
          audio.src = playUrl;
        }
      } else {
        audio.src = playUrl;
      }
      audio.playbackRate = clampedRate;
      audio.onloadedmetadata = () => {
        audio.playbackRate = clampedRate;
      };
      this.onStateChange?.(true);

      let settled = false;
      const cleanup = () => {
        clearTimeout(this._activeStallTimer);
        this._activeStallTimer = null;
        audio.onended = null;
        audio.onerror = null;
        audio.onloadedmetadata = null;
        this.onStateChange?.(false);
      };

      // 行動網路斷線／背景凍結防卡死保護（最長 20 秒）
      this._activeStallTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          audio.pause();
        } catch {
          // ignore
        }
        cleanup();
        resolve(false);
      }, 20000);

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
        playPromise
          .then(() => {
            audio.playbackRate = clampedRate;
          })
          .catch((err) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(err);
          });
      }
    });
  }

  speakText(text, { lang, rate = this.rate, _isRetry = false, fastSkipSilent = false } = {}) {
    const seq = ++this.speakSeq;
    const targetLang = lang || (this.accent === "uk" ? "en-GB" : "en-US");

    if (this.activeAudio) {
      try {
        this.activeAudio.pause();
      } catch {
        // ignore
      }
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
          if (!_isRetry && voice && ev?.error !== "canceled" && ev?.error !== "interrupted") {
            this._safeDefaultVoiceMode = true;
            settled = true;
            clearTimeout(startWatch);
            clearTimeout(guardTimer);
            this.speakText(text, { lang: targetLang, rate, _isRetry: true, fastSkipSilent }).then(resolve);
            return;
          }
          finish(false);
        };

        // 若為通勤中文提示 (fastSkipSilent)：800ms 內未開講直接跳過，絕不空等 4.5 秒卡住連播
        startWatch = setTimeout(() => {
          if (started || settled || this.speakSeq !== seq) return;
          if (fastSkipSilent) {
            try {
              if (synth.speaking || synth.pending) synth.cancel();
            } catch {
              // ignore
            }
            finish(false);
            return;
          }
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
        }, fastSkipSilent ? 800 : 750);

        const guardMs = Math.max(4500, Math.min(18000, text.length * 190));
        guardTimer = setTimeout(() => finish(true), guardMs);

        try {
          synth.resume?.();
          synth.speak(utter);
        } catch {
          finish(false);
        }
      };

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

  /** 播放中文提示（用於通勤英中對照模式；手機無聲時 800ms 自動略過不卡頓） */
  speakZh(zhText, { rate = 1.05 } = {}) {
    if (!zhText) return Promise.resolve(false);
    return this.speakText(zhText, { lang: "zh-TW", rate, fastSkipSilent: true });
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

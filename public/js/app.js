/**
 * 五分聽 FiveListen — 前端主應用程式控制器
 */

import { AudioEngine, waitMs } from "./audio-engine.js";
import { buildAndroidIntentUrl, buildLineShareUrl, detectInAppBrowser } from "./browser-guard.js";
import { DataStore } from "./data-store.js";
import { buildBlindChoices, buildContextChoices, maskExampleSentence, shuffle } from "./quiz-engine.js";
import { buildSessionQueue, computeStats, getMasteryState, reviewCard } from "./srs.js";
import {
  computeStreak,
  createEmptyState,
  exportBackupJson,
  loadState,
  parseBackupJson,
  recordDailyActivity,
  saveState,
  todayDateKey,
} from "./storage.js";
import { getSavedSyncCode, setSavedSyncCode, syncWithCloud } from "./sync-client.js";
import { generateSyncCode, normalizeSyncCode } from "./sync-logic.js";
import { initScreenCodeDebugger } from "./screen-code.js";
import { StatsCollector } from "./stats-client.js";

const $ = (id) => document.getElementById(id);

const THEMES = [
  { key: "paper", label: "宣紙" },
  { key: "dark", label: "夜間" },
  { key: "eink", label: "電子紙" },
];

const RATES = [0.75, 0.95, 1.0, 1.15];

const SCOPE_LABELS = {
  l14: "英聽核心 L1–L4",
  all: "全部 6 級",
  1: "Level 1",
  2: "Level 2",
  3: "Level 3",
  4: "Level 4",
  5: "Level 5",
  6: "Level 6",
  stress: "重音動名 v./n.",
  mistakes: "錯題本",
};

const store = new DataStore();
const audio = new AudioEngine();
const statsClient = new StatsCollector();
let state = loadState();
let activeTab = "home";
let activeModalCode = null;
let screenDebug = null;
const trendsState = {
  tab: "hot", // 'hot' | 'hard'
  data: null,
  lastFetchedAt: 0,
};

// 目前進行中的練習 session
const quiz = {
  mode: null, // 'blind' | 'context'
  viewState: "idle", // 'idle' | 'question' | 'reveal' | 'summary' | 'empty'
  queue: [],
  pool: [],
  idx: 0,
  answered: false,
  replays: 0,
  usedClue: false,
  correctCount: 0,
  missedWords: [],
  choices: [],
};

// 通勤磨耳朵狀態
const commute = {
  playing: false,
  list: [],
  idx: 0,
  abortCtrl: null,
  stopAt: 0,
  timerHandle: null,
};

// 詞庫狀態
const library = {
  loaded: false,
  allWords: [],
  filter: "all",
  query: "",
  limit: 60,
};

let toastTimer = null;
function showToast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 2600);
}

function escapeHtml(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function applyHeaderSettings() {
  const { accent, rate, theme } = state.settings;
  document.documentElement.setAttribute("data-theme", theme);
  audio.setConfig({ accent, rate });

  $("btn-accent").textContent = accent === "uk" ? "英音 UK" : "美音 US";
  $("btn-rate").textContent = `${rate}x`;
  const themeObj = THEMES.find((t) => t.key === theme) || THEMES[0];
  $("btn-theme").textContent = themeObj.label;

  const badge = $("audio-engine-badge");
  if (badge) badge.textContent = audio.getEngineLabel(1);
  screenDebug?.update();
}

/* ==================== 頁內彈窗（不用原生 confirm/alert） ==================== */
function openModal(title, bodyHtml, modalCode = "FLM-DIALOG") {
  $("modal-title").textContent = title;
  $("modal-body").innerHTML = bodyHtml;
  const el = $("modal-backdrop");
  el.dataset.screenModal = modalCode;
  el.classList.add("open");
  activeModalCode = modalCode;
  screenDebug?.update();
}

function closeModal() {
  const el = $("modal-backdrop");
  el.classList.remove("open");
  delete el.dataset.screenModal;
  activeModalCode = null;
  screenDebug?.update();
}

function openConfirmModal({ title, message, confirmLabel = "確認", danger = false, modalCode = "FLM-DIALOG", onConfirm }) {
  openModal(
    title,
    `
      <p style="margin: 0 0 16px; color: var(--ink-secondary);">${escapeHtml(message)}</p>
      <div style="display:flex; gap:10px; justify-content:flex-end;">
        <button id="modal-cancel-btn" class="btn btn-sm" type="button">取消</button>
        <button id="modal-ok-btn" class="btn btn-sm ${danger ? "btn-danger" : "btn-primary"}" type="button">${escapeHtml(confirmLabel)}</button>
      </div>
    `,
    modalCode
  );
  $("modal-cancel-btn").onclick = closeModal;
  $("modal-ok-btn").onclick = () => {
    closeModal();
    onConfirm();
  };
}

function openWordDetail(wordItem) {
  const card = state.progress[wordItem.id];
  const mastery = getMasteryState(card);
  const formsText = wordItem.f && wordItem.f.length > 1 ? wordItem.f.join(" · ") : "";
  const isMistake = Boolean(card && card.mistake);

  openModal(
    `${wordItem.w}（Level ${wordItem.l}）`,
    `
      <div class="reveal-word-row">
        <span class="reveal-word">${escapeHtml(wordItem.w)}</span>
        ${wordItem.ipa ? `<span class="reveal-ipa">/${escapeHtml(wordItem.ipa)}/</span>` : ""}
        <span class="reveal-pos">${escapeHtml(wordItem.p)}</span>
      </div>
      ${formsText ? `<p class="section-meta" style="margin:6px 0 0;">衍生／變體：${escapeHtml(formsText)}</p>` : ""}
      <p class="reveal-zh">${escapeHtml(wordItem.zh)}</p>
      ${wordItem.zhFull && wordItem.zhFull !== wordItem.zh ? `<p class="reveal-zh-full">${escapeHtml(wordItem.zhFull)}</p>` : ""}
      ${wordItem.ss ? `<div class="stress-tip">⚠ 重音換位常考字：當名詞通常重音在前、當動詞重音在後，建議搭配例句辨聽。</div>` : ""}
      ${
        wordItem.ex
          ? `<div class="example-box">
               <p class="example-en">${escapeHtml(wordItem.ex.en)}</p>
               <p class="example-zh">${escapeHtml(wordItem.ex.zh)}</p>
             </div>`
          : ""
      }
      <div style="display:flex; gap:8px; flex-wrap:wrap; margin-top:14px;">
        <button id="md-play-word" class="btn btn-sm btn-primary" type="button">🔊 唸單字</button>
        ${wordItem.ex ? `<button id="md-play-ex" class="btn btn-sm" type="button">💬 唸例句</button>` : ""}
        <button id="md-toggle-mistake" class="btn btn-sm ${isMistake ? "btn-warm" : ""}" type="button">
          ${isMistake ? "移出錯題本" : "加入錯題本"}
        </button>
      </div>
      <p class="section-meta" style="margin-top:12px;">
        目前狀態：${masteryLabel(mastery)}${card && card.reps ? ` · 已複習 ${card.reps} 次 · 下次間隔 ${card.intervalDays} 天` : ""}
      </p>
    `,
    "FLM-WORD"
  );

  $("md-play-word").onclick = () => audio.speakWord(wordItem);
  const exBtn = $("md-play-ex");
  if (exBtn) exBtn.onclick = () => audio.speakExample(wordItem);
  $("md-toggle-mistake").onclick = () => {
    const prev = state.progress[wordItem.id];
    if (prev && prev.mistake) {
      state.progress[wordItem.id] = { ...prev, mistake: false };
      showToast(`已將 ${wordItem.h} 移出錯題本`);
    } else {
      state.progress[wordItem.id] = reviewCard(prev, 1);
      showToast(`已將 ${wordItem.h} 加入錯題本`);
    }
    saveState(state);
    refreshHome();
    if (activeTab === "library") renderLibraryList();
    openWordDetail(wordItem);
  };
}

function masteryLabel(st) {
  if (st === "mastered") return "已精熟";
  if (st === "mistake") return "錯題待練";
  if (st === "learning") return "學習中";
  return "尚未練習";
}

function syncViewportLock() {
  if (typeof document === "undefined") return;
  const shouldLock =
    (activeTab === "blind" || activeTab === "context") &&
    (quiz.viewState === "question" || quiz.viewState === "reveal");
  document.body.classList.toggle("quiz-viewport-lock", shouldLock);
  if (shouldLock && typeof window !== "undefined") {
    window.scrollTo(0, 0);
  }
}

/* ==================== 頁面切換 ==================== */
function switchTab(tabName) {
  if (activeTab === "commute" && tabName !== "commute" && commute.playing) {
    stopCommute();
  }
  if (tabName !== "blind" && tabName !== "context") {
    audio.stop();
  }
  activeTab = tabName;

  document.querySelectorAll(".view-panel").forEach((p) => p.classList.remove("active"));
  document.querySelectorAll(".nav-item").forEach((n) => n.classList.remove("active"));

  const panel = $(`view-${tabName}`);
  if (panel) panel.classList.add("active");
  const navBtn = document.querySelector(`.nav-item[data-tab="${tabName}"]`);
  if (navBtn) navBtn.classList.add("active");

  if (tabName === "home") {
    statsClient.flush();
    refreshHome();
  } else if (tabName === "blind" && quiz.mode !== "blind") {
    startQuiz("blind");
  } else if (tabName === "context" && quiz.mode !== "context") {
    startQuiz("context");
  } else if (tabName === "commute") {
    prepareCommutePreview();
  } else if (tabName === "library") {
    ensureLibraryLoaded();
  }
  syncViewportLock();
  screenDebug?.update();
}

/* ==================== 1. 首頁：今日五分鐘 ==================== */
async function refreshHome() {
  const meta = await store.loadMeta();
  const scope = state.settings.selectedScope || "l14";

  // 同步範圍 chips 狀態
  document.querySelectorAll("#home-scope-strip .chip").forEach((c) => {
    c.classList.toggle("active", c.dataset.scope === scope);
  });

  // 載入全部詞條以便計算六級精熟進度與跨級錯題（總量約 2 MB，SW 快取後毫秒載入）
  const allWords = await store.loadAll();
  const scopedWords = filterWordsByScope(allWords, scope);
  const stats = computeStats(scopedWords, state.progress);
  const totalStats = computeStats(allWords, state.progress);

  const streak = computeStreak(state.daily);
  const todayAct = state.daily[todayDateKey()] || { reviewed: 0, correct: 0, listened: 0 };
  const goal = state.settings.dailyGoal || 20;
  const pct = Math.min(100, Math.round((todayAct.reviewed / goal) * 100));
  const todayAcc = todayAct.reviewed > 0 ? Math.round((todayAct.correct / todayAct.reviewed) * 100) : null;

  $("home-streak").textContent = String(streak);
  $("kpi-due").textContent = String(stats.due);
  $("kpi-mistakes").textContent = String(totalStats.mistakes);
  $("kpi-mastered").textContent = String(totalStats.mastered);
  if (todayAct.reviewed >= goal) {
    $("home-goal-text").textContent = `今日 ${todayAct.reviewed} 題 · 已達標 ✓（目標 ${goal}${todayAcc !== null ? ` · 正確率 ${todayAcc}%` : ""}）`;
  } else {
    $("home-goal-text").textContent = `${todayAct.reviewed} / ${goal} 題${todayAcc !== null ? `（正確率 ${todayAcc}%）` : ""}`;
  }
  $("home-goal-fill").style.width = `${pct}%`;

  if (stats.due > 0) {
    $("home-headline").textContent = `今天有 ${stats.due} 個字等你用耳朵複習`;
  } else if (todayAct.reviewed >= goal) {
    $("home-headline").textContent = "今日五分鐘達標！耳朵越來越靈了";
  } else {
    $("home-headline").textContent = `從「${SCOPE_LABELS[scope] || scope}」開始今天的 5 分鐘`;
  }
  $("home-subtitle").textContent = `大考中心 111 詞彙表全 6 級 · 共 ${meta.totalEntries.toLocaleString()} 詞條 · 已接觸 ${totalStats.studied.toLocaleString()} 字`;

  // 渲染 6 級進度條
  const listEl = $("home-level-list");
  listEl.innerHTML = meta.levels
    .map((lv) => {
      const lvWords = store.levels.get(lv.level) || [];
      const st = computeStats(lvWords, state.progress);
      const lvPct = lvWords.length ? Math.round((st.studied / lvWords.length) * 100) : 0;
      const coreTag = lv.level <= 4 ? `<span class="level-badge-core">英聽主力</span>` : "";
      return `
        <button class="level-row" type="button" data-pick-level="${lv.level}">
          <div style="text-align:left;">
            <div class="level-tag">Level ${lv.level}</div>
            ${coreTag}
          </div>
          <div>
            <div class="progress-track">
              <div class="progress-fill" style="width:${lvPct}%"></div>
            </div>
            <div class="section-meta" style="text-align:left; margin-top:4px;">
              已練 ${st.studied} · 精熟 ${st.mastered}${st.mistakes ? ` · 錯題 ${st.mistakes}` : ""}
            </div>
          </div>
          <div class="level-nums">${lv.count} 字</div>
        </button>
      `;
    })
    .join("");

  listEl.querySelectorAll("[data-pick-level]").forEach((btn) => {
    btn.onclick = () => {
      state.settings.selectedScope = btn.dataset.pickLevel;
      saveState(state);
      refreshHome();
      showToast(`已切換練習範圍為 Level ${btn.dataset.pickLevel}`);
    };
  });

  if (meta.attribution?.ceec) {
    $("attr-ceec").textContent = meta.attribution.ceec;
  }

  loadTaiwanTrends();
}

async function loadTaiwanTrends({ force = false } = {}) {
  const card = $("home-trends-card");
  if (!card) return;
  // 頁面內節流 60 秒（後端與 Cloudflare 邊緣快取 5 分鐘）
  if (!force && trendsState.data && Date.now() - trendsState.lastFetchedAt < 60_000) {
    renderTaiwanTrends();
    return;
  }
  const data = await statsClient.fetchTodayTrends();
  if (!data) {
    // 本機靜態預覽（無 Worker）或離線時保持柔和提示不報錯
    const listEl = $("trends-word-list");
    if (listEl && !trendsState.data) {
      listEl.innerHTML = `<p class="section-meta" style="margin:6px 0 0;">離線或本機模式暫無全台統計，連線後自動載入。</p>`;
    }
    return;
  }
  trendsState.data = data;
  trendsState.lastFetchedAt = Date.now();
  renderTaiwanTrends();
}

function renderTaiwanTrends() {
  const card = $("home-trends-card");
  const data = trendsState.data;
  if (!card || !data) return;

  if (data.configured === false) {
    card.style.display = "none";
    return;
  }
  card.style.display = "block";

  const learnersEl = $("trends-learners-count");
  const totalEl = $("trends-total-count");
  const subEl = $("trends-total-sub");
  const metaEl = $("trends-meta");
  const listEl = $("trends-word-list");

  const learners = Number(data.activeLearners || 0);
  const total = Number(data.totalCount || 0);
  const allTime = Number(data.allTimeCount || 0);

  if (learnersEl) {
    learnersEl.textContent = `${learners.toLocaleString()} 人`;
  }
  totalEl.textContent = `${total.toLocaleString()} 題`;
  if (total > 0) {
    const parts = [
      `測驗 ${Number(data.quizCount || 0).toLocaleString()}`,
      `通勤 ${Number(data.commuteCount || 0).toLocaleString()}`,
    ];
    if (allTime > total) {
      parts.push(`全站累積 ${allTime.toLocaleString()} 題`);
    }
    subEl.textContent = parts.join(" · ");
  } else if (allTime > 0) {
    subEl.textContent = `今日剛開局 · 全站累積 ${allTime.toLocaleString()} 題`;
  } else {
    subEl.textContent = "今日剛開局 · 完成 1 輪練習即計入統計";
  }
  if (metaEl && data.date) {
    metaEl.textContent = `${data.date} · 每 5 分鐘更新 · 零個資`;
  }

  const isHard = trendsState.tab === "hard";
  const rows = (isHard ? data.hardWords : data.hotWords) || [];
  if (!rows.length) {
    listEl.innerHTML = `<p class="section-meta" style="margin:6px 0 0;">${
      isHard ? "今日尚未出現高頻聽錯魔王字，快來挑戰一輪盲聽！" : "今日首發等你開局！完成 1 輪練習就會出現在全台熱度榜。"
    }</p>`;
    return;
  }

  const visible = rows.slice(0, 8);
  listEl.innerHTML = visible
    .map((entry, idx) => {
      const w = store.getById(entry.id);
      if (!w) return "";
      const countText = isHard ? `錯 ${entry.mistakeCount} 次` : `${entry.count} 次`;
      return `
        <div class="trend-row">
          <span class="trend-rank ${idx < 3 ? "top" : ""}">${idx + 1}</span>
          <button class="word-play-mini" type="button" data-trend-play="${w.id}" aria-label="播放 ${escapeHtml(w.h)}">🔊</button>
          <div class="word-body" data-trend-open="${w.id}" style="cursor:pointer;">
            <div class="word-line-1">
              <span class="word-en">${escapeHtml(w.w)}</span>
              <span class="word-meta-tag">${escapeHtml(w.p)} · L${w.l}</span>
            </div>
            <div class="word-zh-preview">${escapeHtml(w.zh)}</div>
          </div>
          <span class="trend-count ${isHard ? "hard" : ""}">${countText}</span>
        </div>
      `;
    })
    .filter(Boolean)
    .join("");

  listEl.querySelectorAll("[data-trend-play]").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const w = store.getById(btn.dataset.trendPlay);
      if (w) audio.speakWord(w);
    };
  });
  listEl.querySelectorAll("[data-trend-open]").forEach((el) => {
    el.onclick = () => {
      const w = store.getById(el.dataset.trendOpen);
      if (w) openWordDetail(w);
    };
  });
}

function filterWordsByScope(allWords, scope) {
  if (scope === "l14") return allWords.filter((w) => w.l <= 4);
  if (scope === "stress") return allWords.filter((w) => w.ss || w.vn);
  if (scope === "mistakes") return allWords.filter((w) => state.progress[w.id]?.mistake);
  if (scope === "all") return allWords;
  const n = Number(scope);
  if (n >= 1 && n <= 6) return allWords.filter((w) => w.l === n);
  return allWords.filter((w) => w.l <= 4);
}

/* ==================== 2 & 3. 盲聽四選一 & 短句語境聽解 ==================== */
function startQuiz(mode, overrideScope = null) {
  const cached = store.getAllCached();
  if (cached) {
    // 詞庫已快取時完全同步執行，確保 Safari 保留點擊手勢立即有聲
    _beginQuizWithWords(mode, overrideScope, cached);
    return;
  }
  store.loadAll().then((allWords) => {
    _beginQuizWithWords(mode, overrideScope, allWords);
  });
}

function _beginQuizWithWords(mode, overrideScope, allWords) {
  const scope = overrideScope || state.settings.selectedScope || "l14";
  const scoped = filterWordsByScope(allWords, scope);
  const requireExample = mode === "context";

  const queue = buildSessionQueue(scoped, state.progress, {
    sessionSize: state.settings.sessionSize || 15,
    dailyNewLimit: Math.max(8, Math.round((state.settings.sessionSize || 15) * 0.65)),
    onlyMistakes: scope === "mistakes",
    onlyStressShift: scope === "stress",
    requireExample,
  });

  quiz.mode = mode;
  quiz.queue = queue;
  quiz.pool = scoped.length >= 20 ? scoped : allWords;
  quiz.idx = 0;
  quiz.answered = false;
  quiz.replays = 0;
  quiz.usedClue = false;
  quiz.correctCount = 0;
  quiz.missedWords = [];

  const prefix = mode === "blind" ? "blind" : "context";
  $(`${prefix}-scope-label`).textContent = SCOPE_LABELS[scope] || scope;
  $(`${prefix}-summary`).style.display = "none";
  $(`${prefix}-stage-wrap`).style.display = "block";

  if (queue.length === 0) {
    quiz.viewState = "empty";
    $(`${prefix}-stage-wrap`).classList.remove("is-revealed");
    $(`${prefix}-stage-wrap`).style.display = "none";
    $(`${prefix}-summary`).style.display = "block";
    $(`${prefix}-summary`).innerHTML = `
      <div class="empty-state">
        <p style="font-size:1.05rem; font-weight:700; margin:0 0 8px;">這個範圍目前沒有可練習的題目</p>
        <p style="margin:0 0 16px;">${scope === "mistakes" ? "太棒了！你的錯題本目前是空的。" : "請切換其他級別範圍再試。"}</p>
        <button class="btn btn-primary" type="button" id="${prefix}-empty-home">回首頁換個範圍</button>
      </div>
    `;
    $(`${prefix}-empty-home`).onclick = () => switchTab("home");
    syncViewportLock();
    screenDebug?.update();
    return;
  }

  renderQuizQuestion();
}

function renderQuizQuestion() {
  const mode = quiz.mode;
  const prefix = mode === "blind" ? "blind" : "context";
  const word = quiz.queue[quiz.idx];
  const total = quiz.queue.length;

  quiz.viewState = "question";
  quiz.answered = false;
  quiz.replays = 0;
  quiz.usedClue = false;
  $(`${prefix}-stage-wrap`).classList.remove("is-revealed");
  syncViewportLock();
  screenDebug?.update();

  $(`${prefix}-progress`).textContent = `${quiz.idx + 1} / ${total}`;
  $(`${prefix}-bar`).style.width = `${Math.round((quiz.idx / total) * 100)}%`;
  $(`${prefix}-reveal`).style.display = "none";
  $(`${prefix}-reveal`).innerHTML = "";

  if (mode === "blind") {
    const tagEl = $("blind-tag");
    if (word.ss) {
      tagEl.textContent = `Level ${word.l} · 重音換位常考詞`;
      tagEl.className = "stage-pill warn";
    } else {
      tagEl.textContent = `Level ${word.l} · 盲聽模式（先聽不看字）`;
      tagEl.className = "stage-pill";
    }
    $("blind-hint-line").textContent = "點擊聲波重播（快捷鍵 Space）";

    quiz.choices = buildBlindChoices(word, quiz.pool, 4);
    $("blind-choices").innerHTML = quiz.choices
      .map(
        (ch, i) => `
          <button class="choice-btn" type="button" data-choice="${i}">
            <span class="choice-key">${i + 1}</span>
            <span class="choice-text">${escapeHtml(ch.zh)}</span>
          </button>
        `
      )
      .join("");

    $("blind-choices").querySelectorAll(".choice-btn").forEach((btn) => {
      btn.onclick = () => handleQuizAnswer(Number(btn.dataset.choice));
    });

    if (state.settings.autoPlay) {
      playCurrentQuizAudio(state.settings.rate);
    }
  } else {
    const masked = maskExampleSentence(word.ex);
    $("context-tag").textContent = `Level ${word.l} · 聽整句辨識空格中的單字`;
    if (masked) {
      $("context-sentence-box").innerHTML = `${escapeHtml(masked.before)}<span class="cloze-blank">______</span>${escapeHtml(masked.after)}`;
    } else {
      $("context-sentence-box").textContent = word.ex?.en || "";
    }

    quiz.choices = buildContextChoices(word, quiz.pool, 4);
    $("context-choices").innerHTML = quiz.choices
      .map(
        (ch, i) => `
          <button class="choice-btn" type="button" data-choice="${i}">
            <span class="choice-key">${i + 1}</span>
            <span class="choice-text en">${escapeHtml(ch.label)}</span>
            <span class="choice-pos">${escapeHtml(ch.pos)}</span>
          </button>
        `
      )
      .join("");

    $("context-choices").querySelectorAll(".choice-btn").forEach((btn) => {
      btn.onclick = () => handleQuizAnswer(Number(btn.dataset.choice));
    });

    if (state.settings.autoPlay) {
      playCurrentQuizAudio(state.settings.rate);
    }
  }

  // 背景預載本題例句與下一題 MP3，消除翻題與重聽延遲
  audio.prefetchWord(word);
  if (quiz.queue[quiz.idx + 1]) {
    audio.prefetchWord(quiz.queue[quiz.idx + 1]);
  }
}

function playCurrentQuizAudio(rate = state.settings.rate) {
  const word = quiz.queue[quiz.idx];
  if (!word) return;
  const orb = $(quiz.mode === "blind" ? "blind-play-btn" : "context-play-btn");
  audio.onStateChange = (playing) => {
    orb?.classList.toggle("playing", playing);
  };
  if (quiz.mode === "blind") {
    audio.speakWord(word, { rate });
  } else {
    audio.speakExample(word, { rate });
  }
}

function handleQuizAnswer(choiceIdx) {
  if (quiz.answered) return;
  quiz.answered = true;

  const mode = quiz.mode;
  const prefix = mode === "blind" ? "blind" : "context";
  const word = quiz.queue[quiz.idx];
  const chosen = quiz.choices[choiceIdx];
  const isCorrect = Boolean(chosen && chosen.isCorrect);

  const buttons = $(`${prefix}-choices`).querySelectorAll(".choice-btn");
  buttons.forEach((btn, idx) => {
    btn.disabled = true;
    const ch = quiz.choices[idx];
    if (ch.isCorrect) btn.classList.add("correct");
    else if (idx === choiceIdx) btn.classList.add("wrong");
  });

  // 換算 SM-2 評分：聽錯=1；重播≥3次或開提示=3；正常答對=4；零重播秒對=5
  let quality = 1;
  if (isCorrect) {
    quiz.correctCount += 1;
    if (quiz.usedClue || quiz.replays >= 3) quality = 3;
    else if (quiz.replays === 0) quality = 5;
    else quality = 4;
  } else {
    quiz.missedWords.push(word);
  }

  state.progress[word.id] = reviewCard(state.progress[word.id], quality);
  recordDailyActivity(state, { reviewed: 1, correct: isCorrect ? 1 : 0 });
  saveState(state);
  scheduleAutoSync();
  statsClient.record(word.id, { isMistake: !isCorrect, mode: "quiz" });

  // 若為短句模式，補全空格高亮
  if (mode === "context") {
    const masked = maskExampleSentence(word.ex);
    if (masked) {
      $("context-sentence-box").innerHTML = `${escapeHtml(masked.before)}<span class="cloze-reveal">${escapeHtml(masked.surface)}</span>${escapeHtml(masked.after)}`;
    }
  }

  const nextCard = state.progress[word.id];
  const srsHint = isCorrect
    ? `排程 ${nextCard.intervalDays} 天後複習`
    : "已進錯題本 · 稍後再練";

  // 例句呈現：若有 match，高亮標示目標單字（盲聽與短句都能一眼抓重點）
  let exampleHtml = "";
  if (word.ex) {
    const masked = maskExampleSentence(word.ex);
    const enMarkup = masked
      ? `${escapeHtml(masked.before)}<span class="cloze-reveal">${escapeHtml(masked.surface)}</span>${escapeHtml(masked.after)}`
      : escapeHtml(word.ex.en);
    exampleHtml = `
      <div class="example-box">
        <p class="example-en">${enMarkup}</p>
        <p class="example-zh">${escapeHtml(word.ex.zh)}</p>
      </div>
    `;
  }

  // 答錯時額外顯示剛剛誤選的詞（英文 + 中文）做即時辨析
  const wrongCompareHtml =
    !isCorrect && chosen
      ? `<div class="wrong-compare-box">
           <strong>✕ 你剛選了：</strong>${escapeHtml(chosen.word || chosen.label || "")}${chosen.pos ? ` (${escapeHtml(chosen.pos)})` : ""} — ${escapeHtml(chosen.zh || "")}
         </div>`
      : "";

  const stageWrap = $(`${prefix}-stage-wrap`);
  stageWrap.classList.add("is-revealed");

  const revealEl = $(`${prefix}-reveal`);
  revealEl.style.display = "flex";
  revealEl.innerHTML = `
    <div class="reveal-scroll-body">
      <div class="reveal-status-bar">
        <strong style="color:${isCorrect ? "var(--ok)" : "var(--danger)"};">${isCorrect ? "✓ 聽懂了！" : "✕ 再聽一次記起來"}</strong>
        <span class="section-meta">Level ${word.l} · ${srsHint}</span>
      </div>
      <div class="reveal-word-row">
        <span class="reveal-word">${escapeHtml(word.w)}</span>
        ${word.ipa ? `<span class="reveal-ipa">/${escapeHtml(word.ipa)}/</span>` : ""}
        <span class="reveal-pos">${escapeHtml(word.p)}</span>
      </div>
      <p class="reveal-zh">${escapeHtml(word.zh)}</p>
      ${wrongCompareHtml}
      ${word.ss ? `<div class="stress-tip">⚠ 重音換位字：名詞重音在前、動詞重音在後。</div>` : ""}
      ${exampleHtml}
    </div>
    <div class="reveal-footer">
      <button id="${prefix}-relisten-word" class="btn btn-sm" type="button">🔊 再聽</button>
      <button id="${prefix}-relisten-slow" class="btn btn-sm" type="button">🐢 慢速</button>
      ${word.ex ? `<button id="${prefix}-relisten-ex" class="btn btn-sm" type="button">💬 例句</button>` : ""}
      <button id="${prefix}-next-btn" class="btn btn-primary reveal-next-btn" type="button">
        ${quiz.idx + 1 >= quiz.queue.length ? "查看成績 →" : "下一題 →"}
      </button>
    </div>
  `;

  $(`${prefix}-relisten-word`).onclick = () => audio.speakWord(word);
  $(`${prefix}-relisten-slow`).onclick = () => audio.speakWord(word, { rate: 0.72 });
  const exBtn = $(`${prefix}-relisten-ex`);
  if (exBtn) exBtn.onclick = () => audio.speakExample(word);
  $(`${prefix}-next-btn`).onclick = advanceQuiz;

  quiz.viewState = "reveal";
  syncViewportLock();
  screenDebug?.update();
}

function advanceQuiz() {
  quiz.idx += 1;
  if (quiz.idx >= quiz.queue.length) {
    renderQuizSummary();
  } else {
    renderQuizQuestion();
  }
}

function renderQuizSummary() {
  // 本輪結算時批次打包上報全台匿名熱度（1 輪只打 1 次 API）
  statsClient.flush();

  const mode = quiz.mode;
  const prefix = mode === "blind" ? "blind" : "context";
  const total = quiz.queue.length;
  const acc = total ? Math.round((quiz.correctCount / total) * 100) : 0;

  quiz.viewState = "summary";
  $(`${prefix}-stage-wrap`).classList.remove("is-revealed");
  syncViewportLock();
  screenDebug?.update();

  $(`${prefix}-bar`).style.width = "100%";
  $(`${prefix}-stage-wrap`).style.display = "none";

  const missedHtml = quiz.missedWords.length
    ? `
      <div style="margin-top:16px; text-align:left;">
        <p style="font-weight:700; margin:0 0 8px;">本輪答錯（已存入錯題本，共 ${quiz.missedWords.length} 字）：</p>
        <div class="word-list">
          ${quiz.missedWords
            .map(
              (w) => `
              <div class="word-row">
                <button class="word-play-mini" type="button" data-sum-play="${w.id}" aria-label="播放 ${escapeHtml(w.h)}">🔊</button>
                <div class="word-body">
                  <div class="word-line-1">
                    <span class="word-en">${escapeHtml(w.w)}</span>
                    <span class="word-meta-tag">${escapeHtml(w.p)} · L${w.l}</span>
                  </div>
                  <div class="word-zh-preview">${escapeHtml(w.zh)}</div>
                </div>
              </div>`
            )
            .join("")}
        </div>
      </div>
    `
    : `<p style="color:var(--ok); font-weight:700; margin-top:12px;">全部聽對！耳朵狀態極佳 🎉</p>`;

  const box = $(`${prefix}-summary`);
  box.style.display = "block";
  box.innerHTML = `
    <div style="text-align:center;">
      <p class="hero-greeting" style="margin-bottom:4px;">本輪練習完成</p>
      <h3 style="font-size:1.6rem; margin:0 0 6px;">答對 ${quiz.correctCount} / ${total} 題（${acc}%）</h3>
      <p class="section-meta" style="margin:0;">所有複習時間已依遺忘曲線更新完成</p>
      ${missedHtml}
      <div style="display:flex; gap:10px; justify-content:center; flex-wrap:wrap; margin-top:18px;">
        ${quiz.missedWords.length ? `<button id="${prefix}-retry-missed" class="btn btn-warm" type="button">立刻重練本輪錯題</button>` : ""}
        <button id="${prefix}-next-round" class="btn btn-primary" type="button">再練一輪（${state.settings.sessionSize} 題）</button>
        <button id="${prefix}-go-home" class="btn" type="button">回首頁</button>
      </div>
    </div>
  `;

  box.querySelectorAll("[data-sum-play]").forEach((btn) => {
    btn.onclick = () => {
      const w = store.getById(btn.dataset.sumPlay);
      if (w) audio.speakWord(w);
    };
  });

  const retryBtn = $(`${prefix}-retry-missed`);
  if (retryBtn) {
    retryBtn.onclick = () => {
      quiz.queue = quiz.missedWords.slice();
      quiz.idx = 0;
      quiz.correctCount = 0;
      quiz.missedWords = [];
      box.style.display = "none";
      $(`${prefix}-stage-wrap`).style.display = "block";
      renderQuizQuestion();
    };
  }
  $(`${prefix}-next-round`).onclick = () => startQuiz(mode);
  $(`${prefix}-go-home`).onclick = () => switchTab("home");
}

/* ==================== 4. 通勤磨耳朵連播 ==================== */
async function buildCommuteList() {
  const scope = $("commute-scope").value;
  const order = $("commute-shuffle").value;
  const allWords = await store.loadAll();

  let picked = [];
  if (scope === "due") {
    picked = buildSessionQueue(allWords, state.progress, { sessionSize: 80, onlyDue: true });
    if (picked.length < 15) {
      picked = buildSessionQueue(allWords.filter((w) => w.l <= 4), state.progress, { sessionSize: 80, dailyNewLimit: 40 });
    }
  } else if (scope === "mistakes") {
    picked = allWords.filter((w) => state.progress[w.id]?.mistake);
  } else {
    picked = filterWordsByScope(allWords, scope);
  }

  if (order === "random") {
    picked = shuffle(picked);
  }
  return picked.slice(0, 120);
}

function prefetchCommuteWindow(startIdx = commute.idx) {
  const len = commute.list.length;
  if (!len) return;
  const count = Math.min(3, len);
  for (let offset = 0; offset < count; offset += 1) {
    audio.prefetchWord(commute.list[(startIdx + offset) % len]);
  }
}

function syncCommutePatternSelect() {
  const sel = $("commute-pattern");
  if (!sel) return;
  const saved = state.settings.commutePatternSet ? state.settings.commutePattern : "immersive";
  const hasOpt = Array.from(sel.options).some((o) => o.value === saved);
  sel.value = hasOpt ? saved : "immersive";
}

async function prepareCommutePreview() {
  syncCommutePatternSelect();
  if (commute.playing) return;
  commute.list = await buildCommuteList();
  commute.idx = 0;
  prefetchCommuteWindow(0);
  renderCommuteDisplay("準備就緒 · 點擊播放開始磨耳朵");
}

function renderCommuteDisplay(phaseText) {
  const item = commute.list[commute.idx];
  $("commute-phase").textContent = phaseText;
  $("commute-toggle-btn").textContent = commute.playing ? "⏸" : "▶";

  const remainStr =
    commute.stopAt > Date.now()
      ? `剩餘 ${Math.max(1, Math.ceil((commute.stopAt - Date.now()) / 60000))} 分鐘`
      : "未設定";
  $("commute-counter").textContent = `${commute.list.length ? commute.idx + 1 : 0} / ${commute.list.length} · 睡眠定時：${remainStr}`;

  if (!item) {
    $("commute-word").textContent = "目前清單是空的";
    $("commute-ipa").textContent = "請切換其他播放來源";
    $("commute-zh").textContent = "";
    $("commute-ex").textContent = "";
    $("commute-ex-zh").textContent = "";
    return;
  }

  $("commute-word").textContent = item.w;
  $("commute-ipa").textContent = `${item.ipa ? `/${item.ipa}/ · ` : ""}${item.p} · Level ${item.l}`;
  $("commute-zh").textContent = item.zh;
  $("commute-ex").textContent = item.ex ? item.ex.en : "";
  $("commute-ex-zh").textContent = item.ex ? item.ex.zh : "";

  // 更新手機鎖屏 Media Session 資訊
  if ("mediaSession" in navigator) {
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: `${item.w} — ${item.zh}`,
        artist: `五分聽 FiveListen · Level ${item.l}`,
        album: "大考中心 111 高中英文詞彙",
      });
    } catch {
      // ignore
    }
  }
}

function startCommute() {
  audio.unlock();
  if (!commute.list.length) {
    buildCommuteList().then((list) => {
      commute.list = list;
      commute.idx = 0;
      if (!commute.list.length) {
        showToast("這個清單目前沒有單字，請切換來源");
        return;
      }
      prefetchCommuteWindow(0);
      _launchCommuteLoop();
    });
    return;
  }
  _launchCommuteLoop();
}

function _launchCommuteLoop() {
  if (commute.playing) {
    stopCommute(false);
  }
  commute.playing = true;
  commute.abortCtrl = new AbortController();
  const { signal } = commute.abortCtrl;

  const minutes = Number($("commute-timer").value) || 0;
  commute.stopAt = minutes > 0 ? Date.now() + minutes * 60 * 1000 : 0;

  screenDebug?.update();
  runCommuteLoop(signal);
}

function stopCommute(updateUi = true) {
  commute.playing = false;
  commute.abortCtrl?.abort();
  commute.abortCtrl = null;
  audio.stop();
  statsClient.flush();
  if (updateUi) renderCommuteDisplay("已暫停");
  screenDebug?.update();
}

async function runCommuteLoop(signal) {
  const pattern = $("commute-pattern").value || "immersive";

  while (commute.playing && !signal.aborted) {
    if (commute.stopAt > 0 && Date.now() >= commute.stopAt) {
      stopCommute();
      showToast("睡眠定時已到，已自動停止連播");
      return;
    }

    const item = commute.list[commute.idx];
    if (!item) {
      stopCommute();
      return;
    }

    // 預載目前單字與接下來 2 筆的單字／例句 MP3，消除通勤網路等待與重複下載
    prefetchCommuteWindow(commute.idx);

    if (pattern === "immersive") {
      renderCommuteDisplay("① 聽英文單字（先回想意思）");
      await audio.speakWord(item);
      if (signal.aborted) break;
      renderCommuteDisplay("② 停頓 1.2 秒回想…");
      await waitMs(1200, signal);
      if (signal.aborted) break;

      if (item.ex) {
        renderCommuteDisplay("③ 聽生活短句例句");
        await audio.speakExample(item);
        if (signal.aborted) break;
        await waitMs(550, signal);
        if (signal.aborted) break;
      }

      renderCommuteDisplay("④ 再聽一次英文定錨");
      await audio.speakWord(item);
      if (signal.aborted) break;
    } else if (pattern === "intensive") {
      renderCommuteDisplay("① 單字第一遍（正常語速）");
      await audio.speakWord(item);
      if (signal.aborted) break;
      await waitMs(500, signal);
      if (signal.aborted) break;
      renderCommuteDisplay("② 單字第二遍（0.78x 慢速）");
      await audio.speakWord(item, { rate: 0.78 });
      if (signal.aborted) break;
      if (item.ex) {
        await waitMs(550, signal);
        if (signal.aborted) break;
        renderCommuteDisplay("③ 例句慢速精聽（0.85x）");
        await audio.speakExample(item, { rate: 0.85 });
        if (signal.aborted) break;
        await waitMs(500, signal);
        if (signal.aborted) break;
        renderCommuteDisplay("④ 例句正常語速複聽");
        await audio.speakExample(item);
        if (signal.aborted) break;
      }
    } else if (pattern === "sentence") {
      if (item.ex) {
        renderCommuteDisplay("① 先盲聽整句例句");
        await audio.speakExample(item);
        if (signal.aborted) break;
        renderCommuteDisplay("② 停頓 1.5 秒理解句意…");
        await waitMs(1500, signal);
        if (signal.aborted) break;
      }
      renderCommuteDisplay("③ 單字定錨");
      await audio.speakWord(item);
      if (signal.aborted) break;
      if (item.ex) {
        await waitMs(550, signal);
        if (signal.aborted) break;
        renderCommuteDisplay("④ 例句再聽一次");
        await audio.speakExample(item);
        if (signal.aborted) break;
      }
    } else {
      // standard（英中對照：含系統中文語音，手機靜音時 800ms 自動略過）
      renderCommuteDisplay("① 聽英文單字（先回想意思）");
      await audio.speakWord(item);
      if (signal.aborted) break;
      renderCommuteDisplay("② 停頓 1.2 秒回想…");
      await waitMs(1200, signal);
      if (signal.aborted) break;

      if (item.ex) {
        renderCommuteDisplay("③ 聽生活短句例句");
        await audio.speakExample(item);
        if (signal.aborted) break;
        await waitMs(550, signal);
        if (signal.aborted) break;
      }

      renderCommuteDisplay("④ 中文提示");
      await audio.speakZh(item.zh);
      if (signal.aborted) break;
      await waitMs(400, signal);
      if (signal.aborted) break;

      renderCommuteDisplay("⑤ 再聽一次英文定錨");
      await audio.speakWord(item);
      if (signal.aborted) break;
    }

    recordDailyActivity(state, { listened: 1 });
    saveState(state);
    scheduleAutoSync();
    statsClient.record(item.id, { isMistake: false, mode: "commute" });

    await waitMs(750, signal);
    if (signal.aborted) break;
    commute.idx = (commute.idx + 1) % commute.list.length;
  }
}

/* ==================== 5. 詞庫探索、附錄與備份 ==================== */
async function ensureLibraryLoaded() {
  if (!library.loaded) {
    library.allWords = await store.loadAll();
    library.loaded = true;
    renderAppendix();
  }
  $("setting-session-size").value = String(state.settings.sessionSize || 15);
  $("setting-daily-goal").value = String(state.settings.dailyGoal || 20);
  renderLibraryList();
}

function getFilteredLibraryWords() {
  const q = library.query.trim().toLowerCase();
  const f = library.filter;
  return library.allWords.filter((w) => {
    if (f === "mistakes" && !state.progress[w.id]?.mistake) return false;
    if (f === "stress" && !(w.ss || w.vn)) return false;
    if (f === "mastered" && getMasteryState(state.progress[w.id]) !== "mastered") return false;
    if (/^[1-6]$/.test(f) && w.l !== Number(f)) return false;
    if (q) {
      return (
        w.w.toLowerCase().includes(q) ||
        w.h.toLowerCase().includes(q) ||
        (w.zh && w.zh.toLowerCase().includes(q)) ||
        (w.zhFull && w.zhFull.toLowerCase().includes(q))
      );
    }
    return true;
  });
}

function renderLibraryList() {
  const matched = getFilteredLibraryWords();
  $("lib-count-label").textContent = `符合 ${matched.length.toLocaleString()} 筆`;

  const slice = matched.slice(0, library.limit);
  const listEl = $("lib-word-list");
  if (!slice.length) {
    listEl.innerHTML = `<div class="empty-state">找不到符合條件的詞彙</div>`;
    $("lib-load-more").style.display = "none";
    return;
  }

  listEl.innerHTML = slice
    .map((w) => {
      const st = getMasteryState(state.progress[w.id]);
      return `
        <div class="word-row">
          <button class="word-play-mini" type="button" data-lib-play="${w.id}" aria-label="播放 ${escapeHtml(w.h)}">🔊</button>
          <div class="word-body" data-lib-open="${w.id}">
            <div class="word-line-1">
              <span class="word-en">${escapeHtml(w.w)}</span>
              <span class="word-meta-tag">${escapeHtml(w.p)} · L${w.l}${w.ss ? " · 重音" : ""}</span>
            </div>
            <div class="word-zh-preview">${escapeHtml(w.zh)}</div>
          </div>
          <span class="state-dot ${st}">${masteryLabel(st)}</span>
        </div>
      `;
    })
    .join("");

  listEl.querySelectorAll("[data-lib-play]").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const w = store.getById(btn.dataset.libPlay);
      if (w) audio.speakWord(w);
    };
  });
  listEl.querySelectorAll("[data-lib-open]").forEach((el) => {
    el.onclick = () => {
      const w = store.getById(el.dataset.libOpen);
      if (w) openWordDetail(w);
    };
  });

  $("lib-load-more").style.display = matched.length > library.limit ? "inline-flex" : "none";
}

async function renderAppendix() {
  const meta = await store.loadMeta();
  const wrap = $("lib-appendix-list");
  if (!meta.appendix || !meta.appendix.length) {
    wrap.innerHTML = `<p class="section-meta">無附錄資料</p>`;
    return;
  }
  wrap.innerHTML = meta.appendix
    .map(
      (group) => `
      <details class="appendix-group">
        <summary>
          <span>${escapeHtml(group.titleZh)}（${escapeHtml(group.titleEn)}）</span>
          <span class="section-meta">${group.items.length} 項</span>
        </summary>
        <div class="appendix-pills">
          ${group.items
            .map(
              (item) =>
                `<button class="appendix-pill" type="button" data-speak-raw="${escapeHtml(item.split("/")[0].trim())}">${escapeHtml(item)}</button>`
            )
            .join("")}
        </div>
      </details>
    `
    )
    .join("");

  wrap.querySelectorAll("[data-speak-raw]").forEach((btn) => {
    btn.onclick = () => audio.speakText(btn.dataset.speakRaw);
  });
}

/* ==================== 事件綁定與啟動 ==================== */
function bindEvents() {
  // 頂部快捷設定
  $("btn-accent").onclick = () => {
    state.settings.accent = state.settings.accent === "us" ? "uk" : "us";
    saveState(state);
    applyHeaderSettings();
    if (activeTab === "commute") prefetchCommuteWindow(commute.idx);
    showToast(`已切換為${state.settings.accent === "uk" ? "英式發音 (UK)" : "美式發音 (US)"}`);
  };

  $("btn-rate").onclick = () => {
    const idx = RATES.indexOf(state.settings.rate);
    state.settings.rate = RATES[(idx + 1) % RATES.length];
    saveState(state);
    applyHeaderSettings();
    showToast(`語速已設為 ${state.settings.rate}x`);
  };

  $("btn-theme").onclick = () => {
    const idx = THEMES.findIndex((t) => t.key === state.settings.theme);
    const next = THEMES[(idx + 1) % THEMES.length];
    state.settings.theme = next.key;
    saveState(state);
    applyHeaderSettings();
    showToast(`外觀已切換為「${next.label}」模式`);
  };

  // 底部導覽列
  document.querySelectorAll(".nav-item").forEach((btn) => {
    btn.onclick = () => switchTab(btn.dataset.tab);
  });

  // 首頁範圍與快捷按鈕
  document.querySelectorAll("#home-scope-strip .chip").forEach((chip) => {
    chip.onclick = () => {
      state.settings.selectedScope = chip.dataset.scope;
      saveState(state);
      refreshHome();
    };
  });

  $("start-blind-btn").onclick = () => {
    quiz.mode = null;
    switchTab("blind");
  };
  $("start-context-btn").onclick = () => {
    quiz.mode = null;
    switchTab("context");
  };
  $("start-commute-btn").onclick = () => switchTab("commute");
  $("open-mistakes-btn").onclick = () => {
    library.filter = "mistakes";
    document.querySelectorAll("#lib-filter-strip .chip").forEach((c) => {
      c.classList.toggle("active", c.dataset.filter === "mistakes");
    });
    switchTab("library");
  };

  // 盲聽控制
  $("blind-back-btn").onclick = () => switchTab("home");
  $("blind-play-btn").onclick = () => {
    quiz.replays += 1;
    playCurrentQuizAudio(state.settings.rate);
  };
  $("blind-slow-btn").onclick = () => {
    quiz.replays += 1;
    playCurrentQuizAudio(0.72);
  };
  $("blind-clue-btn").onclick = () => {
    const word = quiz.queue[quiz.idx];
    if (!word) return;
    quiz.usedClue = true;
    const initial = word.h[0] || "";
    $("blind-hint-line").textContent = `提示：詞性 ${word.p} · 字首「${initial}…」共 ${word.h.length} 字母`;
  };

  // 短句語境控制
  $("context-back-btn").onclick = () => switchTab("home");
  $("context-play-btn").onclick = () => {
    quiz.replays += 1;
    playCurrentQuizAudio(state.settings.rate);
  };
  $("context-slow-btn").onclick = () => {
    quiz.replays += 1;
    playCurrentQuizAudio(0.75);
  };
  $("context-word-only-btn").onclick = () => {
    const word = quiz.queue[quiz.idx];
    if (word) {
      quiz.replays += 1;
      audio.speakWord(word, { rate: 0.85 });
    }
  };

  // 通勤播放器控制
  $("commute-toggle-btn").onclick = () => {
    if (commute.playing) stopCommute();
    else startCommute();
  };
  $("commute-prev-btn").onclick = () => {
    if (!commute.list.length) return;
    commute.idx = (commute.idx - 1 + commute.list.length) % commute.list.length;
    prefetchCommuteWindow(commute.idx);
    if (commute.playing) startCommute();
    else renderCommuteDisplay("已切換至上一個單字");
  };
  $("commute-next-btn").onclick = () => {
    if (!commute.list.length) return;
    commute.idx = (commute.idx + 1) % commute.list.length;
    prefetchCommuteWindow(commute.idx);
    if (commute.playing) startCommute();
    else renderCommuteDisplay("已切換至下一個單字");
  };
  ["commute-scope", "commute-shuffle"].forEach((id) => {
    $(id).onchange = async () => {
      const wasPlaying = commute.playing;
      stopCommute(false);
      commute.list = await buildCommuteList();
      commute.idx = 0;
      prefetchCommuteWindow(0);
      if (wasPlaying) startCommute();
      else renderCommuteDisplay("已更新播放清單");
    };
  });
  $("commute-pattern").onchange = () => {
    state.settings.commutePattern = $("commute-pattern").value;
    state.settings.commutePatternSet = true;
    saveState(state);
    if (commute.playing) startCommute();
  };

  // Media Session 線控
  if ("mediaSession" in navigator) {
    try {
      navigator.mediaSession.setActionHandler("play", () => startCommute());
      navigator.mediaSession.setActionHandler("pause", () => stopCommute());
      navigator.mediaSession.setActionHandler("nexttrack", () => $("commute-next-btn").click());
      navigator.mediaSession.setActionHandler("previoustrack", () => $("commute-prev-btn").click());
    } catch {
      // ignore unsupported browser actions
    }
  }

  // 詞庫搜尋與篩選
  $("lib-search").oninput = (e) => {
    library.query = e.target.value;
    library.limit = 60;
    renderLibraryList();
  };
  document.querySelectorAll("#lib-filter-strip .chip").forEach((chip) => {
    chip.onclick = () => {
      library.filter = chip.dataset.filter;
      library.limit = 60;
      document.querySelectorAll("#lib-filter-strip .chip").forEach((c) => c.classList.remove("active"));
      chip.classList.add("active");
      renderLibraryList();
      screenDebug?.update();
    };
  });
  $("lib-load-more").onclick = () => {
    library.limit += 80;
    renderLibraryList();
  };

  // 進度設定與備份
  $("setting-session-size").onchange = (e) => {
    state.settings.sessionSize = Number(e.target.value);
    saveState(state);
    showToast(`每次練習題數已設為 ${state.settings.sessionSize} 題`);
  };
  $("setting-daily-goal").onchange = (e) => {
    state.settings.dailyGoal = Number(e.target.value);
    saveState(state);
    showToast(`每日目標已設為 ${state.settings.dailyGoal} 題`);
  };

  $("btn-export-backup").onclick = () => {
    const blob = new Blob([exportBackupJson(state)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `fivelisten-backup-${todayDateKey()}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast("已下載學習進度備份檔");
  };

  $("btn-import-backup").onclick = () => $("input-import-file").click();
  $("input-import-file").onchange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      state = parseBackupJson(text);
      saveState(state);
      applyHeaderSettings();
      refreshHome();
      renderLibraryList();
      showToast("已成功匯入並還原學習進度");
    } catch (err) {
      showToast(err.message || "匯入失敗，請確認檔案格式");
    } finally {
      e.target.value = "";
    }
  };

  $("btn-reset-progress").onclick = () => {
    openConfirmModal({
      title: "清除本機學習進度",
      message: "確定要清除這台裝置上所有的複習紀錄與錯題本嗎？建議先按「匯出進度 JSON」備份。",
      confirmLabel: "確定清除",
      danger: true,
      modalCode: "FLM-CONFIRM-RESET",
      onConfirm: () => {
        const keepSettings = { ...state.settings };
        state = createEmptyState();
        state.settings = keepSettings;
        saveState(state);
        refreshHome();
        renderLibraryList();
        showToast("已清除本機學習進度");
      },
    });
  };

  // 完整開源授權與版權聲明彈窗（含 ECDICT 原始 MIT License 條文）
  const openLicensesBtn = $("btn-open-licenses");
  if (openLicensesBtn) {
    openLicensesBtn.onclick = () => {
      openModal(
        "開源授權與完整版權條款",
        `
          <div class="license-section">
            <h4>1. 大考中心《高中英文參考詞彙表（111 學年度起適用）》</h4>
            <p>著作權屬財團法人大學入學考試中心基金會所有，僅供非營利目的使用，轉載註明出處；本網站僅引用詞目、詞性與級別索引，全功能免費且無廣告。</p>
          </div>
          <div class="license-section">
            <h4>2. ECDICT（音標與中文釋義）— MIT License</h4>
            <p>
              專案連結：<a href="https://github.com/skywind3000/ECDICT" target="_blank" rel="noopener noreferrer">github.com/skywind3000/ECDICT</a>（作者：Linwei / skywind3000）
            </p>
            <pre class="license-pre">MIT License

Copyright (c) 2025 Linwei

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.</pre>
          </div>
          <div class="license-section">
            <h4>3. Tatoeba Project（生活雙語例句）— CC BY 2.0 FR</h4>
            <p>
              來源：<a href="https://tatoeba.org/" target="_blank" rel="noopener noreferrer">tatoeba.org</a>，依
              <a href="https://creativecommons.org/licenses/by/2.0/fr/" target="_blank" rel="noopener noreferrer">Creative Commons Attribution 2.0 France (CC BY 2.0 FR)</a> 授權使用。
            </p>
          </div>
          <div class="license-section">
            <h4>4. OpenCC（繁體中文用語轉換）— Apache License 2.0</h4>
            <p>
              專案連結：<a href="https://github.com/BYVoid/OpenCC" target="_blank" rel="noopener noreferrer">github.com/BYVoid/OpenCC</a>（資料建置階段透過 <code>s2twp</code> 轉換為台灣用語）。
            </p>
          </div>
          <div class="license-section" style="margin-bottom: 0;">
            <h4>5. 五分聽 FiveListen 程式碼 — MIT License</h4>
            <p>
              開源專案：<a href="https://github.com/FiveInc-Inc/five-listen" target="_blank" rel="noopener noreferrer">github.com/FiveInc-Inc/five-listen</a>（Copyright &copy; 2026 FiveInc-Inc）。
            </p>
          </div>
        `,
        "FLM-LICENSE"
      );
    };
  }

  // 複製 LINE 自動跳轉外部瀏覽器連結
  const shareLineBtn = $("btn-share-line");
  if (shareLineBtn) {
    shareLineBtn.onclick = async () => {
      const shareUrl = buildLineShareUrl(`${location.origin}${location.pathname}`);
      try {
        await navigator.clipboard.writeText(shareUrl);
        showToast("已複製 LINE 分享連結（貼到 LINE 點開會自動跳 Chrome／Safari）");
      } catch {
        openModal(
          "LINE 專用分享連結",
          `<p style="margin:0 0 10px; color:var(--ink-secondary);">把這個連結貼到 LINE，點開就會自動跳外部瀏覽器播放語音：</p>
           <input type="text" readonly value="${escapeHtml(shareUrl)}" style="width:100%; padding:10px; border:1px solid var(--border); border-radius:8px; font-family:var(--font-mono); font-size:0.84rem;" onclick="this.select()" />`,
          "FLM-LINE-SHARE"
        );
      }
    };
  }

  // Modal 關閉
  $("modal-close").onclick = closeModal;
  $("modal-backdrop").onclick = (e) => {
    if (e.target === $("modal-backdrop")) closeModal();
  };

  // 全台熱度排行分頁切換（熱門單字 / 最常聽錯）
  document.querySelectorAll("[data-trend-tab]").forEach((chip) => {
    chip.onclick = () => {
      trendsState.tab = chip.dataset.trendTab === "hard" ? "hard" : "hot";
      document.querySelectorAll("[data-trend-tab]").forEach((c) => {
        c.classList.toggle("active", c.dataset.trendTab === trendsState.tab);
      });
      renderTaiwanTrends();
    };
  });

  // 切換分頁或關閉瀏覽器時用 sendBeacon 一次送出尚未結算的批次紀錄
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      statsClient.flush({ useBeacon: true });
    }
  });
  window.addEventListener("pagehide", () => {
    statsClient.flush({ useBeacon: true });
  });

  // 鍵盤快捷鍵（桌面練英聽超順手）
  document.addEventListener("keydown", (e) => {
    if (e.target.matches("input, textarea, select")) return;
    if ($("modal-backdrop").classList.contains("open")) {
      if (e.key === "Escape") closeModal();
      return;
    }
    if (activeTab === "blind" || activeTab === "context") {
      if (e.code === "Space") {
        e.preventDefault();
        quiz.replays += 1;
        playCurrentQuizAudio(state.settings.rate);
      } else if (!quiz.answered && ["1", "2", "3", "4"].includes(e.key)) {
        handleQuizAnswer(Number(e.key) - 1);
      } else if (quiz.answered && e.key === "Enter") {
        advanceQuiz();
      }
    }
  });
}

function setupInAppBrowserGuard() {
  const info = detectInAppBrowser(navigator.userAgent);
  if (!info.isInApp) return;

  // 若在 LINE 內建瀏覽器開啟且網址尚未帶 openExternalBrowser=1，先嘗試自動導向一次
  if (info.app === "line") {
    try {
      const curUrl = new URL(location.href);
      if (curUrl.searchParams.get("openExternalBrowser") !== "1" && sessionStorage.getItem("fl_line_redir") !== "1") {
        sessionStorage.setItem("fl_line_redir", "1");
        location.replace(buildLineShareUrl(location.href));
        return;
      }
    } catch {
      // ignore
    }
  }

  const appNames = { line: "LINE", facebook: "Facebook", instagram: "Instagram", wechat: "WeChat" };
  const appLabel = appNames[info.app] || "App";
  const banner = $("inapp-banner");
  if (!banner) return;

  const cleanUrl = `${location.origin}${location.pathname}`;
  const stepGuide = info.isAndroid
    ? "Android 內建瀏覽器無法播放系統語音，請點下方按鈕直接用 Chrome 開啟（或點右上角 ⋮ → 以其他瀏覽器開啟）。"
    : "iOS 內建瀏覽器會阻擋語音播放，請點右下角（或右上角）選單 → 選擇「以預設瀏覽器開啟」使用 Safari 開啟。";

  banner.style.display = "block";
  banner.innerHTML = `
    <div class="inapp-banner-inner">
      <p class="inapp-banner-title">⚠ 目前在 ${escapeHtml(appLabel)} 內建瀏覽器開啟，可能會沒有聲音</p>
      <p class="inapp-banner-desc">${escapeHtml(stepGuide)}</p>
      <div class="inapp-banner-actions">
        ${
          info.isAndroid
            ? `<a class="btn btn-sm btn-primary" href="${escapeHtml(buildAndroidIntentUrl(location.href))}" style="text-decoration:none;">🚀 改用外部瀏覽器開啟</a>`
            : ""
        }
        <button id="inapp-copy-btn" class="btn btn-sm" type="button">📋 複製網址手動開啟</button>
      </div>
    </div>
  `;

  $("inapp-copy-btn").onclick = async () => {
    try {
      await navigator.clipboard.writeText(cleanUrl);
      showToast("已複製網址，請貼到 Chrome／Safari 開啟");
    } catch {
      showToast(`請手動複製：${cleanUrl}`);
    }
  };
}

let autoSyncTimer = null;
let lastSyncAt = 0;

function renderSyncUi() {
  const code = getSavedSyncCode();
  const unbound = $("sync-unbound-box");
  const bound = $("sync-bound-box");
  const badge = $("sync-status-badge");
  if (!unbound || !bound || !badge) return;

  if (code) {
    unbound.style.display = "none";
    bound.style.display = "block";
    $("sync-code-display").textContent = code;
    badge.textContent = lastSyncAt
      ? `已同步 · ${new Date(lastSyncAt).toLocaleTimeString("zh-TW", { hour: "2-digit", minute: "2-digit" })}`
      : "已啟用同步碼";
  } else {
    unbound.style.display = "block";
    bound.style.display = "none";
    badge.textContent = "僅存本機";
  }
  screenDebug?.update();
}

async function runCloudSync({ silent = false, overrideCode = null } = {}) {
  const code = overrideCode || getSavedSyncCode();
  if (!code) return false;
  const badge = $("sync-status-badge");
  if (badge) badge.textContent = "同步中…";
  try {
    const res = await syncWithCloud(code, state);
    state = res.state;
    saveState(state);
    lastSyncAt = res.updatedAt;
    applyHeaderSettings();
    renderSyncUi();
    refreshHome();
    if (activeTab === "library") renderLibraryList();
    if (!silent) {
      showToast(res.existedOnCloud ? "已完成跨裝置雙向合併同步" : "已上傳本機進度至雲端");
    }
    return true;
  } catch (err) {
    renderSyncUi();
    if (!silent) {
      showToast(err.message || "雲端同步失敗");
    }
    return false;
  }
}

function scheduleAutoSync() {
  if (!getSavedSyncCode()) return;
  clearTimeout(autoSyncTimer);
  autoSyncTimer = setTimeout(() => {
    runCloudSync({ silent: true });
  }, 3000);
}

function bindSyncEvents() {
  const createBtn = $("btn-sync-create");
  if (createBtn) {
    createBtn.onclick = async () => {
      const code = generateSyncCode();
      const ok = await runCloudSync({ silent: false, overrideCode: code });
      if (ok) {
        setSavedSyncCode(code);
        renderSyncUi();
      }
    };
  }

  const bindBtn = $("btn-sync-bind");
  if (bindBtn) {
    bindBtn.onclick = async () => {
      const raw = $("input-sync-code").value;
      const code = normalizeSyncCode(raw);
      if (!code) {
        showToast("請輸入正確的同步碼（格式如 FL-7K9M-2P4X-8Q3R）");
        return;
      }
      const ok = await runCloudSync({ silent: false, overrideCode: code });
      if (ok) {
        setSavedSyncCode(code);
        $("input-sync-code").value = "";
        renderSyncUi();
      }
    };
  }

  const copyBtn = $("btn-sync-copy");
  if (copyBtn) {
    copyBtn.onclick = async () => {
      const code = getSavedSyncCode();
      if (!code) return;
      try {
        await navigator.clipboard.writeText(code);
        showToast("已複製同步碼，可在其他裝置貼上綁定");
      } catch {
        showToast(`請手動複製同步碼：${code}`);
      }
    };
  }

  const nowBtn = $("btn-sync-now");
  if (nowBtn) {
    nowBtn.onclick = () => runCloudSync({ silent: false });
  }

  const unlinkBtn = $("btn-sync-unlink");
  if (unlinkBtn) {
    unlinkBtn.onclick = () => {
      openConfirmModal({
        title: "解除跨裝置同步",
        message: "解除後本機的練習進度仍會保留，只是不會再自動與雲端同步。確定要解除嗎？",
        confirmLabel: "確定解除",
        modalCode: "FLM-CONFIRM-SYNC",
        onConfirm: () => {
          setSavedSyncCode("");
          lastSyncAt = 0;
          renderSyncUi();
          showToast("已解除雲端同步（本機進度已保留）");
        },
      });
    };
  }
}

async function init() {
  setupInAppBrowserGuard();
  applyHeaderSettings();
  bindEvents();
  bindSyncEvents();
  renderSyncUi();

  screenDebug = initScreenCodeDebugger({
    getContext: () => ({
      tab: activeTab,
      quizState: quiz.viewState,
      commutePlaying: commute.playing,
      libraryFilter: library.filter,
      modalCode: activeModalCode,
      inAppBanner: Boolean($("inapp-banner") && $("inapp-banner").style.display !== "none"),
      audioTag: `${audio.hasPrebuiltAudio(1) ? "MP3" : "TTS"}/${state.settings.accent.toUpperCase()}`,
      syncTag: getSavedSyncCode() ? "D1" : "Local",
    }),
    onToast: showToast,
  });

  syncCommutePatternSelect();

  audio.onManifestLoaded = () => {
    applyHeaderSettings();
    if (activeTab === "commute") prefetchCommuteWindow(commute.idx);
  };
  audio.onSilentHint = (msg) => showToast(msg);
  // 首次點擊即同步解鎖 iOS / macOS Safari 語音引擎
  const unlockOnce = () => {
    audio.unlock();
    document.removeEventListener("touchstart", unlockOnce);
    document.removeEventListener("click", unlockOnce);
  };
  document.addEventListener("touchstart", unlockOnce, { passive: true });
  document.addEventListener("click", unlockOnce);

  if (!audio.isSupported()) {
    showToast("提醒：目前瀏覽器不支援語音合成，請改用 Chrome / Safari / Edge");
  }

  try {
    await refreshHome();
  } catch (err) {
    showToast(`詞庫載入失敗：${err.message}`);
  }

  // 若已綁定同步碼，啟動時靜默與雲端合併一次
  if (getSavedSyncCode()) {
    runCloudSync({ silent: true });
  }

  // 註冊 PWA Service Worker（僅在 http/https 環境）
  if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }
}

init();

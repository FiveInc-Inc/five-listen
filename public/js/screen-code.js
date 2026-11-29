/**
 * 五分聽 FiveListen — 畫面編碼檢視器 (Debug Mode / Screen Code Inspector)
 *
 * 與五分墨（FiveInk）全站一致的操作慣例：
 * - ?debug=1 / ?screen=1 / ?sc=1 / ?screen_code=1 / ?debug / ?screen：開啟角落浮標
 * - ?debug=list / ?screen=list / ?debug=all：開啟浮標並展開全站畫面編碼對照表
 * - ?debug=print / ?screen=print：展開對照表並列印
 * - ?debug=0 / ?screen=0（或點 ✕）：關閉並清除暫存狀態與參數
 *
 * 未啟用時零 DOM 副作用；對外暴露 window.FiveListenScreen。
 */

const SS_ENABLED = "fl_screen_code";
const SS_POS = "fl_screen_pos";
const PARAM_KEYS = ["debug", "screen", "screen_code", "sc"];
const POS_ORDER = ["bl", "tl", "tr", "br"];

export const SCREEN_CATALOG = [
  // 主頁與總覽
  { group: "首頁與總覽", code: "FL-HOME", name: "今日首頁｜五分鐘總覽", target: "#view-home" },

  // 盲聽四選一
  { group: "盲聽四選一", code: "FL-BLIND-01", name: "盲聽四選一｜聽音作答中", target: "#view-blind (作答前)" },
  { group: "盲聽四選一", code: "FL-BLIND-02", name: "盲聽四選一｜揭曉與詳解", target: "#view-blind (#blind-reveal)" },
  { group: "盲聽四選一", code: "FL-BLIND-03", name: "盲聽四選一｜本輪結算與錯題", target: "#view-blind (#blind-summary)" },
  { group: "盲聽四選一", code: "FL-BLIND-00", name: "盲聽四選一｜空題提示", target: "#view-blind (無符合題目)" },

  // 短句語境聽解
  { group: "短句語境聽解", code: "FL-CTX-01", name: "短句語境聽解｜聽句填空作答", target: "#view-context (作答前)" },
  { group: "短句語境聽解", code: "FL-CTX-02", name: "短句語境聽解｜揭曉與例句詳解", target: "#view-context (#context-reveal)" },
  { group: "短句語境聽解", code: "FL-CTX-03", name: "短句語境聽解｜本輪結算與錯題", target: "#view-context (#context-summary)" },
  { group: "短句語境聽解", code: "FL-CTX-00", name: "短句語境聽解｜空題提示", target: "#view-context (無含例句題目)" },

  // 通勤磨耳朵
  { group: "通勤磨耳朵", code: "FL-COMM-01", name: "通勤磨耳朵｜待命與清單設定", target: "#view-commute (未播放/暫停)" },
  { group: "通勤磨耳朵", code: "FL-COMM-02", name: "通勤磨耳朵｜自動連播進行中", target: "#view-commute (播放中)" },

  // 詞庫探索與設定
  { group: "詞庫探索", code: "FL-LIB-01", name: "詞庫探索｜全部／級別詞彙列表", target: "#view-library (all / L1-L6)" },
  { group: "詞庫探索", code: "FL-LIB-02", name: "詞庫探索｜錯題本檢視", target: "#view-library (mistakes)" },
  { group: "詞庫探索", code: "FL-LIB-03", name: "詞庫探索｜重音動名 v./n. 專區", target: "#view-library (stress)" },
  { group: "詞庫探索", code: "FL-LIB-04", name: "詞庫探索｜已精熟詞彙", target: "#view-library (mastered)" },

  // 彈窗與覆蓋層
  { group: "彈窗與覆蓋層", code: "FLM-WORD", name: "單字詳情與發音彈窗", target: "openWordDetail()" },
  { group: "彈窗與覆蓋層", code: "FLM-LICENSE", name: "開源授權與完整版權條款彈窗", target: "#btn-open-licenses modal" },
  { group: "彈窗與覆蓋層", code: "FLM-LINE-SHARE", name: "LINE 分享連結複製彈窗", target: "#btn-share-line modal" },
  { group: "彈窗與覆蓋層", code: "FLM-CONFIRM-SYNC", name: "解除跨裝置同步確認視窗", target: "#btn-sync-unlink confirm" },
  { group: "彈窗與覆蓋層", code: "FLM-CONFIRM-RESET", name: "清除本機進度確認視窗", target: "#btn-reset-progress confirm" },
  { group: "彈窗與覆蓋層", code: "FLM-DIALOG", name: "通用頁內確認／資訊彈窗", target: "openModal / openConfirmModal" },
  { group: "彈窗與覆蓋層", code: "FLM-INAPP", name: "LINE／社群內建瀏覽器跳轉橫幅", target: "#inapp-banner (visible)" },
];

export const SCREEN_BY_CODE = Object.fromEntries(SCREEN_CATALOG.map((item) => [item.code, item]));

/**
 * 解析網址列查詢參數，判斷 Debug Mode 指令。
 * 回傳 { action: 'none' | 'on' | 'off' | 'list' | 'print', key: string | null }
 */
export function parseDebugQuery(search = "") {
  const params = new URLSearchParams(search);
  for (const key of PARAM_KEYS) {
    if (!params.has(key)) continue;
    const val = (params.get(key) || "").trim().toLowerCase();
    if (val === "0" || val === "off" || val === "false") {
      return { action: "off", key };
    }
    if (val === "list" || val === "all") {
      return { action: "list", key };
    }
    if (val === "print") {
      return { action: "print", key };
    }
    return { action: "on", key };
  }
  return { action: "none", key: null };
}

/**
 * 依據目前應用狀態推導畫面編碼與疊加彈窗編碼。
 */
export function resolveScreenInfo(ctx = {}) {
  const {
    tab = "home",
    quizState = "idle", // 'idle' | 'question' | 'reveal' | 'summary' | 'empty'
    commutePlaying = false,
    libraryFilter = "all",
    modalCode = null,
    inAppBanner = false,
    audioTag = "",
    syncTag = "",
  } = ctx;

  let baseCode = "FL-HOME";
  if (tab === "blind") {
    if (quizState === "reveal") baseCode = "FL-BLIND-02";
    else if (quizState === "summary") baseCode = "FL-BLIND-03";
    else if (quizState === "empty") baseCode = "FL-BLIND-00";
    else baseCode = "FL-BLIND-01";
  } else if (tab === "context") {
    if (quizState === "reveal") baseCode = "FL-CTX-02";
    else if (quizState === "summary") baseCode = "FL-CTX-03";
    else if (quizState === "empty") baseCode = "FL-CTX-00";
    else baseCode = "FL-CTX-01";
  } else if (tab === "commute") {
    baseCode = commutePlaying ? "FL-COMM-02" : "FL-COMM-01";
  } else if (tab === "library") {
    if (libraryFilter === "mistakes") baseCode = "FL-LIB-02";
    else if (libraryFilter === "stress") baseCode = "FL-LIB-03";
    else if (libraryFilter === "mastered") baseCode = "FL-LIB-04";
    else baseCode = "FL-LIB-01";
  }

  const overlays = [];
  if (inAppBanner) overlays.push("FLM-INAPP");
  if (modalCode && SCREEN_BY_CODE[modalCode]) overlays.push(modalCode);

  const baseEntry = SCREEN_BY_CODE[baseCode] || { code: baseCode, name: baseCode };
  const codes = [baseCode, ...overlays];
  const names = [baseEntry.name, ...overlays.map((c) => SCREEN_BY_CODE[c]?.name || c)];
  const metaTags = [audioTag, syncTag].filter(Boolean).join(" · ");

  const codeText = codes.join(" / ");
  const nameText = names.join(" → ");
  const copyText = `[${codeText}] ${nameText}${metaTags ? ` (${metaTags})` : ""}`;

  return {
    baseCode,
    overlays,
    codeText,
    nameText,
    metaTags,
    copyText,
  };
}

function escapeHtml(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function buildMarkdownTable() {
  const lines = ["| 分類 | 編碼 | 畫面名稱 | 對應位置 |", "|---|---|---|---|"];
  for (const item of SCREEN_CATALOG) {
    lines.push(`| ${item.group} | \`${item.code}\` | ${item.name} | ${item.target} |`);
  }
  return lines.join("\n");
}

/**
 * 初始化畫面編碼除錯浮標（未帶 debug/screen 參數且未開啟過時零 DOM 副作用）。
 */
export function initScreenCodeDebugger({ getContext, onToast } = {}) {
  let enabled = false;
  let pos = "bl";
  let badgeEl = null;
  let catalogEl = null;
  let lastCopyText = "";

  const query = parseDebugQuery(typeof location !== "undefined" ? location.search : "");
  if (query.action === "off") {
    try {
      sessionStorage.removeItem(SS_ENABLED);
    } catch {
      // ignore
    }
    stripDebugParams();
  } else if (query.action !== "none") {
    enabled = true;
    try {
      sessionStorage.setItem(SS_ENABLED, "1");
    } catch {
      // ignore
    }
  } else {
    try {
      enabled = sessionStorage.getItem(SS_ENABLED) === "1";
    } catch {
      enabled = false;
    }
  }

  try {
    const savedPos = sessionStorage.getItem(SS_POS);
    if (savedPos && POS_ORDER.includes(savedPos)) pos = savedPos;
  } catch {
    // ignore
  }

  function stripDebugParams() {
    if (typeof history === "undefined" || typeof location === "undefined") return;
    try {
      const url = new URL(location.href);
      let changed = false;
      for (const k of PARAM_KEYS) {
        if (url.searchParams.has(k)) {
          url.searchParams.delete(k);
          changed = true;
        }
      }
      if (changed) {
        history.replaceState(null, "", url.pathname + url.search + url.hash);
      }
    } catch {
      // ignore
    }
  }

  async function copyText(txt, okMsg) {
    try {
      await navigator.clipboard.writeText(txt);
      onToast?.(okMsg || `已複製：${txt}`);
    } catch {
      onToast?.(txt);
    }
  }

  function ensureBadge() {
    if (badgeEl || typeof document === "undefined") return;
    badgeEl = document.createElement("aside");
    badgeEl.id = "fl-debug-badge";
    badgeEl.className = `fl-debug-badge pos-${pos}`;
    badgeEl.setAttribute("aria-label", "畫面編碼除錯浮標");
    badgeEl.innerHTML = `
      <button type="button" class="fl-debug-main" id="fl-debug-copy" title="點擊複製畫面編碼">
        <span class="fl-debug-code" id="fl-debug-code">FL-HOME</span>
        <span class="fl-debug-name" id="fl-debug-name">今日首頁｜五分鐘總覽</span>
        <span class="fl-debug-meta" id="fl-debug-meta"></span>
      </button>
      <div class="fl-debug-tools">
        <button type="button" class="fl-debug-ico" id="fl-debug-list" title="展開全站畫面編碼表" aria-label="畫面編碼表">📋</button>
        <button type="button" class="fl-debug-ico" id="fl-debug-pos" title="切換角落位置" aria-label="切換位置">↗</button>
        <button type="button" class="fl-debug-ico" id="fl-debug-close" title="關閉 Debug Mode" aria-label="關閉">✕</button>
      </div>
    `;
    document.body.appendChild(badgeEl);

    badgeEl.querySelector("#fl-debug-copy").onclick = () => {
      const info = resolveScreenInfo(getContext ? getContext() : {});
      copyText(info.copyText, `已複製編碼：${info.codeText}`);
    };
    badgeEl.querySelector("#fl-debug-list").onclick = () => openCatalog(false);
    badgeEl.querySelector("#fl-debug-pos").onclick = () => {
      pos = POS_ORDER[(POS_ORDER.indexOf(pos) + 1) % POS_ORDER.length];
      badgeEl.className = `fl-debug-badge pos-${pos}`;
      try {
        sessionStorage.setItem(SS_POS, pos);
      } catch {
        // ignore
      }
    };
    badgeEl.querySelector("#fl-debug-close").onclick = () => disable();
  }

  function openCatalog(autoPrint = false) {
    if (typeof document === "undefined") return;
    if (!catalogEl) {
      catalogEl = document.createElement("div");
      catalogEl.id = "fl-debug-catalog";
      catalogEl.className = "modal-backdrop open";
      catalogEl.setAttribute("role", "dialog");
      catalogEl.setAttribute("aria-modal", "true");
      catalogEl.innerHTML = `
        <div class="modal-sheet fl-catalog-sheet">
          <div class="modal-head">
            <h3 class="modal-title">五分聽畫面編碼對照表（${SCREEN_CATALOG.length} 項）</h3>
            <button type="button" class="btn btn-sm" id="fl-cat-close">關閉</button>
          </div>
          <div class="search-bar" style="margin-bottom:10px;">
            <input type="search" id="fl-cat-search" placeholder="搜尋編碼或名稱（如 FL-BLIND、錯題、彈窗）" />
          </div>
          <div style="display:flex; gap:8px; flex-wrap:wrap; margin-bottom:12px;">
            <button type="button" class="btn btn-sm" id="fl-cat-copy-all">📋 複製全部 Markdown</button>
            <button type="button" class="btn btn-sm" id="fl-cat-print">🖨 列印對照表</button>
          </div>
          <div id="fl-cat-rows" class="fl-cat-rows"></div>
        </div>
      `;
      document.body.appendChild(catalogEl);

      catalogEl.querySelector("#fl-cat-close").onclick = () => {
        catalogEl.classList.remove("open");
      };
      catalogEl.onclick = (e) => {
        if (e.target === catalogEl) catalogEl.classList.remove("open");
      };
      catalogEl.querySelector("#fl-cat-copy-all").onclick = () => {
        copyText(buildMarkdownTable(), "已複製全站畫面編碼對照表");
      };
      catalogEl.querySelector("#fl-cat-print").onclick = () => window.print();
      catalogEl.querySelector("#fl-cat-search").oninput = (e) => renderCatalogRows(e.target.value);
    }

    catalogEl.classList.add("open");
    renderCatalogRows(catalogEl.querySelector("#fl-cat-search")?.value || "");
    if (autoPrint) {
      setTimeout(() => window.print(), 200);
    }
  }

  function renderCatalogRows(queryStr = "") {
    if (!catalogEl) return;
    const q = queryStr.trim().toLowerCase();
    const current = resolveScreenInfo(getContext ? getContext() : {});
    const activeSet = new Set([current.baseCode, ...current.overlays]);
    const rowsEl = catalogEl.querySelector("#fl-cat-rows");

    const filtered = SCREEN_CATALOG.filter(
      (item) =>
        !q ||
        item.code.toLowerCase().includes(q) ||
        item.name.toLowerCase().includes(q) ||
        item.group.toLowerCase().includes(q) ||
        item.target.toLowerCase().includes(q)
    );

    rowsEl.innerHTML = filtered
      .map(
        (item) => `
        <button type="button" class="fl-cat-row ${activeSet.has(item.code) ? "current" : ""}" data-copy-code="${escapeHtml(item.code)}">
          <span class="fl-cat-code">${escapeHtml(item.code)}</span>
          <span class="fl-cat-body">
            <span class="fl-cat-name">${escapeHtml(item.name)}</span>
            <span class="fl-cat-target">${escapeHtml(item.group)} · ${escapeHtml(item.target)}</span>
          </span>
          ${activeSet.has(item.code) ? `<span class="fl-cat-now">目前</span>` : ""}
        </button>
      `
      )
      .join("");

    rowsEl.querySelectorAll("[data-copy-code]").forEach((btn) => {
      btn.onclick = () => {
        const c = btn.dataset.copyCode;
        const entry = SCREEN_BY_CODE[c];
        copyText(`[${c}] ${entry ? entry.name : c}`, `已複製 [${c}]`);
      };
    });
  }

  function update() {
    const info = resolveScreenInfo(getContext ? getContext() : {});
    if (typeof document !== "undefined") {
      document.documentElement.dataset.screenCode = info.codeText;
    }
    if (!enabled) return info;

    ensureBadge();
    if (badgeEl) {
      badgeEl.querySelector("#fl-debug-code").textContent = info.codeText;
      badgeEl.querySelector("#fl-debug-name").textContent = info.nameText;
      const metaEl = badgeEl.querySelector("#fl-debug-meta");
      metaEl.textContent = info.metaTags;
      metaEl.style.display = info.metaTags ? "block" : "none";
    }
    if (info.copyText !== lastCopyText) {
      lastCopyText = info.copyText;
      console.info("[SCREEN]", info.copyText);
    }
    return info;
  }

  function enable() {
    enabled = true;
    try {
      sessionStorage.setItem(SS_ENABLED, "1");
    } catch {
      // ignore
    }
    update();
  }

  function disable() {
    enabled = false;
    try {
      sessionStorage.removeItem(SS_ENABLED);
    } catch {
      // ignore
    }
    stripDebugParams();
    if (badgeEl) {
      badgeEl.remove();
      badgeEl = null;
    }
    if (catalogEl) {
      catalogEl.classList.remove("open");
    }
  }

  const api = {
    CATALOG: SCREEN_CATALOG,
    isEnabled: () => enabled,
    getCurrent: () => resolveScreenInfo(getContext ? getContext() : {}),
    update,
    enable,
    disable,
    openCatalog,
  };

  if (typeof window !== "undefined") {
    window.FiveListenScreen = api;
  }

  if (enabled) {
    update();
    if (query.action === "list") openCatalog(false);
    else if (query.action === "print") openCatalog(true);
  }

  return api;
}

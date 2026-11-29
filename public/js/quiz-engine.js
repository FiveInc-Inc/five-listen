/**
 * 五分聽 FiveListen — 測驗出題與短句語境挖空引擎
 * 純函式模組：瀏覽器與 Node 單元測試共用。
 */

function primaryPos(posStr = "") {
  return posStr.split("/")[0].replace(/[()]/g, "").trim().toLowerCase();
}

/** 檢查兩組中文釋義是否高度重疊（避免干擾項跟正解同義導致一題多解） */
export function hasMeaningOverlap(zhA = "", zhB = "") {
  const norm = (s) =>
    s
      .split(/[；;、,，\s/]+/)
      .map((x) => x.trim())
      .filter((x) => x.length >= 2);
  const setA = new Set(norm(zhA));
  if (setA.size === 0) return false;
  for (const token of norm(zhB)) {
    if (setA.has(token)) return true;
  }
  return false;
}

/**
 * 洗牌（可傳入確定性 rng 供單元測試用）
 */
export function shuffle(arr, rng = Math.random) {
  const out = arr.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * 產生盲聽四選一選項（同詞性、相近級別優先，並排除同義中文干擾項）。
 * @param {object} target 正解單字物件
 * @param {object[]} pool 同級或全詞庫候選池
 * @param {number} count 選項數量（預設 4）
 * @param {() => number} rng 亂數函式
 */
export function buildBlindChoices(target, pool, count = 4, rng = Math.random) {
  const targetPos = primaryPos(target.p);
  const targetHead = target.h.toLowerCase();

  const samePosSameLevel = [];
  const samePosOther = [];
  const fallback = [];

  for (const w of pool) {
    if (w.id === target.id || w.h.toLowerCase() === targetHead) continue;
    if (!w.zh || !w.zh.trim()) continue;
    if (hasMeaningOverlap(target.zh, w.zh)) continue;

    const p = primaryPos(w.p);
    if (p === targetPos && w.l === target.l) samePosSameLevel.push(w);
    else if (p === targetPos) samePosOther.push(w);
    else fallback.push(w);
  }

  const distractors = [];
  const usedZh = new Set([target.zh]);

  for (const bucket of [samePosSameLevel, samePosOther, fallback]) {
    for (const cand of shuffle(bucket, rng)) {
      if (distractors.length >= count - 1) break;
      if (usedZh.has(cand.zh)) continue;
      if (distractors.some((d) => hasMeaningOverlap(d.zh, cand.zh))) continue;
      usedZh.add(cand.zh);
      distractors.push(cand);
    }
    if (distractors.length >= count - 1) break;
  }

  const choices = [
    { id: target.id, word: target.w, head: target.h, zh: target.zh, pos: target.p, isCorrect: true },
    ...distractors.map((d) => ({
      id: d.id,
      word: d.w,
      head: d.h,
      zh: d.zh,
      pos: d.p,
      isCorrect: false,
    })),
  ];

  return shuffle(choices, rng);
}

/**
 * 將短句例句中的目標單字挖空（用於「短句語境聽解」模式）。
 * 回傳 { maskedEn, highlightedHtmlParts, targetSurface }
 */
export function maskExampleSentence(example) {
  if (!example || !example.en || !example.match) {
    return null;
  }
  const escaped = example.match.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`\\b(${escaped})\\b`, "i");
  const m = example.en.match(re);
  if (!m) {
    return null;
  }
  const surface = m[1];
  const idx = m.index;
  const before = example.en.slice(0, idx);
  const after = example.en.slice(idx + surface.length);

  return {
    before,
    surface,
    after,
    maskedEn: `${before}______${after}`,
  };
}

/**
 * 產生短句語境聽解的四個英文單字選項（優先挑首字母或詞長相近、同詞性的單字增加辨音效果）。
 */
export function buildContextChoices(target, pool, count = 4, rng = Math.random) {
  const targetPos = primaryPos(target.p);
  const targetHead = target.h.toLowerCase();
  const firstLetter = targetHead[0] || "";

  const acousticNear = [];
  const samePos = [];
  const fallback = [];

  for (const w of pool) {
    const wh = w.h.toLowerCase();
    if (w.id === target.id || wh === targetHead) continue;
    const p = primaryPos(w.p);
    const sameInitial = wh[0] === firstLetter && Math.abs(wh.length - targetHead.length) <= 3;
    if (p === targetPos && sameInitial) acousticNear.push(w);
    else if (p === targetPos) samePos.push(w);
    else fallback.push(w);
  }

  const distractors = [];
  const usedHeads = new Set([targetHead]);

  // 刻意混入 1-2 個首字母相近詞 + 其餘同詞性詞，兼顧辨音訓練與合理難度
  const nearPicked = shuffle(acousticNear, rng).slice(0, 2);
  for (const cand of [...nearPicked, ...shuffle(samePos, rng), ...shuffle(fallback, rng)]) {
    if (distractors.length >= count - 1) break;
    const key = cand.h.toLowerCase();
    if (usedHeads.has(key)) continue;
    usedHeads.add(key);
    distractors.push(cand);
  }

  const surface = (target.ex && target.ex.match) || target.h;
  const choices = [
    { id: target.id, label: target.h, surface, zh: target.zh, pos: target.p, isCorrect: true },
    ...distractors.map((d) => ({
      id: d.id,
      label: d.h,
      surface: d.h,
      zh: d.zh,
      pos: d.p,
      isCorrect: false,
    })),
  ];

  return shuffle(choices, rng);
}

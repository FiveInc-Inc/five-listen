/**
 * 五分聽 FiveListen — 間隔重複演算法（改進版 SM-2）
 * 純函式模組：瀏覽器與 Node 單元測試共用。
 *
 * 評分等級 (quality):
 *   1 = 聽不懂 / 答錯（立刻打回重練，加入錯題本）
 *   3 = 重播多次才聽懂 / 勉強答對（短間隔複習）
 *   4 = 一次聽懂 / 正常答對（標準遺忘曲線推進）
 *   5 = 秒聽反射 / 非常熟悉（加速拉長間隔）
 */

export const DAY_MS = 24 * 60 * 60 * 1000;

export function createInitialCard(now = Date.now()) {
  return {
    reps: 0,
    intervalDays: 0,
    ease: 2.5,
    dueAt: now,
    lastReviewedAt: 0,
    lapses: 0,
    streakCorrect: 0,
    mistake: false,
  };
}

/**
 * 依據本次作答表現更新單字記憶卡片。
 * @param {object | undefined} prev 現有卡片（若無代表新字）
 * @param {1 | 3 | 4 | 5} quality 評分
 * @param {number} now 毫秒時間戳
 */
export function reviewCard(prev, quality, now = Date.now()) {
  const card = { ...createInitialCard(now), ...(prev || {}) };
  const q = Math.max(1, Math.min(5, Math.round(quality)));

  let { reps, intervalDays, ease, lapses, streakCorrect, mistake } = card;

  if (q < 3) {
    // 聽錯或聽不懂：歸零連對次數、加入錯題本、短時間後再複習（10 分鐘後到期）
    reps = 0;
    intervalDays = 0;
    lapses += 1;
    streakCorrect = 0;
    mistake = true;
    ease = Math.max(1.3, +(ease - 0.2).toFixed(2));
    return {
      reps,
      intervalDays,
      ease,
      dueAt: now + 10 * 60 * 1000,
      lastReviewedAt: now,
      lapses,
      streakCorrect,
      mistake,
    };
  }

  // 答對：推進間隔
  if (reps === 0) {
    intervalDays = q === 5 ? 3 : 1;
  } else if (reps === 1) {
    intervalDays = q === 5 ? 6 : q === 4 ? 4 : 2;
  } else {
    const mult = q === 3 ? 0.85 : q === 5 ? 1.25 : 1.0;
    intervalDays = Math.max(1, Math.round(intervalDays * ease * mult));
  }

  reps += 1;
  streakCorrect += 1;
  // 連續答對 2 次自動移出錯題本
  if (mistake && streakCorrect >= 2) {
    mistake = false;
  }

  // 標準 SM-2 ease 更新公式
  ease = +(ease + (0.1 - (5 - q) * (0.08 + (5 - q) * 0.02))).toFixed(2);
  if (ease < 1.3) ease = 1.3;
  if (ease > 3.0) ease = 3.0;

  return {
    reps,
    intervalDays,
    ease,
    dueAt: now + intervalDays * DAY_MS,
    lastReviewedAt: now,
    lapses,
    streakCorrect,
    mistake,
  };
}

/** 判斷單字目前熟練度狀態 */
export function getMasteryState(card) {
  if (!card || card.lastReviewedAt === 0) return "new";
  if (card.mistake) return "mistake";
  if (card.intervalDays >= 14 && card.reps >= 3) return "mastered";
  return "learning";
}

/** 判斷卡片是否已到期需要複習 */
export function isDue(card, now = Date.now()) {
  if (!card || card.lastReviewedAt === 0) return false;
  return card.dueAt <= now;
}

/**
 * 依今日配額組出練習佇列：
 * 優先順序：1. 錯題到期 -> 2. 一般到期複習 -> 3. 新字（上限 dailyNewLimit）
 */
export function buildSessionQueue(words, progressMap, options = {}) {
  const {
    now = Date.now(),
    sessionSize = 15,
    dailyNewLimit = 10,
    onlyMistakes = false,
    onlyDue = false,
    onlyStressShift = false,
    requireExample = false,
  } = options;

  let pool = words;
  if (requireExample) {
    pool = pool.filter((w) => w.ex && w.ex.en && w.ex.match);
  }
  if (onlyStressShift) {
    pool = pool.filter((w) => w.ss || w.vn);
  }

  const mistakesDue = [];
  const mistakesOther = [];
  const dueCards = [];
  const newWords = [];
  const fallbackWords = [];

  for (const w of pool) {
    const card = progressMap[w.id];
    if (!card || card.lastReviewedAt === 0) {
      newWords.push(w);
    } else if (card.mistake) {
      if (card.dueAt <= now) mistakesDue.push({ w, due: card.dueAt });
      else mistakesOther.push({ w, due: card.dueAt });
    } else if (card.dueAt <= now) {
      dueCards.push({ w, due: card.dueAt });
    } else {
      fallbackWords.push({ w, due: card.dueAt });
    }
  }

  mistakesDue.sort((a, b) => a.due - b.due);
  mistakesOther.sort((a, b) => a.due - b.due);
  dueCards.sort((a, b) => a.due - b.due);
  fallbackWords.sort((a, b) => a.due - b.due);

  if (onlyMistakes) {
    return [...mistakesDue.map((x) => x.w), ...mistakesOther.map((x) => x.w)].slice(0, sessionSize);
  }

  if (onlyDue) {
    return [...mistakesDue.map((x) => x.w), ...dueCards.map((x) => x.w)].slice(0, sessionSize);
  }

  const queue = [];
  for (const x of mistakesDue) {
    if (queue.length >= sessionSize) break;
    queue.push(x.w);
  }
  for (const x of dueCards) {
    if (queue.length >= sessionSize) break;
    queue.push(x.w);
  }
  let addedNew = 0;
  for (const w of newWords) {
    if (queue.length >= sessionSize || addedNew >= dailyNewLimit) break;
    queue.push(w);
    addedNew += 1;
  }
  // 若還有空位，補入其餘錯題或最早快到期的複習詞
  for (const x of mistakesOther) {
    if (queue.length >= sessionSize) break;
    queue.push(x.w);
  }
  for (const w of newWords.slice(addedNew)) {
    if (queue.length >= sessionSize) break;
    queue.push(w);
  }
  for (const x of fallbackWords) {
    if (queue.length >= sessionSize) break;
    queue.push(x.w);
  }

  return queue;
}

/** 計算指定詞庫的整體統計 */
export function computeStats(words, progressMap, now = Date.now()) {
  let mastered = 0;
  let learning = 0;
  let mistakes = 0;
  let due = 0;
  let unseen = 0;

  for (const w of words) {
    const card = progressMap[w.id];
    const st = getMasteryState(card);
    if (st === "new") unseen += 1;
    else if (st === "mastered") mastered += 1;
    else if (st === "mistake") mistakes += 1;
    else learning += 1;

    if (isDue(card, now)) due += 1;
  }

  return {
    total: words.length,
    mastered,
    learning,
    mistakes,
    due,
    unseen,
    studied: words.length - unseen,
  };
}

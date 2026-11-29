/**
 * 五分聽 FiveListen — 分級詞彙資料載入與搜尋快取層
 */

export class DataStore {
  constructor() {
    this.meta = null;
    this.levels = new Map(); // level(1..6) -> WordItem[]
    this.byId = new Map();
  }

  async loadMeta() {
    if (this.meta) return this.meta;
    const res = await fetch("data/meta.json");
    if (!res.ok) throw new Error(`無法載入詞庫總覽 (${res.status})`);
    this.meta = await res.json();
    return this.meta;
  }

  async loadLevel(level) {
    const lvl = Number(level);
    if (this.levels.has(lvl)) return this.levels.get(lvl);
    const res = await fetch(`data/level-${lvl}.json`);
    if (!res.ok) throw new Error(`無法載入 Level ${lvl} 詞庫 (${res.status})`);
    const items = await res.json();
    this.levels.set(lvl, items);
    for (const item of items) {
      this.byId.set(item.id, item);
    }
    return items;
  }

  async loadLevels(levelList) {
    const chunks = await Promise.all(levelList.map((l) => this.loadLevel(l)));
    return chunks.flat();
  }

  async loadAll() {
    return this.loadLevels([1, 2, 3, 4, 5, 6]);
  }

  /** 若 6 級皆已載入快取，同步回傳全部詞彙（保留 Safari 點擊手勢同步播音） */
  getAllCached() {
    if (this.levels.size < 6) return null;
    const out = [];
    for (let lvl = 1; lvl <= 6; lvl++) {
      const chunk = this.levels.get(lvl);
      if (!chunk) return null;
      out.push(...chunk);
    }
    return out;
  }

  /** 依使用者的範圍代碼載入對應詞彙清單 */
  async loadScope(scope) {
    if (scope === "l14") return this.loadLevels([1, 2, 3, 4]);
    if (scope === "all" || scope === "mistakes" || scope === "stress") {
      return this.loadAll();
    }
    const lvl = Number(scope);
    if (lvl >= 1 && lvl <= 6) {
      return this.loadLevel(lvl);
    }
    return this.loadLevels([1, 2, 3, 4]);
  }

  getById(id) {
    return this.byId.get(id) || null;
  }
}

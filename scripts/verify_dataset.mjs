#!/usr/bin/env node
/**
 * 驗證 public/data/ 產出的 CEEC-111 分級詞彙資料完整性與品質
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { maskExampleSentence } from "../public/js/quiz-engine.js";

const dataDir = path.resolve("public/data");
const meta = JSON.parse(fs.readFileSync(path.join(dataDir, "meta.json"), "utf8"));

assert.equal(meta.totalEntries, 5862, `預期總詞條數 5862，實際 ${meta.totalEntries}`);
assert.equal(meta.levels.length, 6, "應包含 Level 1–6 六個級別");
assert.equal(meta.appendix.length, 10, "應包含 10 大類官方附錄");

const seenIds = new Set();
let totalCount = 0;
let zhCount = 0;
let ipaCount = 0;
let exCount = 0;
let badMaskCount = 0;

for (let lvl = 1; lvl <= 6; lvl++) {
  const items = JSON.parse(fs.readFileSync(path.join(dataDir, `level-${lvl}.json`), "utf8"));
  assert.ok(items.length >= 970, `Level ${lvl} 筆數異常過少: ${items.length}`);
  for (const item of items) {
    assert.ok(!seenIds.has(item.id), `重複 ID: ${item.id}`);
    seenIds.add(item.id);
    assert.equal(item.l, lvl, `級別標記不符: ${item.id}`);
    assert.ok(item.w && item.h && Array.isArray(item.f) && item.f.length >= 1, `欄位缺漏: ${item.id}`);
    assert.ok(item.zh && item.zh.trim().length > 0, `缺少繁體中文釋義: ${item.id} (${item.w})`);

    totalCount += 1;
    zhCount += 1;
    if (item.ipa) ipaCount += 1;
    if (item.ex) {
      exCount += 1;
      assert.ok(item.ex.en && item.ex.zh && item.ex.match, `例句欄位不完整: ${item.id}`);
      const masked = maskExampleSentence(item.ex);
      if (!masked) badMaskCount += 1;
    }
  }
}

assert.equal(totalCount, 5862, `六級加總應為 5862，實際 ${totalCount}`);
assert.equal(zhCount, 5862, "繁體中文覆蓋率須達 100%");
assert.ok(ipaCount / totalCount >= 0.99, `音標覆蓋率過低: ${ipaCount}/${totalCount}`);
assert.ok(exCount / totalCount >= 0.80, `例句覆蓋率過低: ${exCount}/${totalCount}`);
assert.equal(badMaskCount, 0, `有 ${badMaskCount} 筆例句無法正確挖空`);

console.log(
  `[verify-data] PASS: ${totalCount} 詞條 | 中文 100% | 音標 ${((ipaCount / totalCount) * 100).toFixed(2)}% | 自然例句 ${exCount} 筆 | 挖空檢查 0 異常`
);

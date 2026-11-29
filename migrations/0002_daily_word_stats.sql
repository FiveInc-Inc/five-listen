-- 五分聽 FiveListen — 全台匿名學習熱度與每日聽力統計（免帳號、零個資）
-- 隱私設計：僅存台灣日期 (YYYY-MM-DD)、詞條編號 (word_id) 與匿名累加次數；
-- 不存 IP、不存裝置 ID、不存任何可識別個人之資料。

CREATE TABLE IF NOT EXISTS daily_word_stats (
  date TEXT NOT NULL,
  word_id TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  mistake_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (date, word_id)
);

CREATE INDEX IF NOT EXISTS idx_daily_word_stats_date_count
  ON daily_word_stats (date, count DESC);

CREATE INDEX IF NOT EXISTS idx_daily_word_stats_date_mistake
  ON daily_word_stats (date, mistake_count DESC);

CREATE TABLE IF NOT EXISTS daily_totals (
  date TEXT PRIMARY KEY,
  quiz_count INTEGER NOT NULL DEFAULT 0,
  commute_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

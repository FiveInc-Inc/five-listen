-- 五分聽 FiveListen — 獨立 D1 跨裝置匿名同步資料表
-- 隱私設計：不存 Email、不存真實姓名、不存 IP、不存明文同步碼；
-- 僅存同步碼的 SHA-256 雜湊 (sync_hash) 與學習進度 JSON 快照。

CREATE TABLE IF NOT EXISTS sync_profiles (
  sync_hash TEXT PRIMARY KEY,
  payload_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sync_profiles_updated_at
  ON sync_profiles (updated_at);

-- 五分聽 FiveListen — 今日全台一起練人數（每日去重、零個資）
-- 隱私設計：前端依台灣時區（UTC+8）每日隨機產生臨時 token（隔日自動換新）；
-- 後端僅存 SHA-256(date + ":" + token) 前 24 hex 字元，不存 IP、不存裝置 ID、跨日不可追蹤。

CREATE TABLE IF NOT EXISTS daily_learners (
  date TEXT NOT NULL,
  learner_hash TEXT NOT NULL,
  PRIMARY KEY (date, learner_hash)
);

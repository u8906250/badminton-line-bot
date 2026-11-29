-- 場次、抽籤紀錄的封存（2026-11-16）。既有資料庫執行一次；全新安裝用 schema.sql，不需要執行。
--   npx wrangler d1 execute badminton --remote --file=migrations/007_archive.sql
-- 封存只是不顯示在管理頁面的列表（收到最下面），資料、記帳都不變；NULL = 沒封存。
ALTER TABLE sessions ADD COLUMN archived_at TEXT;
ALTER TABLE draws ADD COLUMN archived_at TEXT;

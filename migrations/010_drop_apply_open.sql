-- 臨時報名申請改成每一場各自的連結（2026-11-16）：場次報名中就收申請，不再需要整個球團的開關。
-- 既有資料庫執行一次（009 加過這個欄位的）；全新安裝用 schema.sql，不需要執行。
--   npx wrangler d1 execute badminton --remote --file=migrations/010_drop_apply_open.sql
ALTER TABLE clubs DROP COLUMN apply_open;

-- 季期封存、個人季費（2026-11-16）。既有資料庫執行一次；全新安裝用 schema.sql，不需要執行。
--   npx wrangler d1 execute badminton --remote --file=migrations/008_season_archive_fee.sql
-- seasons.archived_at：封存只是收到「季打」頁最下面；NULL = 沒封存。
-- season_members.fee_amount：管理員調整的個人季費；NULL = 用季期的季費（原本的行為）。
ALTER TABLE seasons ADD COLUMN archived_at TEXT;
ALTER TABLE season_members ADD COLUMN fee_amount INTEGER;

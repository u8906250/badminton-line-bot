-- 季期綁在每週時段上（2026-11-16）：季打成員只佔那個時段的場次，不同時段可以各有各的季期、季打名單、季費。
-- 既有資料庫執行一次；全新安裝用 schema.sql，不需要執行。
--   npx wrangler d1 execute badminton --remote --file=migrations/011_season_schedule.sql
-- 只有一個時段的球團：既有季期綁到那個時段（行為和之前完全一樣）。
-- 有多個時段的球團：分不出是哪個時段的，留 NULL = 所有時段共用（和之前一樣），由管理員之後自己決定。
ALTER TABLE seasons ADD COLUMN schedule_id TEXT REFERENCES schedules(id);
UPDATE seasons SET schedule_id = (SELECT id FROM schedules sc WHERE sc.club_id = seasons.club_id)
 WHERE schedule_id IS NULL AND (SELECT COUNT(*) FROM schedules sc WHERE sc.club_id = seasons.club_id) = 1;

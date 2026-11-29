-- 臨打費不分男女（2026-11-29）：新版部署之後執行一次，刪掉不再用的男女欄位。
--   npx wrangler d1 execute badminton --remote --file=migrations/013_drop_gender.sql
-- 刪之前再搬一次（012 到部署新版之間，舊版程式可能又寫進了選女生的報名）。
UPDATE registrations SET fee_amount = (
    SELECT c.casual_fee_female FROM sessions s JOIN clubs c ON c.id = s.club_id WHERE s.id = registrations.session_id)
 WHERE gender = 'F' AND fee_amount IS NULL
   AND (SELECT c.casual_fee_female FROM sessions s JOIN clubs c ON c.id = s.club_id WHERE s.id = registrations.session_id) IS NOT NULL;
UPDATE applications SET fee_amount = (SELECT casual_fee_female FROM clubs WHERE id = applications.club_id)
 WHERE gender = 'F' AND fee_amount IS NULL;

ALTER TABLE registrations DROP COLUMN gender;
ALTER TABLE applications DROP COLUMN gender;
ALTER TABLE clubs DROP COLUMN casual_fee_female;

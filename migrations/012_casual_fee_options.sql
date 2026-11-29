-- 臨打費改成「多個價錢」（2026-11-29）：不分男女，管理員設定幾個價錢（可以加說明），報名時選、點名時可改。
-- 既有資料庫執行一次；全新安裝用 schema.sql，不需要執行。這一步只加欄位、搬資料，舊版程式照樣能跑。
--   npx wrangler d1 execute badminton --remote --file=migrations/012_casual_fee_options.sql
-- 部署新版之後再執行 013 刪掉男女的欄位。

ALTER TABLE clubs ADD COLUMN casual_fees TEXT;
-- 原本的臨打費當第一個（預設）；有另外設女生臨打費、而且不一樣的，當第二個價錢
UPDATE clubs SET casual_fees = CASE
  WHEN casual_fee_female IS NOT NULL AND casual_fee_female <> casual_fee
    THEN json_array(json_object('amount', casual_fee, 'label', NULL), json_object('amount', casual_fee_female, 'label', NULL))
  ELSE json_array(json_object('amount', casual_fee, 'label', NULL)) END
 WHERE casual_fees IS NULL;

-- 報名時選了女生、金額還沒填的：把當時的女生臨打費寫進金額，點名收費與記帳的金額不變
UPDATE registrations SET fee_amount = (
    SELECT c.casual_fee_female FROM sessions s JOIN clubs c ON c.id = s.club_id WHERE s.id = registrations.session_id)
 WHERE gender = 'F' AND fee_amount IS NULL
   AND (SELECT c.casual_fee_female FROM sessions s JOIN clubs c ON c.id = s.club_id WHERE s.id = registrations.session_id) IS NOT NULL;

-- 臨時申請：選的價錢記在 fee_amount（取代 gender）
ALTER TABLE applications ADD COLUMN fee_amount INTEGER;
UPDATE applications SET fee_amount = (SELECT casual_fee_female FROM clubs WHERE id = applications.club_id)
 WHERE gender = 'F' AND fee_amount IS NULL;

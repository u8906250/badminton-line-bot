-- 臨時報名申請（2026-11-16）。既有資料庫執行一次；全新安裝用 schema.sql，不需要執行。
--   npx wrangler d1 execute badminton --remote --file=migrations/009_apply.sql
-- clubs.apply_open 預設 0：公開的申請頁關著，由管理員在「管理 → 申請」打開。新的資料表和 schema.sql 相同。
ALTER TABLE clubs ADD COLUMN apply_open INTEGER NOT NULL DEFAULT 0;
-- 先跑過新版 db:init 的資料庫已經有 014 之後的新表（這時一定是空的），刪掉照當時的樣子建，後面的檔案才接得上
DROP TABLE IF EXISTS application_messages;
DROP TABLE IF EXISTS applications;

-- 臨時報名申請（apply.ts）：不在 LINE 群組裡的人用公開連結申請某一場臨打，不用 LINE 登入，
-- 和管理員在網頁上來回留言（不經過 LINE），管理員按「確認加入」才報名。
-- 申請人：第一次申請時發一把隨機金鑰，存在他手機的瀏覽器和專屬連結裡；資料庫只存雜湊。
CREATE TABLE IF NOT EXISTS applicants (
  id TEXT PRIMARY KEY,                               -- 'apl_xxxxxxxx'
  club_id TEXT NOT NULL REFERENCES clubs(id),
  key_hash TEXT NOT NULL UNIQUE,                     -- 金鑰的 SHA-256
  name TEXT NOT NULL,
  user_id TEXT REFERENCES users(line_user_id),       -- 第一次被確認加入時建立的 ext_ 使用者（不加入 club_members）；NULL = 還沒被確認過
  ip_hash TEXT,                                      -- 建立時的來源（加了金鑰的雜湊），擋同一個來源大量申請
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_applicants_club ON applicants(club_id, created_at);

-- 一次申請 = 申請人想打的某一場。同一個人同一場只能有一筆進行中（等待確認或已確認）的申請。
CREATE TABLE IF NOT EXISTS applications (
  id TEXT PRIMARY KEY,                               -- 'ap_xxxxxxxx'
  club_id TEXT NOT NULL REFERENCES clubs(id),
  applicant_id TEXT NOT NULL REFERENCES applicants(id),
  session_id TEXT NOT NULL REFERENCES sessions(id),
  gender TEXT CHECK (gender IN ('M','F')),           -- 申請時選的臨打費（男女不同價時才有），確認時帶進報名
  level INTEGER CHECK (level BETWEEN 1 AND 18),      -- 申請時填的程度
  status TEXT NOT NULL CHECK (status IN ('pending','accepted','declined','withdrawn')),
  registration_id TEXT,                              -- 確認加入後的那筆報名
  decided_by TEXT,                                   -- 確認或婉拒的管理員
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,                          -- 最後一次有動靜（留言、狀態改變），管理頁面依這個排
  admin_read_id INTEGER NOT NULL DEFAULT 0,          -- 管理員看過的最後一則留言 id（之後申請人的留言算新留言）
  applicant_read_id INTEGER NOT NULL DEFAULT 0       -- 申請人看過的最後一則留言 id
);
CREATE INDEX IF NOT EXISTS idx_applications_club ON applications(club_id, status, updated_at);
CREATE INDEX IF NOT EXISTS idx_applications_applicant ON applications(applicant_id);
CREATE INDEX IF NOT EXISTS idx_applications_session ON applications(session_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_applications_open ON applications(applicant_id, session_id)
  WHERE status IN ('pending', 'accepted');

CREATE TABLE IF NOT EXISTS application_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  application_id TEXT NOT NULL REFERENCES applications(id),
  author TEXT NOT NULL CHECK (author IN ('applicant','admin','system')),
  author_id TEXT,                                    -- 留言的管理員；申請人與系統訊息是 NULL
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_application_messages ON application_messages(application_id, id);

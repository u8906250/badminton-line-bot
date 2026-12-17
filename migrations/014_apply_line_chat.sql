-- 臨時報名申請改成在 LINE 聊天室對話（2026-12-17）。既有資料庫執行一次；全新安裝用 schema.sql，不需要執行。
--   npx wrangler d1 execute badminton --remote --file=migrations/014_apply_line_chat.sql
-- 注意：會刪掉網頁版的申請與留言再重建（申請人改用 LINE 帳號認人，舊資料沒有 LINE 帳號、對不起來）。
-- 執行前先確認 applications 是空的，或裡面的申請都處理完了。
-- 另外加 club_members.notify_apply：管理員自己選要不要收新申請的私訊，預設不收。
ALTER TABLE club_members ADD COLUMN notify_apply INTEGER NOT NULL DEFAULT 0;

DROP TABLE IF EXISTS application_messages;
DROP TABLE IF EXISTS applications;
DROP TABLE IF EXISTS applicants;

-- 臨時報名申請（apply.ts）：不在 LINE 群組裡的人從某一場的公開連結打開官方帳號的聊天室申請那一場臨打（場次報名中才收），
-- 之後直接在聊天室和管理員對話（管理員在管理頁回覆），管理員按「確認加入」才報名。
-- 一次申請 = 申請人想打的某一場。同一個人同一場只能有一筆進行中（等待確認或已確認）的申請。
CREATE TABLE IF NOT EXISTS applications (
  id TEXT PRIMARY KEY,                               -- 'ap_xxxxxxxx'
  club_id TEXT NOT NULL REFERENCES clubs(id),
  user_id TEXT NOT NULL REFERENCES users(line_user_id), -- 申請人的 LINE（不加入 club_members）
  session_id TEXT NOT NULL REFERENCES sessions(id),
  status TEXT NOT NULL CHECK (status IN ('pending','accepted','declined','withdrawn')),
  registration_id TEXT,                              -- 確認加入後的那筆報名
  decided_by TEXT,                                   -- 確認或婉拒的管理員
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,                          -- 最後一次有動靜（留言、狀態改變），管理頁面依這個排
  admin_read_id INTEGER NOT NULL DEFAULT 0           -- 管理員看過的最後一則留言 id（之後申請人的留言算新留言）
);
CREATE INDEX IF NOT EXISTS idx_applications_club ON applications(club_id, status, updated_at);
CREATE INDEX IF NOT EXISTS idx_applications_user ON applications(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_applications_session ON applications(session_id);
CREATE INDEX IF NOT EXISTS idx_applications_registration ON applications(registration_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_applications_open ON applications(user_id, session_id)
  WHERE status IN ('pending', 'accepted');

CREATE TABLE IF NOT EXISTS application_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  application_id TEXT NOT NULL REFERENCES applications(id),
  author TEXT NOT NULL CHECK (author IN ('applicant','admin','system')),
  author_id TEXT,                                    -- 留言的管理員；申請人與系統訊息是 NULL
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  send_error TEXT                                    -- 管理員留言、系統通知傳到對方 LINE 失敗的原因（例如推播額度用完）；NULL = 送出了或不用送
);
CREATE INDEX IF NOT EXISTS idx_application_messages ON application_messages(application_id, id);

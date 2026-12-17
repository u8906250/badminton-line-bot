// 私訊一個人（臨時報名的申請人、收新申請通知的管理員）。申請人的部分：他們不在球團的群組裡，群組通知看不到，所以遞補、取消這些事要另外傳到他和官方帳號的聊天室。
// 主動傳一次算 1 則推播額度。單獨一個檔案：apply.ts 和 notify.ts 都要用。

import type { Club, Env, Session } from './types';
import { push, text } from './line';
import { formatLocal, iso } from './time';

/** 推播給一個人（1 則額度）。送出了回傳 null，失敗回傳給管理員看的原因。對方封鎖官方帳號時 LINE 一樣回成功，看不出來。 */
export async function pushToUser(env: Env, userId: string, message: string): Promise<string | null> {
  try {
    await push(env, userId, [text(message)]);
    return null;
  } catch (e) {
    console.error('push to user failed', e);
    return /monthly limit/i.test(String(e)) ? '本月 LINE 推播額度用完了' : 'LINE 傳送失敗';
  }
}

export const addMessage = (
  env: Env,
  applicationId: string,
  author: 'applicant' | 'admin' | 'system',
  authorId: string | null,
  body: string,
  now: number,
  sendError: string | null = null,
) =>
  env.DB.prepare('INSERT INTO application_messages (application_id, author, author_id, body, created_at, send_error) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(applicationId, author, authorId, body, iso(now), sendError);

async function notify(env: Env, club: Club, s: Session, apps: { id: string; user_id: string }[], what: string): Promise<void> {
  for (const a of apps) {
    const err = await pushToUser(env, a.user_id, `${club.name} ${formatLocal(Date.parse(s.start_at), club.timezone)}：${what}`);
    await addMessage(env, a.id, 'system', null, what, Date.now(), err).run();
  }
}

/** 某一筆報名有變動（遞補、退回候補、被管理員取消）：是申請進來的人就通知他，其他人不做事。失敗不影響報名結果。 */
export async function noticeRegistration(env: Env, club: Club, s: Session, registrationId: string, what: string): Promise<void> {
  try {
    const { results } = await env.DB.prepare(`SELECT id, user_id FROM applications WHERE registration_id = ? AND status = 'accepted'`)
      .bind(registrationId)
      .all<{ id: string; user_id: string }>();
    await notify(env, club, s, results, what);
  } catch (e) {
    console.error('applicant notice failed', e);
  }
}

/** 整場取消：通知這一場等待確認和已確認的申請人。 */
export async function noticeSession(env: Env, club: Club, s: Session, what: string): Promise<void> {
  try {
    const { results } = await env.DB.prepare(`SELECT id, user_id FROM applications WHERE session_id = ? AND status IN ('pending', 'accepted')`)
      .bind(s.id)
      .all<{ id: string; user_id: string }>();
    await notify(env, club, s, results, what);
  } catch (e) {
    console.error('applicant notice failed', e);
  }
}

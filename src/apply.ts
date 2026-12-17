// 臨時報名申請：不在 LINE 群組裡的人打開某一場的公開連結（apply?club=…&s=<場次 id>，管理員在「管理 → 場次」每一場的
// 「臨時申請」複製），按「用 LINE 申請」就打開官方帳號的聊天室、訊息已經打好，送出就是申請。之後他在聊天室打的字會
// 轉進這筆申請，管理員在管理頁回覆、確認加入或婉拒，再推播到他的 LINE。場次報名中才收申請。
// 申請人用 LINE 帳號認人，不加入球團成員；報名走和管理員代報名同一套（名額判斷在單一 SQL 內）。
// 額度：申請人傳訊息之後的自動回覆用 reply，不計費；管理員回覆、確認、婉拒、遞補通知是推播，每次 1 則。

import type { Club, Env, FeeOption, Registration, Session } from './types';
import { UserError, isAdmin } from './types';
import { audit, getRole, getUser, upsertUser } from './db';
import { getUserProfile } from './line';
import * as svc from './service';
import type { QueueResult } from './service';
import { addMessage, pushToUser } from './applychat';
import { faqAnswer, faqClubs, faqTopics } from './faq';
import { liffUrl, pushPromoted, sessionLabel } from './notify';
import { iso, localDate } from './time';

export type ApplicationStatus = 'pending' | 'accepted' | 'declined' | 'withdrawn';

/** 公開的入口，要有限制：一個人同時等確認的、整個球團等確認的、一個人一天申請幾次（取消了再申請也算，每次都會通知管理員）、留言頻率。 */
export const LIMITS = { message: 500, pendingPerUser: 3, pendingPerClub: 30, perUserPerDay: 5, messagesPerHour: 30 };

/** 場次結束多久之後，聊天室的話就不再算在那筆申請裡。 */
const CHAT_AFTER_MS = 7 * 86_400_000;

interface ApplicationRow {
  id: string;
  club_id: string;
  user_id: string;
  session_id: string;
  status: ApplicationStatus;
  registration_id: string | null;
}

export interface ApplyMessage {
  id: number;
  author: 'applicant' | 'admin' | 'system';
  /** 留言的管理員是誰 */
  authorName: string | null;
  body: string;
  createdAt: string;
  /** 沒傳到對方 LINE 的原因；null = 送出了或不用送 */
  sendError: string | null;
}

export interface ApplySession {
  id: string;
  startAt: string;
  endAt: string;
  venue: string | null;
  courtNo: string | null;
  status: Session['status'];
  cancelReason: string | null;
}

/** 確認加入之後那筆報名現在的樣子（可能後來被取消、或從候補遞補成正取）。 */
export interface RegState {
  status: 'confirmed' | 'waitlist' | 'cancelled';
  position: number | null;
}

export interface ApplyInfo {
  club: { name: string; timezone: string; casualFee: number; casualFees: FeeOption[]; rules: string | null };
  /** 連結指定的那一場（?s=），附名額與開放報名的時間；沒指定或找不到是 null。status = 'open' 而且還沒開打才收申請 */
  session: (ApplySession & { capacity: number; confirmed: number; waitlist: number; regOpenAt: string }) | null;
  /** 打開聊天室時幫他打好的字 */
  text: string | null;
}

// ---------- 小工具 ----------

async function getClub(env: Env, clubId: string): Promise<Club> {
  const club = await env.DB.prepare('SELECT * FROM clubs WHERE id = ?').bind(clubId).first<Club>();
  if (!club) throw new UserError('找不到這個球團，請確認連結是否正確');
  return club;
}

async function getApplication(env: Env, clubId: string, id: string): Promise<ApplicationRow> {
  const a = await env.DB.prepare('SELECT * FROM applications WHERE id = ? AND club_id = ?').bind(id, clubId).first<ApplicationRow>();
  if (!a) throw new UserError('找不到這筆申請');
  return a;
}

const getSession = async (env: Env, id: string): Promise<Session> =>
  (await env.DB.prepare('SELECT * FROM sessions WHERE id = ?').bind(id).first<Session>())!;

type SessionCols = Pick<Session, 'id' | 'start_at' | 'end_at' | 'venue' | 'court_no' | 'status' | 'cancel_reason'>;
const sessionDto = (s: SessionCols): ApplySession => ({
  id: s.id,
  startAt: s.start_at,
  endAt: s.end_at,
  venue: s.venue,
  courtNo: s.court_no,
  status: s.status,
  cancelReason: s.cancel_reason,
});

async function regState(env: Env, regId: string | null): Promise<RegState | null> {
  if (!regId) return null;
  const reg = await env.DB.prepare('SELECT * FROM registrations WHERE id = ?').bind(regId).first<Registration>();
  if (!reg || reg.status === 'cancelled' || reg.status === 'leave') return { status: 'cancelled', position: null };
  if (reg.status === 'confirmed') return { status: 'confirmed', position: null };
  return { status: 'waitlist', position: await svc.waitlistPosition(env.DB, reg) };
}

const where = (s: Session): string => [s.venue, s.court_no].filter(Boolean).join(' ');

// ---------- 公開頁面 ----------

/** 聊天室裡的申請訊息：前面給人看，括號裡的場次 id 給程式認（APPLY_TEXT）；後面可以再接想說的話。 */
export const applyText = (club: Club, s: Session): string => `申請臨打 ${sessionLabel(club, s)} [${s.id}]`;
const APPLY_TEXT = /^申請臨打[^[\]]*\[([A-Za-z0-9_-]{1,64})\]([\s\S]*)$/;

/** 公開頁面要的資料：球團、連結指定的那一場（名額、狀態）。不公開名單。 */
export async function applyInfo(env: Env, clubId: string, sessionId: string | null): Promise<ApplyInfo> {
  const club = await getClub(env, clubId);
  const s = await env.DB.prepare(
    `SELECT s.*,
            (SELECT COUNT(*) FROM registrations r WHERE r.session_id = s.id AND r.status = 'confirmed') AS confirmed,
            (SELECT COUNT(*) FROM registrations r WHERE r.session_id = s.id AND r.status = 'waitlist') AS waitlist
     FROM sessions s WHERE s.id = ?1 AND s.club_id = ?2`,
  )
    .bind(sessionId ?? '', club.id)
    .first<Session & { confirmed: number; waitlist: number }>();
  return {
    club: { name: club.name, timezone: club.timezone, casualFee: club.casual_fee, casualFees: svc.feeOptions(club), rules: club.rules },
    session: s ? { ...sessionDto(s), capacity: s.capacity, confirmed: s.confirmed, waitlist: s.waitlist, regOpenAt: s.reg_open_at } : null,
    text: s ? applyText(club, s) : null,
  };
}

/** 打開官方帳號聊天室、帶好文字的網址（手機的 LINE 才支援，電腦版沒有）。 */
export const lineChatUrl = (basicId: string, message: string): string =>
  `https://line.me/R/oaMessage/${encodeURIComponent(basicId)}/?${encodeURIComponent(message)}`;

// ---------- 申請人（官方帳號的聊天室） ----------

type LiveApplication = ApplicationRow & { session: Session; club: Club };

/** 這個人進行中的申請（等待確認、已確認，場次還沒結束太久），新的在前。 */
async function liveApplications(env: Env, userId: string, now: number): Promise<LiveApplication[]> {
  const { results } = await env.DB.prepare(
    `SELECT a.* FROM applications a JOIN sessions s ON s.id = a.session_id
     WHERE a.user_id = ? AND a.status IN ('pending', 'accepted') AND s.end_at > ? ORDER BY a.created_at DESC, a.rowid DESC LIMIT 10`,
  )
    .bind(userId, iso(now - CHAT_AFTER_MS))
    .all<ApplicationRow>();
  return Promise.all(results.map(async (a) => ({ ...a, session: await getSession(env, a.session_id), club: await getClub(env, a.club_id) })));
}

async function createApplication(env: Env, userId: string, sessionId: string, message: string, now: number): Promise<string> {
  const s = await env.DB.prepare('SELECT * FROM sessions WHERE id = ?').bind(sessionId).first<Session>();
  if (!s) throw new UserError('找不到這一場，請向球團要新的申請連結');
  const club = await getClub(env, s.club_id);
  const label = sessionLabel(club, s);
  if (s.status === 'cancelled') throw new UserError(`${label} 這場已取消`);
  if (s.status === 'done' || Date.parse(s.start_at) <= now) throw new UserError(`${label} 這場已經開始了`);
  if (s.status === 'scheduled') throw new UserError(`${label} 這場還沒開放報名`);
  if (s.status === 'closed') throw new UserError(`${label} 這場已經截止報名`);
  // 成員直接報名就好；管理員放行，可以自己試一次流程
  const role = await getRole(env.DB, club.id, userId);
  if (role && !isAdmin(role)) {
    throw new UserError(`你已經是「${club.name}」的成員，不用申請：在群組輸入「+1」，或開報名頁報名 ${liffUrl(env, club)}`);
  }

  const same = await env.DB.prepare(`SELECT * FROM applications WHERE user_id = ? AND session_id = ? AND status IN ('pending', 'accepted')`)
    .bind(userId, s.id)
    .first<ApplicationRow>();
  if (same) {
    // 確認過、後來報名被管理員取消的：舊的那筆結束，可以重新申請
    if ((await regState(env, same.registration_id))?.status !== 'cancelled') throw new UserError(`你已經申請過 ${label} 這一場了，直接在這裡留言就可以`);
    await env.DB.prepare(`UPDATE applications SET status = 'withdrawn' WHERE id = ?`).bind(same.id).run();
  }
  const c = await env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM applications a JOIN sessions s ON s.id = a.session_id WHERE a.club_id = ?1 AND a.status = 'pending' AND s.start_at > ?3) AS club,
            (SELECT COUNT(*) FROM applications a JOIN sessions s ON s.id = a.session_id WHERE a.user_id = ?2 AND a.status = 'pending' AND s.start_at > ?3) AS mine,
            (SELECT COUNT(*) FROM applications WHERE user_id = ?2 AND created_at > ?4) AS today`,
  )
    .bind(club.id, userId, iso(now), iso(now - 86_400_000))
    .first<{ club: number; mine: number; today: number }>();
  if (c!.mine >= LIMITS.pendingPerUser) throw new UserError(`你已經有 ${LIMITS.pendingPerUser} 筆申請在等管理員確認，請先等回覆`);
  if (c!.today >= LIMITS.perUserPerDay) throw new UserError('今天申請太多次了，請明天再試');
  if (c!.club >= LIMITS.pendingPerClub) throw new UserError('目前等待確認的申請太多，請過一陣子再試');

  // 名字用 LINE 的顯示名稱；查不到時沿用之前存過的
  const profile = await getUserProfile(env, userId);
  if (profile?.displayName || !(await getUser(env.DB, userId))) {
    await upsertUser(env.DB, { id: userId, displayName: profile?.displayName || 'LINE 使用者', pictureUrl: profile?.pictureUrl });
  }
  const id = `ap_${crypto.randomUUID().slice(0, 8)}`;
  try {
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO applications (id, club_id, user_id, session_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', ?, ?)`)
        .bind(id, club.id, userId, s.id, iso(now), iso(now)),
      ...(message ? [addMessage(env, id, 'applicant', null, message, now)] : []),
    ]);
  } catch (e) {
    if (String(e).includes('UNIQUE')) throw new UserError(`你已經申請過 ${label} 這一場了，直接在這裡留言就可以`);
    throw e;
  }
  await audit(env.DB, club.id, userId, 'application.create', { id, sessionId: s.id });
  await notifyAdmins(env, club, s, id, message);
  return [
    `已收到你的申請，等管理員確認：\n${club.name} ${label}${where(s) ? `\n${where(s)}` : ''}`,
    '可以直接在這裡留言，例如打球多久、程度、想問的事，管理員看得到，回覆和確認結果也會傳到這裡。',
    // LINE 的規定：沒加好友的人，只有他傳訊息之後 7 天內收得到推播
    '請把這個帳號加為好友，才不會漏掉通知。不打了請輸入「取消申請」。',
  ].join('\n\n');
}

/** 有新申請：私訊有打開通知的管理員（每人 1 則額度）。只有新申請才通知，之後的對話不通知。失敗只記 log，申請照樣成立。 */
async function notifyAdmins(env: Env, club: Club, s: Session, id: string, message: string): Promise<void> {
  const { results } = await env.DB.prepare(
    `SELECT m.user_id, (SELECT u.display_name FROM applications a JOIN users u ON u.line_user_id = a.user_id WHERE a.id = ?2) AS applicant
     FROM club_members m WHERE m.club_id = ?1 AND m.role IN ('owner', 'admin') AND m.notify_apply = 1`,
  )
    .bind(club.id, id)
    .all<{ user_id: string; applicant: string }>();
  await Promise.all(
    results.map((a) =>
      pushToUser(
        env,
        a.user_id,
        [
          `【${club.name}】新的臨時申請`,
          `${a.applicant} 想打 ${sessionLabel(club, s)}，等你確認。`,
          ...(message ? [`他說：${message.slice(0, 200)}`] : []),
          `打開來回覆或確認：${liffUrl(env, club)}&apply=${id}`,
        ].join('\n'),
      ),
    ),
  );
}

/** 管理員自己開關：有新的臨時申請時要不要私訊我。 */
export async function setNotifyApply(env: Env, club: Club, userId: string, on: boolean): Promise<void> {
  await env.DB.prepare('UPDATE club_members SET notify_apply = ? WHERE club_id = ? AND user_id = ?').bind(on ? 1 : 0, club.id, userId).run();
}

export const getNotifyApply = async (env: Env, club: Club, userId: string): Promise<boolean> =>
  !!(await env.DB.prepare('SELECT notify_apply AS n FROM club_members WHERE club_id = ? AND user_id = ?').bind(club.id, userId).first<{ n: number }>())?.n;

/** 取消申請。已確認的一併取消報名（和成員自己取消一樣受取消期限限制），有人遞補就通知群組。 */
async function withdraw(env: Env, userId: string, date: string | undefined, now: number): Promise<string> {
  const dayOf = (a: LiveApplication) => localDate(Date.parse(a.session.start_at), a.club.timezone).split('-').slice(1).map(Number).join('/');
  let list = (await liveApplications(env, userId, now)).filter((a) => Date.parse(a.session.start_at) > now && a.session.status !== 'cancelled');
  if (date) list = list.filter((a) => dayOf(a) === date);
  if (!list.length) throw new UserError(date ? `沒有 ${date} 的申請` : '目前沒有可以取消的申請');
  if (list.length > 1) throw new UserError(`你有 ${list.length} 筆申請，請輸入要取消哪一天的：\n${list.map((a) => `取消申請 ${dayOf(a)}`).join('\n')}`);
  const [a] = list;
  const label = sessionLabel(a.club, a.session);
  const joined = a.status === 'accepted';
  const promoted =
    joined && (await regState(env, a.registration_id))?.status !== 'cancelled' ? await svc.cancel(env, a.club, a.session, userId, undefined, false) : null;
  await env.DB.batch([
    env.DB.prepare(`UPDATE applications SET status = 'withdrawn', updated_at = ? WHERE id = ?`).bind(iso(now), a.id),
    addMessage(env, a.id, 'system', null, joined ? '申請人取消了報名' : '申請人取消了申請', now),
  ]);
  await audit(env.DB, a.club.id, userId, 'application.withdraw', { id: a.id });
  if (promoted) await pushPromoted(env, a.club, a.session, promoted);
  return `已取消 ${label} 的${joined ? '報名' : '申請'}。`;
}

const HOW_TO_APPLY = '想打臨打：打開球團給你的申請連結，按「用 LINE 申請」。已經在球團群組的話，在群組輸入「選單」就能報名。';

/** 沒有進行中的申請：問的是常見問題就回答，不然回覆怎麼使用。 */
async function answerStranger(env: Env, userId: string, raw: string, now: number): Promise<string> {
  const clubs = await faqClubs(env, userId);
  const topics = faqTopics(raw, false);
  if (topics.length && clubs.length) {
    const answers: string[] = [];
    for (const club of clubs) answers.push(await faqAnswer(env, club, topics, null, now));
    return [...answers, HOW_TO_APPLY].join('\n\n');
  }
  return [
    '目前沒有進行中的申請。',
    HOW_TO_APPLY,
    clubs.length ? '也可以直接問我：地點、時間、費用、規則、還有名額嗎。' : '球團管理員：把我加入羽球群組，再輸入「/綁定 球團名稱」。',
  ].join('\n\n');
}

/**
 * 官方帳號一對一聊天室收到的訊息。回傳要回覆的話（reply，不計費）；null = 不用回（留言已經轉給管理員）。
 * 有進行中的申請：每句話都轉給管理員，問的是常見問題（faq.ts）就順便自動回答，並在對話裡記一筆，管理員才知道答過了。
 * 沒有的話：回答常見問題，或回覆怎麼使用。
 */
export async function handleChat(env: Env, userId: string, message: { type: string; text?: string }, now = Date.now()): Promise<string | null> {
  const raw = message.type === 'text' ? (message.text ?? '').trim() : '';
  const apply = raw.match(APPLY_TEXT);
  if (apply) return createApplication(env, userId, apply[1], apply[2].trim(), now);
  const cancel = raw.normalize('NFKC').match(/^取消(?:申請|報名)\s*(\d{1,2}\/\d{1,2})?$/);
  if (cancel) return withdraw(env, userId, cancel[1], now);

  const [current] = await liveApplications(env, userId, now);
  if (!current) return answerStranger(env, userId, raw, now);
  if (message.type === 'sticker') return null;
  if (!raw) return '這裡只能把文字轉給管理員，圖片、影片他看不到，請用文字說明。';
  const recent = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM application_messages m JOIN applications a ON a.id = m.application_id
     WHERE a.user_id = ? AND m.author = 'applicant' AND m.created_at > ?`,
  )
    .bind(userId, iso(now - 3_600_000))
    .first<{ n: number }>();
  if (recent!.n >= LIMITS.messagesPerHour) throw new UserError('留言太頻繁，這一則沒有轉給管理員，請稍後再試');
  const topics = faqTopics(raw, true);
  const answer = topics.length ? await faqAnswer(env, current.club, topics, current.session_id, now) : null;
  await env.DB.batch([
    addMessage(env, current.id, 'applicant', null, raw, now),
    ...(answer ? [addMessage(env, current.id, 'system', null, `機器人已自動回答：${topics.join('、')}`, now)] : []),
    env.DB.prepare('UPDATE applications SET updated_at = ? WHERE id = ?').bind(iso(now), current.id),
  ]);
  return answer && `${answer}\n\n（機器人自動回答。管理員也看得到你的問題，有其他想問的直接打就可以）`;
}

// ---------- 管理員 ----------

export interface AdminApplication {
  id: string;
  status: ApplicationStatus;
  name: string;
  createdAt: string;
  updatedAt: string;
  session: ApplySession;
  /** 申請人的新留言數 */
  unread: number;
  lastMessage: { author: ApplyMessage['author']; body: string } | null;
  /** 這個人之前在這個球團被確認加入過幾次（不算這一筆） */
  acceptedBefore: number;
}

const ADMIN_LIST_SQL = `
  SELECT a.id, a.status, a.created_at, a.updated_at, a.registration_id, u.display_name AS name,
         s.id AS session_id, s.start_at, s.end_at, s.venue, s.court_no, s.status AS session_status, s.cancel_reason,
         (SELECT COUNT(*) FROM application_messages m WHERE m.application_id = a.id AND m.author = 'applicant' AND m.id > a.admin_read_id) AS unread,
         (SELECT author FROM application_messages m WHERE m.application_id = a.id ORDER BY m.id DESC LIMIT 1) AS last_author,
         (SELECT body FROM application_messages m WHERE m.application_id = a.id ORDER BY m.id DESC LIMIT 1) AS last_body,
         (SELECT COUNT(*) FROM applications x WHERE x.user_id = a.user_id AND x.club_id = a.club_id AND x.status = 'accepted' AND x.id <> a.id) AS accepted_before
  FROM applications a JOIN users u ON u.line_user_id = a.user_id JOIN sessions s ON s.id = a.session_id`;

type AdminRow = {
  id: string; status: ApplicationStatus; created_at: string; updated_at: string; registration_id: string | null; name: string;
  session_id: string; start_at: string; end_at: string; venue: string | null; court_no: string | null;
  session_status: Session['status']; cancel_reason: string | null; unread: number; last_author: ApplyMessage['author'] | null;
  last_body: string | null; accepted_before: number;
};

const adminDto = (r: AdminRow): AdminApplication => ({
  id: r.id,
  status: r.status,
  name: r.name,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  session: sessionDto({ ...r, id: r.session_id, status: r.session_status }),
  unread: r.unread,
  lastMessage: r.last_author && r.last_body !== null ? { author: r.last_author, body: r.last_body } : null,
  acceptedBefore: r.accepted_before,
});

/** 某一場的申請（「管理 → 場次 → 臨時申請」）：等待確認的在前，各自依最後動靜排。 */
export async function sessionApplications(env: Env, club: Club, sessionId: string): Promise<AdminApplication[]> {
  const { results } = await env.DB.prepare(
    `${ADMIN_LIST_SQL}
     WHERE a.club_id = ?1 AND a.session_id = ?2
     ORDER BY a.status = 'pending' DESC, a.updated_at DESC, a.rowid DESC`,
  )
    .bind(club.id, sessionId)
    .all<AdminRow>();
  return results.map(adminDto);
}

/**
 * 要管理員處理的：還沒開打、沒取消的場次裡等待確認的，加上有新留言的。是對申請 a、場次 s 的條件，?2 是現在；
 * 整個球團（「管理」分頁上的數字）和每一場（場次卡片上「臨時申請」的數字）共用。
 */
export const ATTENTION_SQL = `
  ((a.status = 'pending' AND s.start_at > ?2 AND s.status <> 'cancelled')
   OR EXISTS (SELECT 1 FROM application_messages m WHERE m.application_id = a.id AND m.author = 'applicant' AND m.id > a.admin_read_id))`;

/** 整個球團要管理員處理的申請數（「管理」分頁上的數字）。 */
export async function attentionCount(env: Env, club: Club, now = Date.now()): Promise<number> {
  const r = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM applications a JOIN sessions s ON s.id = a.session_id WHERE a.club_id = ?1 AND ${ATTENTION_SQL}`,
  )
    .bind(club.id, iso(now))
    .first<{ n: number }>();
  return r?.n ?? 0;
}

const READ_SQL = `admin_read_id = (SELECT COALESCE(MAX(id), 0) FROM application_messages WHERE application_id = applications.id)`;

/** 一筆申請的完整內容與對話；看過就算已讀。 */
export async function applicationDetail(
  env: Env,
  club: Club,
  id: string,
): Promise<{ application: AdminApplication; messages: ApplyMessage[]; registration: RegState | null }> {
  const [rows, msgs] = await env.DB.batch([
    env.DB.prepare(`${ADMIN_LIST_SQL} WHERE a.id = ?1 AND a.club_id = ?2`).bind(id, club.id),
    env.DB.prepare(
      `SELECT m.id, m.author, m.body, m.created_at, m.send_error, COALESCE(cm.nickname, u.display_name) AS author_name
       FROM application_messages m
       LEFT JOIN users u ON u.line_user_id = m.author_id
       LEFT JOIN club_members cm ON cm.club_id = ?2 AND cm.user_id = m.author_id
       WHERE m.application_id = ?1 ORDER BY m.id`,
    ).bind(id, club.id),
  ]);
  const row = rows.results[0] as AdminRow | undefined;
  if (!row) throw new UserError('找不到這筆申請');
  type M = { id: number; author: ApplyMessage['author']; body: string; created_at: string; send_error: string | null; author_name: string | null };
  const messages = (msgs.results as M[]).map((m) => ({
    id: m.id, author: m.author, authorName: m.author_name, body: m.body, createdAt: m.created_at, sendError: m.send_error,
  }));
  if (row.unread) await env.DB.prepare('UPDATE applications SET admin_read_id = ? WHERE id = ?').bind(messages.at(-1)!.id, id).run();
  return { application: adminDto(row), messages, registration: row.status === 'accepted' ? await regState(env, row.registration_id) : null };
}

function adminText(v: unknown, required: boolean): string | null {
  const s = typeof v === 'string' ? v.replace(/\r\n?/g, '\n').trim() : '';
  if (!s && required) throw new UserError('請輸入留言');
  if (s.length > LIMITS.message) throw new UserError(`留言最多 ${LIMITS.message} 個字`);
  return s || null;
}

/** 管理員回覆：推播到申請人的 LINE。沒送到也留著紀錄，回傳原因給管理員看。 */
export async function adminMessage(env: Env, club: Club, id: string, adminId: string, body: unknown, now = Date.now()): Promise<{ sendError: string | null }> {
  const a = await getApplication(env, club.id, id);
  const t = adminText(body, true)!;
  const sendError = await pushToUser(env, a.user_id, `【${club.name} ${sessionLabel(club, await getSession(env, a.session_id))}】管理員：\n${t}`);
  await env.DB.batch([
    addMessage(env, a.id, 'admin', adminId, t, now, sendError),
    // 自己留言之前申請人寫的也算看過了
    env.DB.prepare(`UPDATE applications SET ${READ_SQL}, updated_at = ? WHERE id = ?`).bind(iso(now), a.id),
  ]);
  return { sendError };
}

/** 確認加入：用管理員代報名的規則報名那一場（不受開放、截止時間限制；名額滿了排候補），再通知申請人。 */
export async function acceptApplication(env: Env, club: Club, id: string, adminId: string, now = Date.now()): Promise<QueueResult & { sendError: string | null }> {
  const a = await getApplication(env, club.id, id);
  if (a.status !== 'pending') throw new UserError('這筆申請已經處理過了');
  const s = await getSession(env, a.session_id);
  const r = await svc.register(env, club, s, a.user_id, undefined, { byAdmin: true });
  const reg = (await svc.findOwn(env.DB, s.id, a.user_id))!;
  await env.DB.prepare(`UPDATE applications SET status = 'accepted', registration_id = ?, decided_by = ?, updated_at = ?, ${READ_SQL} WHERE id = ?`)
    .bind(reg.id, adminId, iso(now), a.id)
    .run();
  const ok = r.status === 'confirmed';
  const sendError = await pushToUser(
    env,
    a.user_id,
    [
      ok ? '管理員確認了，你已經加入：' : `管理員確認了，目前名額已滿，你排候補第 ${r.position} 位：`,
      `${club.name} ${sessionLabel(club, s)}${where(s) ? `\n${where(s)}` : ''}`,
      `${ok ? '' : '有人取消會依序遞補，遞補到會在這裡通知你。'}不能來請輸入「取消報名」。`,
    ].join('\n'),
  );
  await addMessage(env, a.id, 'system', null, `管理員確認加入：${ok ? '正取' : `候補第 ${r.position} 位`}`, now, sendError).run();
  return { ...r, sendError };
}

/** 婉拒：可以附一段話，和結果一起傳給申請人（1 則）。 */
export async function declineApplication(env: Env, club: Club, id: string, adminId: string, message: unknown, now = Date.now()): Promise<{ sendError: string | null }> {
  const a = await getApplication(env, club.id, id);
  if (a.status !== 'pending') throw new UserError('這筆申請已經處理過了');
  const t = adminText(message, false);
  const label = sessionLabel(club, await getSession(env, a.session_id));
  await env.DB.prepare(`UPDATE applications SET status = 'declined', decided_by = ?, updated_at = ?, ${READ_SQL} WHERE id = ?`).bind(adminId, iso(now), a.id).run();
  const sendError = await pushToUser(env, a.user_id, `${club.name} ${label}：這次沒辦法安排你加入。${t ? `\n管理員：${t}` : ''}`);
  await env.DB.batch([
    ...(t ? [addMessage(env, a.id, 'admin', adminId, t, now, sendError)] : []),
    addMessage(env, a.id, 'system', null, '管理員婉拒了這次申請', now, t ? null : sendError),
  ]);
  return { sendError };
}

// 臨時報名申請：不在 LINE 群組裡的人用某一場的公開連結（apply?club=…&s=<場次 id>，管理員在「管理 → 場次」每一場的
// 「臨時申請」複製）申請那一場臨打，和管理員在網頁上來回留言，管理員按「確認加入」才報名。場次報名中才收申請。
// 申請人不用 LINE 登入：第一次送出申請時發一把隨機金鑰，存在他手機的瀏覽器和專屬連結裡，資料庫只存雜湊。
// 留言只存在這裡、只在網頁上看，不經過 LINE、不推播。確認加入時替他建一個 ext_ 使用者（不加入球團成員），
// 報名走和管理員代報名同一套（名額判斷在單一 SQL 內）。
// 只處理資料與規則，不碰 HTTP；路由在 api.ts（申請人，不用登入）與 admin.ts（管理員）。

import type { Club, Env, FeeOption, Registration, Session } from './types';
import { EXTERNAL_PREFIX, UserError } from './types';
import { level as parseLevel, str } from './manage';
import * as svc from './service';
import type { Promoted, QueueResult } from './service';
import { iso } from './time';

export type ApplicationStatus = 'pending' | 'accepted' | 'declined' | 'withdrawn';

// 公開的表單，限制寬鬆但要有：一個人同時等確認的申請、整個球團等確認的申請、同一個來源一天建立幾個申請人、留言頻率
export const LIMITS = {
  message: 500,
  pendingPerApplicant: 3,
  pendingPerClub: 30,
  newApplicantsPerIpPerDay: 5,
  messagesPerHour: 20,
  messagesPerApplication: 200,
};

interface ApplicantRow {
  id: string;
  club_id: string;
  name: string;
  user_id: string | null;
}

interface ApplicationRow {
  id: string;
  club_id: string;
  applicant_id: string;
  session_id: string;
  fee_amount: number | null;
  level: number | null;
  status: ApplicationStatus;
  registration_id: string | null;
  admin_read_id: number;
  applicant_read_id: number;
}

export interface ApplyMessage {
  id: number;
  author: 'applicant' | 'admin' | 'system';
  /** 管理頁面才有：留言的管理員是誰 */
  authorName?: string | null;
  body: string;
  createdAt: string;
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

export interface ApplicantApplication {
  id: string;
  status: ApplicationStatus;
  createdAt: string;
  session: ApplySession;
  registration: RegState | null;
  messages: ApplyMessage[];
  /** 管理員（或系統）的新留言數 */
  unread: number;
}

export interface ApplyInfo {
  club: { name: string; timezone: string; casualFee: number; casualFees: FeeOption[]; rules: string | null };
  /** 連結指定的那一場（?s=），附名額與開放報名的時間；沒指定或找不到是 null。status = 'open' 而且還沒開打才收申請 */
  session: (ApplySession & { capacity: number; confirmed: number; waitlist: number; regOpenAt: string }) | null;
  /** 帶了有效的金鑰才有：他自己的申請與留言 */
  me: { name: string; applications: ApplicantApplication[] } | null;
}

// ---------- 小工具 ----------

function base64url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function sha256(s: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const newId = (prefix: string) => `${prefix}${crypto.randomUUID().slice(0, 8)}`;

/** 來源 IP 加上金鑰再雜湊，只用來數同一個來源建了幾個申請人，不存原始 IP。 */
const ipHash = (env: Env, ip: string | null) => (ip ? sha256(`apply-ip:${env.LINE_CHANNEL_SECRET}:${ip}`) : Promise.resolve(null));

function messageBody(v: unknown, required: boolean): string | null {
  const s = typeof v === 'string' ? v.replace(/\r\n?/g, '\n').trim() : '';
  if (!s) {
    if (required) throw new UserError('請輸入留言');
    return null;
  }
  if (s.length > LIMITS.message) throw new UserError(`留言最多 ${LIMITS.message} 個字`);
  return s;
}

async function getClub(env: Env, clubId: string): Promise<Club> {
  const club = await env.DB.prepare('SELECT * FROM clubs WHERE id = ?').bind(clubId).first<Club>();
  if (!club) throw new UserError('找不到這個球團，請確認連結是否正確');
  return club;
}

async function findApplicant(env: Env, clubId: string, key: string | null): Promise<ApplicantRow | null> {
  if (!key || key.length > 100) return null;
  return env.DB.prepare('SELECT id, club_id, name, user_id FROM applicants WHERE key_hash = ? AND club_id = ?')
    .bind(await sha256(key), clubId)
    .first<ApplicantRow>();
}

async function requireApplicant(env: Env, clubId: string, key: string | null): Promise<ApplicantRow> {
  const a = await findApplicant(env, clubId, key);
  if (!a) throw new UserError('找不到你的申請，請從當初的專屬連結打開');
  return a;
}

async function getApplication(env: Env, clubId: string, id: string): Promise<ApplicationRow> {
  const a = await env.DB.prepare('SELECT * FROM applications WHERE id = ? AND club_id = ?').bind(id, clubId).first<ApplicationRow>();
  if (!a) throw new UserError('找不到這筆申請');
  return a;
}

async function getSessionRow(env: Env, clubId: string, id: string): Promise<Session> {
  const s = await env.DB.prepare('SELECT * FROM sessions WHERE id = ? AND club_id = ?').bind(id, clubId).first<Session>();
  if (!s) throw new UserError('找不到這個場次');
  return s;
}

const sessionDto = (s: { id: string; start_at: string; end_at: string; venue: string | null; court_no: string | null; status: Session['status']; cancel_reason: string | null }): ApplySession => ({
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

const addMessage = (env: Env, applicationId: string, author: ApplyMessage['author'], authorId: string | null, body: string, now: number) =>
  env.DB.prepare('INSERT INTO application_messages (application_id, author, author_id, body, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(applicationId, author, authorId, body, iso(now));

// ---------- 申請人（公開頁面） ----------

/**
 * 公開頁面要的資料：球團、連結指定的那一場（名額、狀態），以及帶了有效金鑰時他自己的申請與留言（看過就算已讀）。
 * 不公開名單。
 */
export async function applyInfo(env: Env, clubId: string, key: string | null, sessionId: string | null): Promise<ApplyInfo> {
  const club = await getClub(env, clubId);
  const applicant = await findApplicant(env, club.id, key);
  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(
      `SELECT s.id, s.start_at, s.end_at, s.venue, s.court_no, s.status, s.cancel_reason, s.capacity, s.reg_open_at,
              (SELECT COUNT(*) FROM registrations r WHERE r.session_id = s.id AND r.status = 'confirmed') AS confirmed,
              (SELECT COUNT(*) FROM registrations r WHERE r.session_id = s.id AND r.status = 'waitlist') AS waitlist
       FROM sessions s WHERE s.id = ?1 AND s.club_id = ?2`,
    ).bind(sessionId ?? '', club.id),
  ];
  if (applicant) {
    stmts.push(
      env.DB.prepare(
        `SELECT a.*, s.start_at, s.end_at, s.venue, s.court_no, s.status AS session_status, s.cancel_reason
         FROM applications a JOIN sessions s ON s.id = a.session_id
         WHERE a.applicant_id = ? ORDER BY a.created_at DESC, a.rowid DESC LIMIT 20`,
      ).bind(applicant.id),
      env.DB.prepare(
        `SELECT m.id, m.application_id, m.author, m.body, m.created_at FROM application_messages m
         WHERE m.application_id IN (SELECT id FROM applications WHERE applicant_id = ?) ORDER BY m.id`,
      ).bind(applicant.id),
    );
  }
  const [sessions, apps, msgs] = await env.DB.batch(stmts);
  type S = Parameters<typeof sessionDto>[0] & { capacity: number; reg_open_at: string; confirmed: number; waitlist: number };
  const s = sessions.results[0] as S | undefined;
  const info: ApplyInfo = {
    club: { name: club.name, timezone: club.timezone, casualFee: club.casual_fee, casualFees: svc.feeOptions(club), rules: club.rules },
    session: s ? { ...sessionDto(s), capacity: s.capacity, confirmed: s.confirmed, waitlist: s.waitlist, regOpenAt: s.reg_open_at } : null,
    me: null,
  };
  if (!applicant) return info;

  type A = ApplicationRow & { created_at: string; start_at: string; end_at: string; venue: string | null; court_no: string | null; session_status: Session['status']; cancel_reason: string | null };
  type M = { id: number; application_id: string; author: ApplyMessage['author']; body: string; created_at: string };
  const byApp = new Map<string, M[]>();
  for (const m of msgs.results as M[]) byApp.set(m.application_id, [...(byApp.get(m.application_id) ?? []), m]);
  const applications: ApplicantApplication[] = [];
  let anyUnread = false;
  for (const a of apps.results as A[]) {
    const list = byApp.get(a.id) ?? [];
    const unread = list.filter((m) => m.author !== 'applicant' && m.id > a.applicant_read_id).length;
    if (unread) anyUnread = true;
    applications.push({
      id: a.id,
      status: a.status,
      createdAt: a.created_at,
      session: sessionDto({ ...a, id: a.session_id, status: a.session_status }),
      registration: a.status === 'accepted' ? await regState(env, a.registration_id) : null,
      messages: list.map((m) => ({ id: m.id, author: m.author, body: m.body, createdAt: m.created_at })),
      unread,
    });
  }
  // 看過就算已讀；沒有新留言時不寫資料庫（頁面開著會定時重新整理）
  if (anyUnread) {
    await env.DB.prepare(
      `UPDATE applications SET applicant_read_id = (SELECT COALESCE(MAX(id), 0) FROM application_messages WHERE application_id = applications.id)
       WHERE applicant_id = ?`,
    )
      .bind(applicant.id)
      .run();
  }
  info.me = { name: applicant.name, applications };
  return info;
}

/**
 * 送出申請。沒帶金鑰（或金鑰無效）就是新的申請人：要填名字，回傳新發的金鑰（只有這一次拿得到）。
 * 帶了有效金鑰：沿用他的名字，再申請另一場。
 */
export async function submitApplication(
  env: Env,
  clubId: string,
  key: string | null,
  input: Record<string, unknown>,
  ip: string | null,
  now = Date.now(),
): Promise<{ id: string; key: string | null; applicantId: string }> {
  const club = await getClub(env, clubId);
  const existing = await findApplicant(env, club.id, key);
  const name = existing ? existing.name : str(input.name, 20, '名字')!;
  const s = await getSessionRow(env, club.id, typeof input.sessionId === 'string' ? input.sessionId : '');
  if (s.status === 'cancelled') throw new UserError('這場已取消');
  if (s.status === 'done' || Date.parse(s.start_at) <= now) throw new UserError('這場已經開始了');
  if (s.status === 'scheduled') throw new UserError('這場還沒開放報名');
  if (s.status === 'closed') throw new UserError('這場已經截止報名');
  const fee = svc.pickFee(club, input.fee);
  const lv = parseLevel(input.level);
  const message = messageBody(input.message, false);
  const ipH = existing ? null : await ipHash(env, ip);

  const counts = await env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM applications WHERE club_id = ?1 AND status = 'pending') AS club_pending,
            (SELECT COUNT(*) FROM applications WHERE applicant_id = ?2 AND status = 'pending') AS mine_pending,
            (SELECT COUNT(*) FROM applications WHERE applicant_id = ?2 AND session_id = ?3 AND status IN ('pending', 'accepted')) AS same,
            (SELECT COUNT(*) FROM applicants WHERE club_id = ?1 AND ip_hash = ?4 AND created_at > ?5) AS from_ip`,
  )
    .bind(club.id, existing?.id ?? '', s.id, ipH ?? '', iso(now - 86_400_000))
    .first<{ club_pending: number; mine_pending: number; same: number; from_ip: number }>();
  if (counts!.same) throw new UserError('你已經申請過這一場了，請在下面的留言等管理員回覆');
  if (counts!.mine_pending >= LIMITS.pendingPerApplicant) {
    throw new UserError(`你已經有 ${LIMITS.pendingPerApplicant} 筆申請在等管理員確認，請先等回覆`);
  }
  if (counts!.club_pending >= LIMITS.pendingPerClub) throw new UserError('目前等待確認的申請太多，請過一陣子再試');
  if (ipH && counts!.from_ip >= LIMITS.newApplicantsPerIpPerDay) throw new UserError('申請太頻繁，請明天再試');

  const nowStr = iso(now);
  const stmts: D1PreparedStatement[] = [];
  let applicantId = existing?.id;
  let newKey: string | null = null;
  if (!applicantId) {
    applicantId = newId('apl_');
    newKey = base64url(crypto.getRandomValues(new Uint8Array(24)));
    stmts.push(
      env.DB.prepare('INSERT INTO applicants (id, club_id, key_hash, name, ip_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(applicantId, club.id, await sha256(newKey), name, ipH, nowStr),
    );
  }
  const id = newId('ap_');
  stmts.push(
    env.DB.prepare(
      `INSERT INTO applications (id, club_id, applicant_id, session_id, fee_amount, level, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
    ).bind(id, club.id, applicantId, s.id, fee, lv, nowStr, nowStr),
  );
  if (message) stmts.push(addMessage(env, id, 'applicant', null, message, now));
  try {
    await env.DB.batch(stmts);
  } catch (e) {
    if (String(e).includes('UNIQUE')) throw new UserError('你已經申請過這一場了');
    throw e;
  }
  return { id, key: newKey, applicantId };
}

/** 申請人留言：只有等待確認、已確認的申請可以留。 */
export async function applicantMessage(
  env: Env,
  clubId: string,
  key: string | null,
  applicationId: string,
  body: unknown,
  now = Date.now(),
): Promise<void> {
  const me = await requireApplicant(env, clubId, key);
  const a = await getApplication(env, clubId, applicationId);
  if (a.applicant_id !== me.id) throw new UserError('找不到這筆申請');
  if (a.status !== 'pending' && a.status !== 'accepted') throw new UserError('這筆申請已經結束了，要再打請重新申請');
  const text = messageBody(body, true)!;
  const c = await env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM application_messages m JOIN applications x ON x.id = m.application_id
              WHERE x.applicant_id = ?1 AND m.author = 'applicant' AND m.created_at > ?2) AS recent,
            (SELECT COUNT(*) FROM application_messages WHERE application_id = ?3) AS total`,
  )
    .bind(me.id, iso(now - 3_600_000), a.id)
    .first<{ recent: number; total: number }>();
  if (c!.recent >= LIMITS.messagesPerHour) throw new UserError('留言太頻繁，請稍後再試');
  if (c!.total >= LIMITS.messagesPerApplication) throw new UserError('這筆申請的留言已經太多了，請直接聯絡管理員');
  await env.DB.batch([
    addMessage(env, a.id, 'applicant', null, text, now),
    // 自己的留言（和之前的）都算看過了
    env.DB.prepare('UPDATE applications SET applicant_read_id = (SELECT MAX(id) FROM application_messages WHERE application_id = ?1), updated_at = ?2 WHERE id = ?1')
      .bind(a.id, iso(now)),
  ]);
}

/**
 * 申請人取消：等待確認的直接取消；已確認的一併取消報名（和成員自己取消一樣受取消期限限制，有人遞補時回傳給路由推播）。
 */
export async function withdraw(
  env: Env,
  clubId: string,
  key: string | null,
  applicationId: string,
  now = Date.now(),
): Promise<{ club: Club; session: Session; promoted: Promoted | null; applicantId: string }> {
  const me = await requireApplicant(env, clubId, key);
  const a = await getApplication(env, clubId, applicationId);
  if (a.applicant_id !== me.id) throw new UserError('找不到這筆申請');
  if (a.status !== 'pending' && a.status !== 'accepted') throw new UserError('這筆申請已經結束了');
  const club = await getClub(env, clubId);
  const s = await getSessionRow(env, clubId, a.session_id);
  let promoted: Promoted | null = null;
  let note = '申請人取消了申請';
  if (a.status === 'accepted') {
    const reg = await regState(env, a.registration_id);
    if (reg && reg.status !== 'cancelled' && me.user_id) promoted = await svc.cancel(env, club, s, me.user_id, undefined, false);
    note = '申請人取消了報名';
  }
  await env.DB.batch([
    env.DB.prepare(`UPDATE applications SET status = 'withdrawn', updated_at = ? WHERE id = ?`).bind(iso(now), a.id),
    addMessage(env, a.id, 'system', null, note, now),
  ]);
  return { club, session: s, promoted, applicantId: me.id };
}

// ---------- 管理員 ----------

export interface AdminApplication {
  id: string;
  status: ApplicationStatus;
  name: string;
  applicantId: string;
  level: number | null;
  /** 申請時選的臨打費；null = 預設的臨打費 */
  feeAmount: number | null;
  createdAt: string;
  updatedAt: string;
  session: ApplySession;
  /** 申請人的新留言數 */
  unread: number;
  lastMessage: { author: ApplyMessage['author']; body: string } | null;
  /** 這個人之前被確認加入過幾次（不算這一筆） */
  acceptedBefore: number;
}

const ADMIN_LIST_SQL = `
  SELECT a.id, a.status, a.level, a.fee_amount, a.created_at, a.updated_at, a.applicant_id, a.registration_id, p.name,
         s.id AS session_id, s.start_at, s.end_at, s.venue, s.court_no, s.status AS session_status, s.cancel_reason,
         (SELECT COUNT(*) FROM application_messages m WHERE m.application_id = a.id AND m.author = 'applicant' AND m.id > a.admin_read_id) AS unread,
         (SELECT author FROM application_messages m WHERE m.application_id = a.id ORDER BY m.id DESC LIMIT 1) AS last_author,
         (SELECT body FROM application_messages m WHERE m.application_id = a.id ORDER BY m.id DESC LIMIT 1) AS last_body,
         (SELECT COUNT(*) FROM applications x WHERE x.applicant_id = a.applicant_id AND x.status = 'accepted' AND x.id <> a.id) AS accepted_before
  FROM applications a JOIN applicants p ON p.id = a.applicant_id JOIN sessions s ON s.id = a.session_id`;

type AdminRow = {
  id: string; status: ApplicationStatus; level: number | null; fee_amount: number | null; created_at: string; updated_at: string;
  applicant_id: string; registration_id: string | null; name: string; session_id: string; start_at: string; end_at: string; venue: string | null; court_no: string | null;
  session_status: Session['status']; cancel_reason: string | null; unread: number; last_author: ApplyMessage['author'] | null;
  last_body: string | null; accepted_before: number;
};

const adminDto = (r: AdminRow): AdminApplication => ({
  id: r.id,
  status: r.status,
  name: r.name,
  applicantId: r.applicant_id,
  level: r.level,
  feeAmount: r.fee_amount,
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
 * 要管理員處理的：還沒開打、沒取消的場次裡等待確認的，加上有新留言的。where 是對申請 a、場次 s 的條件，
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

/** 一筆申請的完整內容與留言；看過就算已讀。 */
export async function applicationDetail(
  env: Env,
  club: Club,
  id: string,
): Promise<{ application: AdminApplication; messages: ApplyMessage[]; registration: RegState | null }> {
  const [rows, msgs] = await env.DB.batch([
    env.DB.prepare(`${ADMIN_LIST_SQL} WHERE a.id = ?1 AND a.club_id = ?2`).bind(id, club.id),
    env.DB.prepare(
      `SELECT m.id, m.author, m.body, m.created_at, COALESCE(cm.nickname, u.display_name) AS author_name
       FROM application_messages m
       LEFT JOIN users u ON u.line_user_id = m.author_id
       LEFT JOIN club_members cm ON cm.club_id = ?2 AND cm.user_id = m.author_id
       WHERE m.application_id = ?1 ORDER BY m.id`,
    ).bind(id, club.id),
  ]);
  const row = rows.results[0] as AdminRow | undefined;
  if (!row) throw new UserError('找不到這筆申請');
  const messages = (msgs.results as { id: number; author: ApplyMessage['author']; body: string; created_at: string; author_name: string | null }[]).map(
    (m) => ({ id: m.id, author: m.author, authorName: m.author_name, body: m.body, createdAt: m.created_at }),
  );
  if (row.unread) {
    await env.DB.prepare('UPDATE applications SET admin_read_id = ? WHERE id = ?').bind(messages.at(-1)!.id, id).run();
  }
  return { application: adminDto(row), messages, registration: row.status === 'accepted' ? await regState(env, row.registration_id) : null };
}

export async function adminMessage(env: Env, club: Club, id: string, adminId: string, body: unknown, now = Date.now()): Promise<void> {
  const a = await getApplication(env, club.id, id);
  const text = messageBody(body, true)!;
  await env.DB.batch([
    addMessage(env, a.id, 'admin', adminId, text, now),
    // 自己的留言之前申請人寫的也算看過了
    env.DB.prepare('UPDATE applications SET admin_read_id = (SELECT MAX(id) FROM application_messages WHERE application_id = ?1), updated_at = ?2 WHERE id = ?1')
      .bind(a.id, iso(now)),
  ]);
}

/**
 * 確認加入：替申請人建一個 ext_ 使用者（同一個人之後再申請會沿用），用管理員代報名的規則報名那一場
 * （不受開放、截止時間限制；名額滿了排候補）。不推播。
 */
export async function acceptApplication(env: Env, club: Club, id: string, adminId: string, now = Date.now()): Promise<QueueResult> {
  const a = await getApplication(env, club.id, id);
  if (a.status !== 'pending') throw new UserError('這筆申請已經處理過了');
  const s = await getSessionRow(env, club.id, a.session_id);
  const p = (await env.DB.prepare('SELECT id, club_id, name, user_id FROM applicants WHERE id = ?').bind(a.applicant_id).first<ApplicantRow>())!;
  let userId = p.user_id;
  if (!userId) {
    userId = `${EXTERNAL_PREFIX}${crypto.randomUUID().slice(0, 8)}`;
    await env.DB.batch([
      env.DB.prepare('INSERT INTO users (line_user_id, display_name, updated_at) VALUES (?, ?, ?)').bind(userId, p.name, iso(now)),
      env.DB.prepare('UPDATE applicants SET user_id = ? WHERE id = ?').bind(userId, p.id),
    ]);
  }
  const r = await svc.register(env, club, s, userId, undefined, { byAdmin: true, feeAmount: a.fee_amount, level: a.level });
  const reg = (await svc.findOwn(env.DB, s.id, userId))!;
  const note = r.status === 'confirmed' ? '管理員已確認加入：正取' : `管理員已確認加入：候補第 ${r.position} 位（有人取消會依序遞補）`;
  await env.DB.batch([
    addMessage(env, a.id, 'system', null, note, now),
    // 按了確認就算看過之前的留言
    env.DB.prepare(
      `UPDATE applications SET status = 'accepted', registration_id = ?, decided_by = ?, updated_at = ?,
              admin_read_id = (SELECT MAX(id) FROM application_messages WHERE application_id = applications.id)
       WHERE id = ?`,
    ).bind(reg.id, adminId, iso(now), a.id),
  ]);
  return r;
}

/** 婉拒：可以附一段話給申請人。 */
export async function declineApplication(env: Env, club: Club, id: string, adminId: string, message: unknown, now = Date.now()): Promise<void> {
  const a = await getApplication(env, club.id, id);
  if (a.status !== 'pending') throw new UserError('這筆申請已經處理過了');
  const text = messageBody(message, false);
  await env.DB.batch([
    ...(text ? [addMessage(env, a.id, 'admin', adminId, text, now)] : []),
    addMessage(env, a.id, 'system', null, '管理員婉拒了這次申請', now),
    env.DB.prepare(
      `UPDATE applications SET status = 'declined', decided_by = ?, updated_at = ?,
              admin_read_id = (SELECT MAX(id) FROM application_messages WHERE application_id = applications.id)
       WHERE id = ?`,
    ).bind(adminId, iso(now), a.id),
  ]);
}

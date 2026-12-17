// 排程：每 5 分鐘執行一次。所有步驟都可重複執行，漏跑一次下一輪會補上。
//
// 容量：免費方案每次執行只有 10 ms 的 CPU，而每次 D1 呼叫本身就要約 1 ms（正式環境實測），所以一輪最多「讀一次、寫一次」：
// 讀：輪到的球團、它們的時段、季期、已建好的場次、要不要寫（有沒有場次該推進狀態、有沒有缺季打佔位），
//     加上有沒有待寄的意見回饋，一個 batch；
// 寫：補場次、季期、季打佔位，加上推進所有球團的場次狀態，一個 batch——沒有要更新的東西就不送（大部分輪次只有讀的那一次）。
// 有待寄的意見回饋才多呼叫。
// （2026-11-16 查到排程 CPU p50 約 7 ms、p90 超過 10 ms，當時一輪 5 次呼叫、每場各一句季打佔位，11-29 改成這樣。）
// 推進場次狀態是每輪對所有球團做（三句 SQL，和球團數無關）；補場次則是每輪只輪到 CLUBS_PER_RUN 個球團，
// 球團多了就是每個球團隔比較久才輪到一次，不會讓單輪的工作量跟著變大。
// 管理員新增／修改時段、建立季期時會立刻對自己的球團補一次（generateSessions 帶 onlyClubId），不用等輪到。

import type { Club, Env, Schedule, Season, Session } from './types';
import { deliverFeedback, feedbackDueStmt } from './feedback';
import { announceOpened } from './notify';
import { addDays, iso, localDate, weekdayOfDate, zonedToUtc } from './time';

const DAYS_AHEAD = 28;
export const DAY_MS = 86_400_000;
/** 排程多久跑一次，用來算這一輪輪到哪幾個球團。要和 wrangler.toml 的 crons 一致（test/cron.test.mts 會檢查），否則有些球團可能永遠輪不到。 */
export const RUN_EVERY_MS = 5 * 60_000;
/** 每輪補場次的球團數。球團數不超過這個數字時，每輪都是全部處理。 */
export const CLUBS_PER_RUN = 5;

export async function runCron(env: Env, now = Date.now()): Promise<void> {
  const due = feedbackDueStmt(env); // 意見回饋沒開或沒設寄信金鑰時是 null
  const res = await env.DB.batch([...clubDataStmts(env.DB, now), pendingStmt(env.DB, now), ...(due ? [due] : [])]);
  const pending = res[4].results[0] as { advance: number; seed: number };
  const writes = sessionWrites(env.DB, now, clubData(res), pending.seed > 0);
  // 補場次之後再推進狀態（同一個 batch 依序執行），剛建好的場次這一輪就會是對的狀態；什麼都不用改就不送
  const advance = pending.advance > 0 || writes.length > 0 ? advanceStmts(env.DB, now) : [];
  if (writes.length || advance.length) await env.DB.batch([...writes, ...advance]);
  // 通知出問題不能拖累排場次、推進狀態
  await announceOpened(env, now).catch((e) => console.error('announceOpened failed', e));
  if (due && (res[5].results[0] as { n: number }).n > 0) await deliverFeedback(env, now).catch((e) => console.error('deliverFeedback failed', e));
}

/** 依球團規則算出某場的報名開放與截止時間。 */
export function regWindow(club: Club, startTs: number): { openTs: number; closeTs: number } {
  const date = localDate(startTs, club.timezone);
  return {
    openTs: zonedToUtc(addDays(date, -club.reg_open_days_before), club.reg_open_time, club.timezone),
    closeTs: startTs - club.reg_close_minutes_before * 60_000,
  };
}

/** 某個時段在某個當地日期的開始與結束時間（結束早於開始視為跨午夜）。 */
export function slotTimes(club: Club, date: string, startTime: string, endTime: string): { startTs: number; endTs: number } {
  const startTs = zonedToUtc(date, startTime, club.timezone);
  let endTs = zonedToUtc(date, endTime, club.timezone);
  if (endTs <= startTs) endTs += DAY_MS;
  return { startTs, endTs };
}

/** 季打成員自動佔位；已存在的那筆（含請假）不動。id 固定，所以重跑不會重複。 */
export function seedSeasonStmt(db: D1Database, sessionId: string, seasonId: string, now: string): D1PreparedStatement {
  return db
    .prepare(
      `INSERT OR IGNORE INTO registrations (id, session_id, user_id, kind, status, queued_at, updated_at)
       SELECT ?1 || '_s_' || sm.user_id, ?1, sm.user_id, 'season', 'confirmed', ?2, ?2
       FROM season_members sm
       JOIN sessions s ON s.id = ?1 AND s.season_id = sm.season_id
       WHERE sm.season_id = ?3 AND s.status NOT IN ('cancelled', 'done')`,
    )
    .bind(sessionId, now, seasonId);
}

/**
 * 這一輪要補場次的球團：依 id 排成一圈，每輪往後取 CLUBS_PER_RUN 個，到底就繞回開頭。
 * 球團數不超過 CLUBS_PER_RUN 時每輪都是全部；更多時，每個球團最慢每「球團數 ÷ CLUBS_PER_RUN」輪（無條件進位）輪到一次。
 * 從哪裡取起是用時間算的（第幾輪 × CLUBS_PER_RUN），不用另外記進度；回傳的列多了 turn_pos、turn_total 兩欄，不影響使用。
 */
const TURN_SQL = `SELECT * FROM (SELECT clubs.*, ROW_NUMBER() OVER (ORDER BY id) - 1 AS turn_pos, COUNT(*) OVER () AS turn_total FROM clubs)
   WHERE turn_total <= ?1
      OR (turn_pos - (CAST(?2 AS INTEGER) * ?1) % turn_total + turn_total) % turn_total < ?1`;
const turnBinds = (now: number) => [CLUBS_PER_RUN, Math.floor(now / RUN_EVERY_MS)];

export function clubsForRun(db: D1Database, now: number): D1PreparedStatement {
  return db.prepare(`${TURN_SQL} ORDER BY turn_pos`).bind(...turnBinds(now));
}

/**
 * 補場次要讀的資料，一個 batch：這一輪的球團（輪到的那幾個，或指定的一個）、它們使用中的時段、還沒結束的季期、
 * 已經建好、還沒打完的場次（最早也是一天內開始的，往前多抓一天當餘裕）。?1、?2 是選球團的參數，?3 是時間下限。
 */
function clubDataStmts(db: D1Database, now: number, onlyClubId?: string): D1PreparedStatement[] {
  const scope = onlyClubId ? 'SELECT ?1 WHERE ?2 IS NULL' : `SELECT id FROM (${TURN_SQL})`;
  const binds = onlyClubId ? [onlyClubId, null] : turnBinds(now);
  const since = iso(now - 2 * DAY_MS);
  return [
    db.prepare(`SELECT * FROM clubs WHERE id IN (${scope})`).bind(...binds),
    db.prepare(`SELECT * FROM schedules WHERE active = 1 AND club_id IN (${scope})`).bind(...binds),
    db.prepare(`SELECT * FROM seasons WHERE end_date >= ?3 AND club_id IN (${scope})`).bind(...binds, since.slice(0, 10)),
    db.prepare(`SELECT id, club_id, season_id, end_at FROM sessions WHERE start_at > ?3 AND club_id IN (${scope})`).bind(...binds, since),
  ];
}

/**
 * 這一輪要不要寫：advance = 所有球團裡該推進狀態的場次數（條件和 advanceStmts 一樣，靠 idx_sessions_status 只看還沒結束的）；
 * seed = 這一輪的球團缺幾個季打佔位（範圍和 sessionWrites 最後那句補佔位一樣，用 registrations 的主鍵查）。
 * 選球團的參數和 clubDataStmts 一樣是 ?1、?2；?3 是時間下限，?4 是現在。
 */
function pendingStmt(db: D1Database, now: number): D1PreparedStatement {
  return db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM sessions WHERE status IN ('scheduled', 'open', 'closed')
            AND (end_at <= ?4 OR (status <> 'closed' AND reg_close_at <= ?4) OR (status = 'scheduled' AND reg_open_at <= ?4 AND reg_close_at > ?4))) AS advance,
         (SELECT COUNT(*) FROM sessions s JOIN season_members sm ON sm.season_id = s.season_id
          WHERE s.club_id IN (SELECT id FROM (${TURN_SQL})) AND s.start_at > ?3 AND s.end_at > ?4 AND s.status NOT IN ('cancelled', 'done')
            AND NOT EXISTS (SELECT 1 FROM registrations r WHERE r.id = s.id || '_s_' || sm.user_id)) AS seed`,
    )
    .bind(...turnBinds(now), iso(now - 2 * DAY_MS), iso(now));
}

type ExistingSession = Pick<Session, 'id' | 'club_id' | 'season_id' | 'end_at'>;
interface ClubData {
  clubs: Club[];
  schedules: Schedule[];
  seasons: Season[];
  sessions: ExistingSession[];
}
const clubData = (res: D1Result[]): ClubData => ({
  clubs: res[0].results as Club[],
  schedules: res[1].results as Schedule[],
  seasons: res[2].results as Season[],
  sessions: res[3].results as ExistingSession[],
});

/**
 * 依每週時段補齊未來 4 週的場次；這個時段有進行中的季期時，把季打成員寫入正取。
 * onlyClubId：只處理這個球團（管理員改了時段或季期，要立刻生效）；沒帶就是排程，處理這一輪輪到的球團。
 */
export async function generateSessions(env: Env, now: number, onlyClubId?: string): Promise<void> {
  // 管理員改了時段、季期：一律補一次季打佔位
  const writes = sessionWrites(env.DB, now, clubData(await env.DB.batch(clubDataStmts(env.DB, now, onlyClubId))), true);
  if (writes.length) await env.DB.batch(writes);
}

/**
 * 補場次要寫的語句：還沒建的場次、季期晚於場次建立時補上 season_id，最後一句把這些球團還沒打完、有季期的場次
 * 補齊季打佔位（INSERT OR IGNORE，已經有的那筆含請假不動；seed = 有缺的佔位，沒建場次又沒缺就不加這一句）。用 SQL 直接加進季打名單的人（seed.sql）也是靠這一句
 * 出現在已建好的場次。之前是每一場各一句，場次多了語句就多；現在不管幾場都是一句。
 */
function sessionWrites(db: D1Database, now: number, data: ClubData, seed: boolean): D1PreparedStatement[] {
  const nowStr = iso(now);
  const stmts: D1PreparedStatement[] = [];
  const withSeasons: string[] = [];
  for (const club of data.clubs) {
    const schedules = data.schedules.filter((sc) => sc.club_id === club.id);
    if (!schedules.length) continue;
    const seasons = data.seasons.filter((se) => se.club_id === club.id);
    if (seasons.length) withSeasons.push(club.id);
    const existing = new Map(data.sessions.filter((s) => s.club_id === club.id).map((s) => [s.id, s]));
    const today = localDate(now, club.timezone);

    for (let i = 0; i <= DAYS_AHEAD; i++) {
      const date = addDays(today, i);
      const weekday = weekdayOfDate(date);

      for (const sc of schedules) {
        if (sc.weekday !== weekday) continue;
        // 季期綁在時段上：只找這個時段的（或所有時段共用的舊季期）；同一個時段的季期日期不會重疊
        const season = seasons.find((se) => (se.schedule_id === null || se.schedule_id === sc.id) && se.start_date <= date && date <= se.end_date);
        const sid = `${sc.id}_${date}`;
        const have = existing.get(sid);

        if (have) {
          // 已經有這一場：不用重算時間（換算時區是這裡最花 CPU 的部分），只看它結束了沒
          if (Date.parse(have.end_at) <= now) continue;
          // 季期晚於場次建立時，補上 season_id
          if (season && have.season_id === null) {
            stmts.push(db.prepare('UPDATE sessions SET season_id = ? WHERE id = ? AND season_id IS NULL').bind(season.id, sid));
          }
        } else {
          const { startTs, endTs } = slotTimes(club, date, sc.start_time, sc.end_time);
          if (endTs <= now) continue;
          const { openTs, closeTs } = regWindow(club, startTs);
          stmts.push(
            db.prepare(
              `INSERT OR IGNORE INTO sessions
                 (id, club_id, schedule_id, season_id, start_at, end_at, venue, court_no, courts, capacity, reg_open_at, reg_close_at, status)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'scheduled')`,
            ).bind(sid, club.id, sc.id, season?.id ?? null, iso(startTs), iso(endTs), sc.venue, sc.court_no, sc.courts, sc.capacity, iso(openTs), iso(closeTs)),
          );
        }
      }
    }
  }
  // 補季打佔位：排程查到有缺的（seed），或這一輪建了場次、補了季期，才需要這一句
  if (withSeasons.length && (seed || stmts.length)) {
    stmts.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO registrations (id, session_id, user_id, kind, status, queued_at, updated_at)
           SELECT s.id || '_s_' || sm.user_id, s.id, sm.user_id, 'season', 'confirmed', ?1, ?1
           FROM sessions s JOIN season_members sm ON sm.season_id = s.season_id
           WHERE s.club_id IN (${withSeasons.map((_, i) => `?${i + 3}`).join(', ')})
             AND s.start_at > ?2 AND s.end_at > ?1 AND s.status NOT IN ('cancelled', 'done')`,
        )
        .bind(nowStr, iso(now - 2 * DAY_MS), ...withSeasons),
    );
  }
  return stmts;
}

/** 依時間推進場次狀態：scheduled → open → closed → done。 */
function advanceStmts(db: D1Database, now: number): D1PreparedStatement[] {
  const t = iso(now);
  return [
    db.prepare(`UPDATE sessions SET status = 'done' WHERE status IN ('scheduled', 'open', 'closed') AND end_at <= ?`).bind(t),
    db.prepare(`UPDATE sessions SET status = 'closed' WHERE status IN ('scheduled', 'open') AND reg_close_at <= ?`).bind(t),
    db.prepare(`UPDATE sessions SET status = 'open' WHERE status = 'scheduled' AND reg_open_at <= ? AND reg_close_at > ?`).bind(t, t),
  ];
}

export async function advanceStatuses(env: Env, now: number): Promise<void> {
  await env.DB.batch(advanceStmts(env.DB, now));
}

// 記帳匯出成 Excel：摘要、季打費名單、臨打費名單、收支明細四個工作表，期間和記帳頁選的一樣。
// 只有管理員能匯出（名單上看得到誰還沒繳；季打成員的唯讀帳本只有金額與人數）。
//
// 下載走「簽過名的短效連結」：LINE 內建的瀏覽器下載不了檔案，頁面要改用手機的瀏覽器開連結，
// 那邊帶不了 LIFF 的 ID token，所以連結本身帶著是誰、哪個球團、哪段期間，10 分鐘內有效；下載時再確認一次還是管理員。

import type { Club, Env, LedgerCategory } from './types';
import { isAdmin } from './types';
import { getClubAndRole } from './db';
import { type LedgerSummary, type Period, ledgerSummary, startRange } from './ledger';
import { localDate, partsIn, zhWeekday, weekdayOfDate } from './time';
import { type Cell, type Sheet, xlsx } from './xlsx';

const LINK_TTL_MS = 10 * 60_000;
const CATEGORY: Record<LedgerCategory, string> = { venue: '場地費', shuttle: '羽球費', other_expense: '其他支出', other_income: '其他收入' };

export interface SeasonFeeRow {
  season: string;
  /** 這一季是哪個時段的，例如「每週日 18:00–20:00」；所有時段共用的舊季期是「所有時段」 */
  slot: string;
  name: string;
  fee: number;
  status: '已繳' | '未繳' | '免季費';
  /** 勾已繳的日期（球團時區） */
  paidOn: string | null;
}

export interface CasualFeeRow {
  date: string;
  time: string;
  name: string;
  /** 已收的金額，或未收的應收金額（沒填的用球團臨打費估算）；不收、沒設定臨打費的是 null */
  amount: number | null;
  /** 只講錢：點名缺席或請假、又沒收錢的是「不收」（記帳不算未收），原因寫在備註 */
  status: '已收' | '未收' | '不收';
  /** 點名頁記的（沒點名是 null） */
  attendance: '出席' | '缺席' | '請假' | null;
  note: string;
}

export interface LedgerExport {
  period: Period;
  summary: LedgerSummary;
  seasons: SeasonFeeRow[];
  casual: CasualFeeRow[];
  entries: { date: string; category: LedgerCategory; amount: number; note: string | null }[];
}

/**
 * 匯出用的資料。名單的範圍和 ledgerSummary 的算法一致，合計對得起來：
 * - 季打費：季期開始日落在期間內、季費大於 0 的季期，所有季打成員（免季費的也列出來，不算錢）；
 *   金額是每個人的季費（管理員調整過的用調整的）。季期的季費是 0、但有人調整成要收的，那個人也列
 * - 臨打費：場次在期間內，勾了已收的（不管後來有沒有取消），以及已開打、未取消的場次裡沒收的正取臨打
 */
export async function ledgerExport(env: Env, club: Club, period: Period, now = Date.now()): Promise<LedgerExport> {
  const tz = club.timezone;
  const { lo, hi } = startRange(club, period);
  const [seasonRes, casualRes, entryRes] = await env.DB.batch([
    env.DB.prepare(
      `SELECT se.name AS season, COALESCE(sm.fee_amount, se.fee) AS fee, COALESCE(m.nickname, u.display_name) AS name,
              sm.fee_paid, sm.paid_at, sm.fee_exempt, sc.weekday, sc.start_time, sc.end_time
       FROM seasons se
       LEFT JOIN schedules sc ON sc.id = se.schedule_id
       JOIN season_members sm ON sm.season_id = se.id
       JOIN users u ON u.line_user_id = sm.user_id
       LEFT JOIN club_members m ON m.club_id = se.club_id AND m.user_id = sm.user_id
       WHERE se.club_id = ?1 AND (se.fee > 0 OR sm.fee_amount > 0) AND se.start_date >= ?2 AND se.start_date <= ?3
       ORDER BY se.start_date, sc.weekday, sc.start_time, se.name, name`,
    ).bind(club.id, period.from ?? '0000-00-00', period.to ?? '9999-12-31'),
    env.DB.prepare(
      `SELECT s.start_at, s.status AS session_status, r.status, r.guest_name, COALESCE(m.nickname, u.display_name) AS name,
              r.attended, r.fee_paid, r.fee_amount
       FROM sessions s
       JOIN registrations r ON r.session_id = s.id
       JOIN users u ON u.line_user_id = r.user_id
       LEFT JOIN club_members m ON m.club_id = s.club_id AND m.user_id = r.user_id
       WHERE s.club_id = ?1 AND r.kind = 'casual' AND s.start_at >= ?2 AND s.start_at < ?3
         AND (r.fee_paid = 1 OR (r.status = 'confirmed' AND s.status <> 'cancelled' AND s.start_at <= ?4))
       ORDER BY s.start_at, r.queued_at, r.rowid`,
    ).bind(club.id, lo, hi, new Date(now).toISOString()),
    env.DB.prepare(
      `SELECT occurred_on, category, amount, note FROM ledger_entries
       WHERE club_id = ? AND occurred_on >= ? AND occurred_on <= ?
       ORDER BY occurred_on, created_at, rowid`,
    ).bind(club.id, period.from ?? '0000-00-00', period.to ?? '9999-12-31'),
  ]);
  type SeasonDb = {
    season: string; fee: number; name: string; fee_paid: number; paid_at: string | null; fee_exempt: number;
    weekday: number | null; start_time: string | null; end_time: string | null;
  };
  type CasualDb = {
    start_at: string;
    session_status: string;
    status: string;
    guest_name: string | null;
    name: string;
    attended: number | null;
    fee_paid: number;
    fee_amount: number | null;
  };
  type EntryDb = { occurred_on: string; category: LedgerCategory; amount: number; note: string | null };

  const seasons = (seasonRes.results as SeasonDb[]).map((r): SeasonFeeRow => ({
    season: r.season,
    slot: r.weekday === null ? '所有時段' : `每週${zhWeekday(r.weekday)} ${r.start_time}–${r.end_time}`,
    name: r.name,
    fee: r.fee,
    status: r.fee_exempt ? '免季費' : r.fee_paid ? '已繳' : '未繳',
    paidOn: r.fee_paid && r.paid_at ? localDate(Date.parse(r.paid_at), tz) : null,
  }));

  const casual = (casualRes.results as CasualDb[]).map((r): CasualFeeRow => {
    const ts = Date.parse(r.start_at);
    const p = partsIn(ts, tz);
    const day = localDate(ts, tz);
    const attendance = r.attended === 1 ? '出席' : r.attended === 0 ? '缺席' : r.attended === 2 ? '請假' : null;
    // 點名時請假、缺席的一律寫在備註（收了錢的也寫），使用者 2026-10-26 要求
    const notes = [
      attendance === '請假' ? '點名時請假' : attendance === '缺席' ? '點名缺席' : '',
      r.session_status === 'cancelled' ? '場次已取消' : '',
      r.status === 'cancelled' ? '報名已取消' : r.status === 'waitlist' ? '候補' : '',
    ].filter(Boolean);
    const base = {
      date: `${day}（${zhWeekday(weekdayOfDate(day))}）`,
      time: `${p.hour}:${p.minute}`,
      name: r.guest_name ? `${r.guest_name}（${r.name} 的朋友）` : r.name,
      attendance,
      note: notes.join('、'),
    } as const;
    if (r.fee_paid) return { ...base, amount: r.fee_amount, status: '已收' };
    if (attendance === '缺席' || attendance === '請假') return { ...base, amount: null, status: '不收' };
    const fee = r.fee_amount ?? club.casual_fee;
    return { ...base, amount: fee && fee > 0 ? fee : null, status: '未收' };
  });

  return {
    period,
    summary: await ledgerSummary(env, club, period, now),
    seasons,
    casual,
    entries: (entryRes.results as EntryDb[]).map((e) => ({ date: e.occurred_on, category: e.category, amount: e.amount, note: e.note })),
  };
}

const sum = (xs: (number | null)[]) => xs.reduce<number>((n, x) => n + (x ?? 0), 0);

/** 把匯出資料排成四個工作表。 */
export function ledgerSheets(club: Club, d: LedgerExport, now = Date.now()): Sheet[] {
  const s = d.summary;
  const p = partsIn(now, club.timezone);
  const periodText = d.period.from || d.period.to ? `${d.period.from ?? ''} – ${d.period.to ?? ''}` : '全部';

  // 點名時請假、缺席的臨打（不管有沒有收錢）：摘要上也列出人次，看得出未收為什麼比報名的人少
  const marked = (a: CasualFeeRow['attendance']) => d.casual.filter((r) => r.attendance === a).length;
  const summaryRows: Cell[][] = [];
  const summaryBold: number[] = [];
  const add = (row: Cell[], bold = false) => {
    if (bold) summaryBold.push(summaryRows.length);
    summaryRows.push(row);
  };
  add([`${club.name} 記帳`], true);
  add(['期間', periodText]);
  add(['匯出時間', `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`]);
  add([]);
  add(['收入', '金額', '人數'], true);
  add(['季打費（已收）', s.season.paid, `${s.season.paidCount} 人`]);
  add(['季打費未收', s.season.unpaid, `${s.season.unpaidCount} 人`]);
  add(['臨打費（已收）', s.casual.paid, `${s.casual.paidCount} 人次`]);
  add(['臨打費未收', s.casual.unpaid, `${s.casual.unpaidCount} 人次`]);
  if (marked('請假')) add(['臨打點名時請假', null, `${marked('請假')} 人次`]);
  if (marked('缺席')) add(['臨打點名缺席', null, `${marked('缺席')} 人次`]);
  add(['其他收入', s.otherIncome]);
  add(['收入合計（已收）', s.income], true);
  add(['場地費', s.venue]);
  add(['羽球費', s.shuttle]);
  add(['其他支出', s.otherExpense]);
  add(['支出合計', s.expense], true);
  add(['結餘', s.balance], true);
  add([]);
  add(['結餘 = 已收的收入 − 支出，未收的不算在內。季打費記在季期開始日，臨打費記在場次當天。']);
  if (marked('請假') || marked('缺席')) add(['點名時請假或缺席、又沒收錢的臨打不算未收，在「臨打費」的備註看得到是誰。']);
  add(['季打費、臨打費的名單在另外兩個工作表；場地費、羽球費等在「收支明細」。']);
  const summary: Sheet = { name: '摘要', widths: [18, 12, 14], bold: summaryBold, rows: summaryRows };

  const seasonRows: Cell[][] = [['季期', '時段', '姓名', '季費', '狀態', '勾已繳日期']];
  for (const r of d.seasons) seasonRows.push([r.season, r.slot, r.name, r.status === '免季費' ? null : r.fee, r.status, r.paidOn]);
  const byStatus = (st: SeasonFeeRow['status']) => d.seasons.filter((r) => r.status === st);
  const seasonTotals: Cell[][] = d.seasons.length
    ? [
        [],
        ['合計', '', `已繳 ${byStatus('已繳').length} 人`, sum(byStatus('已繳').map((r) => r.fee))],
        ['', '', `未繳 ${byStatus('未繳').length} 人`, sum(byStatus('未繳').map((r) => r.fee))],
        ...(byStatus('免季費').length ? [['', '', `免季費 ${byStatus('免季費').length} 人`]] : []),
      ]
    : [['這段期間沒有要收季費的季期']];
  const seasonSheet: Sheet = {
    name: '季打費',
    widths: [16, 18, 16, 10, 8, 14],
    bold: [0, ...seasonTotals.map((_, i) => seasonRows.length + i)],
    rows: [...seasonRows, ...seasonTotals],
  };

  const casualRows: Cell[][] = [['日期', '時間', '姓名', '金額', '狀態', '備註']];
  for (const r of d.casual) casualRows.push([r.date, r.time, r.name, r.amount, r.status, r.note]);
  const paid = d.casual.filter((r) => r.status === '已收');
  const unpaid = d.casual.filter((r) => r.status === '未收' && r.amount);
  const casualTotals: Cell[][] = d.casual.length
    ? [[], ['合計', '', `已收 ${paid.length} 人次`, sum(paid.map((r) => r.amount))], ['', '', `未收 ${unpaid.length} 人次`, sum(unpaid.map((r) => r.amount))]]
    : [['這段期間沒有臨打費紀錄']];
  const casualSheet: Sheet = {
    name: '臨打費',
    widths: [16, 7, 24, 9, 7, 16],
    bold: [0, ...casualTotals.map((_, i) => casualRows.length + i)],
    rows: [...casualRows, ...casualTotals],
  };

  const entryRows: Cell[][] = [['日期', '類別', '收入', '支出', '備註']];
  for (const e of d.entries) {
    const income = e.category === 'other_income';
    entryRows.push([e.date, CATEGORY[e.category], income ? e.amount : null, income ? null : e.amount, e.note]);
  }
  const entryTotals: Cell[][] = d.entries.length
    ? [[], ['合計', '', sum(d.entries.filter((e) => e.category === 'other_income').map((e) => e.amount)), sum(d.entries.filter((e) => e.category !== 'other_income').map((e) => e.amount))]]
    : [['這段期間沒有登記場地費、羽球費等收支']];
  const entrySheet: Sheet = {
    name: '收支明細',
    widths: [12, 10, 10, 10, 30],
    bold: [0, ...entryTotals.map((_, i) => entryRows.length + i)],
    rows: [...entryRows, ...entryTotals],
  };

  return [summary, seasonSheet, casualSheet, entrySheet];
}

/** 下載的檔名，例如「快樂羽球團記帳_2026-10-01_2026-12-31.xlsx」。 */
export function exportFilename(club: Club, period: Period): string {
  const name = club.name.replace(/[\\/:*?"<>|\u0000-\u001F]/g, '').trim() || '球團';
  const range = period.from || period.to ? `${period.from ?? '開始'}_${period.to ?? '至今'}` : '全部';
  return `${name}記帳_${range}.xlsx`;
}

// ---------- 下載連結 ----------

interface ExportClaim {
  /** 球團 id */
  c: string;
  /** 匯出的管理員 */
  u: string;
  f: string | null;
  t: string | null;
  /** 到期時間（毫秒） */
  e: number;
}

const te = new TextEncoder();
const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (ch) => ch.charCodeAt(0));

// 用 channel secret 加上用途前綴當簽章金鑰，不用另外設定 secret；換 channel secret 之後舊連結就失效
const signingKey = (env: Env) =>
  crypto.subtle.importKey('raw', te.encode(`ledger-export:${env.LINE_CHANNEL_SECRET}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);

export async function exportLink(env: Env, clubId: string, userId: string, period: Period, now = Date.now()): Promise<string> {
  const claim: ExportClaim = { c: clubId, u: userId, f: period.from, t: period.to, e: now + LINK_TTL_MS };
  const body = b64url(te.encode(JSON.stringify(claim)));
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', await signingKey(env), te.encode(body)));
  return `/exports/ledger/${body}.${b64url(sig)}`;
}

async function readClaim(env: Env, token: string, now: number): Promise<ExportClaim | null> {
  const [body, sig, extra] = token.split('.');
  if (!body || !sig || extra !== undefined) return null;
  try {
    if (!(await crypto.subtle.verify('HMAC', await signingKey(env), unb64url(sig), te.encode(body)))) return null;
    const claim = JSON.parse(new TextDecoder().decode(unb64url(body))) as ExportClaim;
    return typeof claim.e === 'number' && claim.e > now ? claim : null;
  } catch {
    return null;
  }
}

/** 給瀏覽器看的錯誤（下載連結是直接在瀏覽器開的，不是頁面程式呼叫的）。 */
const plain = (status: number, text: string) =>
  new Response(text, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });

/** GET /api/exports/ledger/:token */
export async function ledgerDownload(env: Env, token: string, now = Date.now()): Promise<Response> {
  const claim = await readClaim(env, token, now);
  if (!claim) return plain(403, '下載連結已過期或不正確，請回到「管理 → 記帳」重新按「匯出 Excel」。');
  const { club, role } = await getClubAndRole(env.DB, claim.c, claim.u);
  if (!club) return plain(404, '找不到這個球團');
  if (!isAdmin(role)) return plain(403, '只有管理員可以匯出記帳');
  const period: Period = { from: claim.f, to: claim.t };
  const bytes = xlsx(ledgerSheets(club, await ledgerExport(env, club, period, now), now));
  const filename = exportFilename(club, period);
  return new Response(bytes, {
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      // 中文檔名用 filename*；舊瀏覽器退回英文檔名
      'Content-Disposition': `attachment; filename="ledger.xlsx"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      'Cache-Control': 'no-store',
    },
  });
}

import assert from 'node:assert/strict';
import { createTestDb } from './d1.mts';
const SRC = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const m = await import(SRC + '/src/manage.ts');
const svc = await import(SRC + '/src/service.ts');
const notify = await import(SRC + '/src/notify.ts');
const { UserError } = await import(SRC + '/src/types.ts');

const { DB, q } = createTestDb(SRC + '/schema.sql');
const env: any = { DB };
const now = new Date().toISOString();
for (const [id, n] of [['U1','甲'],['U2','乙'],['U3','丙'],['U4','丁'],['U5','戊']]) q('INSERT INTO users VALUES (?,?,NULL,?)', id, n, now);
q(`INSERT INTO clubs (id, line_group_id, name, casual_fee, created_at) VALUES ('c1','G1','測試',200,?)`, now);
q(`INSERT INTO club_members (club_id, user_id, role, joined_at) VALUES ('c1','U1','owner',?)`, now);
for (const u of ['U2','U3','U4','U5']) q(`INSERT INTO club_members (club_id, user_id, role, joined_at) VALUES ('c1',?,'member',?)`, u, now);
const club = () => q(`SELECT * FROM clubs WHERE id='c1'`)[0];
const reg = (sid: string, uid: string, kind = '%') => q(`SELECT * FROM registrations WHERE session_id=? AND user_id=? AND kind LIKE ? AND status<>'cancelled'`, sid, uid, kind)[0];
const isUserError = (re: RegExp) => (e: any) => e instanceof UserError && re.test(e.message);

// 時段 → 季期 → 季打成員
const sc = await m.createSchedule(env, club(), { weekday: 3, startTime: '20:00', endTime: '22:00', venue: '體育館', courtNo: ' 第 5 場 ', courts: 1, capacity: 3 });
assert.equal(sc.court_no, '第 5 場');
const futureYear = new Date().getFullYear();
const se = await m.createSeason(env, club(), { name: '本季', startDate: `${futureYear}-01-01`, endDate: `${futureYear + 1}-12-31`, fee: 3000 });
await assert.rejects(m.createSeason(env, club(), { name: '重疊', startDate: `${futureYear}-06-01`, endDate: `${futureYear}-07-01`, fee: 1 }), isUserError(/重疊/));
await m.addSeasonMembers(env, club(), se.id, ['U1', 'U2']);
const sessions = q(`SELECT * FROM sessions WHERE schedule_id=? ORDER BY start_at`, sc.id);
assert.ok(sessions.length >= 4, '產生場次');
assert.ok(sessions.every((s: any) => s.season_id === se.id), '場次掛上季期');
assert.ok(sessions.every((s: any) => s.court_no === '第 5 場'), '場次帶入時段的第幾場地');
const sid = sessions[0].id;
assert.equal(q(`SELECT COUNT(*) n FROM registrations WHERE session_id=? AND kind='season' AND status='confirmed'`, sid)[0].n, 2);

// 臨打報名（先把這場打開）
q(`UPDATE sessions SET status='open' WHERE id=?`, sid);
const S = () => q(`SELECT * FROM sessions WHERE id=?`, sid)[0];
await svc.register(env, club(), S(), 'U3');
await svc.register(env, club(), S(), 'U4');
assert.equal(reg(sid, 'U3').status, 'confirmed');
assert.equal(reg(sid, 'U4').status, 'waitlist');

// 調低上限：最後報名的臨打正取（丙）退回候補，排在丁前面
let ch = await m.setSessionCapacity(env, club(), sid, 2);
assert.deepEqual(ch.demoted.map((x: any) => x.p.user_id), ['U3']);
assert.equal(reg(sid, 'U3').status, 'waitlist');
assert.equal((await m.listAdminSessions(env, club())).length > 0, true);
assert.equal(await svc.waitlistPosition(DB, reg(sid, 'U3')), 1, '丙排在丁前面');
// 調高上限：依序遞補
ch = await m.setSessionCapacity(env, club(), sid, 4);
assert.deepEqual(ch.promoted.map((x: any) => x.p.user_id), ['U3', 'U4']);

// 臨打成員改成季打：季打那筆取代臨打那筆
await m.addSeasonMembers(env, club(), se.id, ['U4']);
assert.equal(reg(sid, 'U4').kind, 'season');
assert.equal(reg(sid, 'U4', 'casual'), undefined);
// 移出季打再加回：恢復為正取
await m.removeSeasonMember(env, club(), se.id, 'U4');
assert.equal(reg(sid, 'U4'), undefined);
await m.addSeasonMembers(env, club(), se.id, ['U4']);
assert.equal(reg(sid, 'U4').status, 'confirmed');
await assert.rejects(m.addSeasonMembers(env, club(), se.id, ['NOPE']), isUserError(/球團成員/));

// 季費
await m.setSeasonFeePaid(env, club(), se.id, 'U1', true);
const seasons = await m.listSeasons(env, club());
assert.equal(seasons[0].members.find((x: any) => x.userId === 'U1').feePaid, true);
// 個人季費：預設是季期的季費；調整後只影響這個人，已繳的也能改；清空或填回季期的季費 = 回到預設（之後改季費會跟著變）
const feeOf = async (uid: string) => {
  const x = (await m.listSeasons(env, club()))[0].members.find((y: any) => y.userId === uid);
  return [x.fee, x.feeAmount];
};
assert.deepEqual(await feeOf('U2'), [3000, null]);
assert.equal(await m.setSeasonFeeAmount(env, club(), se.id, 'U2', '1500'), 1500);
assert.equal(await m.setSeasonFeeAmount(env, club(), se.id, 'U1', 2500), 2500);
assert.deepEqual([await feeOf('U1'), await feeOf('U2')], [[2500, 2500], [1500, 1500]]);
await m.updateSeason(env, club(), se.id, { fee: 3200 });
assert.deepEqual(await feeOf('U2'), [1500, 1500], '調整過的不跟著季期的季費變');
assert.equal(await m.setSeasonFeeAmount(env, club(), se.id, 'U2', 3200), 3200);
assert.deepEqual(await feeOf('U2'), [3200, null], '和季期的季費相同 = 不算調整');
assert.equal(await m.setSeasonFeeAmount(env, club(), se.id, 'U1', ''), 3200);
assert.deepEqual(await feeOf('U1'), [3200, null]);
await m.updateSeason(env, club(), se.id, { fee: 3000 });
assert.deepEqual(await feeOf('U1'), [3000, null], '沒調整的跟著季期的季費');
await assert.rejects(m.setSeasonFeeAmount(env, club(), se.id, 'U2', 0), isUserError(/請勾「免季費」/));
await assert.rejects(m.setSeasonFeeAmount(env, club(), se.id, 'U2', -5), isUserError(/季費需為/));
await assert.rejects(m.setSeasonFeeAmount(env, club(), se.id, 'U2', 1.5), isUserError(/季費需為/));
await assert.rejects(m.setSeasonFeeAmount(env, club(), se.id, 'U-nobody', 100), isUserError(/不在這季的季打名單上/));
await assert.rejects(m.setSeasonFeeAmount(env, club(), 'nope', 'U2', 100), isUserError(/找不到這個季期/));
// 封存：季期結束（球團時區的今天之後）才能封存；只是收到頁面最下面，名單、已繳照樣能改
await assert.rejects(m.setSeasonArchived(env, club(), se.id, true), isUserError(/季期結束後才能封存/));
const afterEnd = Date.parse(`${futureYear + 2}-01-01T00:00:00+08:00`);
await assert.rejects(m.setSeasonArchived(env, club(), se.id, true, afterEnd - 1), isUserError(/季期結束後才能封存/), '最後一天（台北）還不行');
await m.setSeasonArchived(env, club(), se.id, true, afterEnd);
await m.setSeasonArchived(env, club(), se.id, true, afterEnd + 86_400_000);
assert.equal((await m.listSeasons(env, club()))[0].archived_at, new Date(afterEnd).toISOString(), '重複封存不改時間');
await m.setSeasonFeePaid(env, club(), se.id, 'U2', true);
await m.setSeasonFeePaid(env, club(), se.id, 'U2', false);
await m.setSeasonArchived(env, club(), se.id, false);
assert.equal((await m.listSeasons(env, club()))[0].archived_at, null);

// 修改時段：上限 3 → 這場正取 4 人（季打 3 + 丙），退回丙
ch = await m.updateSchedule(env, club(), sc.id, { capacity: 3, startTime: '19:30' });
assert.ok(ch.demoted.some((x: any) => x.session.id === sid && x.p.user_id === 'U3'));
assert.ok(S().start_at.endsWith('11:30:00.000Z'), '開始時間改為 19:30（台北）');
await assert.rejects(m.updateSchedule(env, club(), sc.id, { weekday: 4 }), isUserError(/星期不能修改/));

// 第幾場地：單場可以另外改；時段的第幾場地沒動時，改時段不會蓋掉單場改過的
const sid2 = sessions[1].id;
const courtOf = (id: string) => q(`SELECT court_no FROM sessions WHERE id=?`, id)[0].court_no;
assert.equal(await m.setSessionCourt(env, club(), sid2, ' 第 1、2 場 '), '第 1、2 場');
await m.updateSchedule(env, club(), sc.id, { venue: '新體育館' });
assert.deepEqual([courtOf(sid), courtOf(sid2), S().venue], ['第 5 場', '第 1、2 場', '新體育館']);
// 時段的第幾場地改了：還沒開打的場次全部跟著換
await m.updateSchedule(env, club(), sc.id, { courtNo: '第 7、8 場' });
assert.deepEqual([courtOf(sid), courtOf(sid2)], ['第 7、8 場', '第 7、8 場']);
assert.equal(await m.setSessionCourt(env, club(), sid2, ''), null, '清空 = 不顯示');
assert.equal(courtOf(sid2), null);
await assert.rejects(m.setSessionCourt(env, club(), sid2, 'x'.repeat(21)), isUserError(/第幾場地最多 20 個字/));
await assert.rejects(m.setSessionCourt(env, club(), 'nope', '1'), isUserError(/找不到這個場次/));

// 報名規則：開放天數 30 → 未來場次都進入報名中
await m.updateSettings(env, club(), { regOpenDaysBefore: 30, regOpenTime: '00:00', casualFees: '250', cancelDeadlineMinutesBefore: 60 });
assert.ok(q(`SELECT status FROM sessions WHERE schedule_id=?`, sc.id).every((r: any) => r.status === 'open'));
assert.equal(club().cancel_deadline_minutes_before, 60);
// 球團規則／備註：多行文字，前後空白去掉；清空 = 不顯示；沒帶的欄位不動
await m.updateSettings(env, club(), { rules: '\n1. 臨打費現場收\n2. 程度 4–8 級\n' });
assert.equal(club().rules, '1. 臨打費現場收\n2. 程度 4–8 級');
await m.updateSettings(env, club(), { casualFees: '250' });
assert.equal(club().rules, '1. 臨打費現場收\n2. 程度 4–8 級');
await assert.rejects(m.updateSettings(env, club(), { rules: 'x'.repeat(1001) }), isUserError(/球團規則最多 1000 個字/));
await m.updateSettings(env, club(), { rules: '  ' });
assert.equal(club().rules, null);
await assert.rejects(m.updateSettings(env, club(), { regOpenTime: '25:00' }), isUserError(/HH:mm/));

// 臨時加場與代報名
const d = new Date(Date.now() + 10 * 86400e3).toISOString().slice(0, 10);
const extra = await m.createExtraSession(env, club(), { date: d, startTime: '09:00', endTime: '11:00', venue: '別館', courtNo: 'A、B 場', courts: 2, capacity: 8 });
assert.equal(extra.season_id, null);
assert.equal(extra.court_no, 'A、B 場');
assert.deepEqual(await m.adminRegister(env, club(), extra.id, 'U5', '朋友A'), { status: 'confirmed', position: 0 });

// 管理員取消季打 → 改為請假並遞補
const before = reg(sid, 'U2');
ch = await m.adminCancelRegistration(env, club(), sid, before.id);
assert.equal(q(`SELECT status FROM registrations WHERE id=?`, before.id)[0].status, 'leave');
assert.deepEqual(ch.promoted.map((x: any) => x.p.user_id), ['U3']);

// 點名收費
const r3 = reg(sid, 'U3');
await m.setAttendance(env, club(), sid, r3.id, { feePaid: true }, 'U1');
const after = q(`SELECT * FROM registrations WHERE id=?`, r3.id)[0];
assert.equal(after.fee_amount, 250);
assert.equal(after.attended, 1);
await assert.rejects(m.setAttendance(env, club(), sid, reg(sid, 'U1').id, { feePaid: true }, 'U1'), isUserError(/季費/));
const att = await m.attendanceList(env, club(), sid);
assert.equal(att.rows[0].kind, 'season', '季打排前面');
// 請假的季打不在出席名單裡，另外列出來（點名頁可以代銷假）
assert.deepEqual(att.leave.map((r: any) => r.id), [before.id]);
assert.ok(!att.rows.some((r: any) => r.id === before.id));
// 全部勾選出席：正取的都記成有來（記成缺席的也改），請假的、收費都不動
await m.setAttendance(env, club(), sid, reg(sid, 'U1').id, { attended: false }, 'U1');
const attRows = () => q(`SELECT user_id, status, attended, fee_paid, fee_amount FROM registrations WHERE session_id=? AND status<>'cancelled' ORDER BY user_id`, sid).map((r: any) => ({ ...r }));
const beforeAll = attRows();
const unchecked = beforeAll.filter((r: any) => r.status === 'confirmed' && r.attended !== 1);
assert.ok(unchecked.some((r: any) => r.user_id === 'U1') && unchecked.length < beforeAll.filter((r: any) => r.status === 'confirmed').length);
assert.equal(await m.setAttendanceAll(env, club(), sid, 'U2'), unchecked.length, '只改還沒勾的');
assert.deepEqual(
  attRows(),
  beforeAll.map((r: any) => (r.status === 'confirmed' ? { ...r, attended: 1 } : r)),
);
assert.equal(reg(sid, 'U2').status, 'leave');
assert.equal(await m.setAttendanceAll(env, club(), sid, 'U2'), 0, '都勾過了就不用改');
// 臨時請假（點名頁標的）：只是紀錄，還是正取、不遞補；不算出席；全部勾選不會蓋掉
const statuses = () => q(`SELECT user_id, status FROM registrations WHERE session_id=? ORDER BY rowid`, sid).map((r: any) => ({ ...r }));
const st0 = statuses();
await m.setAttendance(env, club(), sid, reg(sid, 'U1').id, { leave: true }, 'U2');
assert.equal(reg(sid, 'U1').attended, m.ATTEND_LEAVE);
assert.deepEqual(statuses(), st0, '報名狀態不動、沒人遞補');
const lrow = (await m.attendanceList(env, club(), sid)).rows.find((r: any) => r.userId === 'U1');
assert.deepEqual([lrow.onLeave, lrow.attended], [true, false]);
assert.equal(await m.setAttendanceAll(env, club(), sid, 'U2'), 0, '請假的不會被全部勾選改成出席');
assert.equal(reg(sid, 'U1').attended, m.ATTEND_LEAVE);
// 臨打（丙，已收）標請假：收費不動，之後再勾已收也維持請假
assert.equal(reg(sid, 'U3').kind, 'casual');
await m.setAttendance(env, club(), sid, reg(sid, 'U3').id, { leave: true }, 'U2');
await m.setAttendance(env, club(), sid, reg(sid, 'U3').id, { feePaid: true }, 'U2');
assert.deepEqual([reg(sid, 'U3').attended, reg(sid, 'U3').fee_paid, reg(sid, 'U3').fee_amount], [m.ATTEND_LEAVE, 1, 250]);
await m.setAttendance(env, club(), sid, reg(sid, 'U3').id, { leave: false }, 'U2');
assert.equal(reg(sid, 'U3').attended, null, '取消請假 → 回到還沒點名');
await m.setAttendance(env, club(), sid, reg(sid, 'U3').id, { attended: true }, 'U2');
// 勾出席就不是請假；取消請假不會動到出席
await m.setAttendance(env, club(), sid, reg(sid, 'U1').id, { attended: true }, 'U2');
assert.equal(reg(sid, 'U1').attended, 1);
await m.setAttendance(env, club(), sid, reg(sid, 'U1').id, { leave: false }, 'U2');
assert.equal(reg(sid, 'U1').attended, 1);
// 封存：結束後才能封存；只是不列在場次列表（清單照樣回傳 archived_at，頁面收到最下面），點名收費照樣能改
await assert.rejects(m.setSessionArchived(env, club(), sid, true), isUserError(/場次結束後才能封存/));
await assert.rejects(m.setSessionArchived(env, club(), 'nope', true), isUserError(/找不到這個場次/));
const status0 = S().status;
q(`UPDATE sessions SET status='done' WHERE id=?`, sid);
const archivedAt = '2026-11-16T00:00:00.000Z';
await m.setSessionArchived(env, club(), sid, true, Date.parse(archivedAt));
await m.setSessionArchived(env, club(), sid, true, Date.parse(archivedAt) + 86_400_000);
assert.equal(S().archived_at, archivedAt, '重複封存不改時間');
assert.equal((await m.listAdminSessions(env, club())).find((x: any) => x.id === sid).archived_at, archivedAt);
assert.equal((await m.attendanceList(env, club(), sid)).session.archived_at, archivedAt);
await m.setAttendance(env, club(), sid, reg(sid, 'U1').id, { attended: false }, 'U2');
await m.setAttendance(env, club(), sid, reg(sid, 'U1').id, { attended: true }, 'U2');
assert.equal(reg(sid, 'U1').attended, 1);
await m.setSessionArchived(env, club(), sid, false);
assert.equal(S().archived_at, null);
q(`UPDATE sessions SET status=? WHERE id=?`, status0, sid);

// 臨打費設定多個價錢（2026-11-29 起不分男女）：一行一個、後面可以加說明，第一行是預設（也存在 casual_fee）
await m.updateSettings(env, club(), { casualFees: ' 250 \n200 學生\n＄150元 新朋友\n' });
assert.equal(club().casual_fee, 250);
assert.deepEqual(JSON.parse(club().casual_fees), [{ amount: 250, label: null }, { amount: 200, label: '學生' }, { amount: 150, label: '新朋友' }]);
assert.deepEqual(svc.feeOptions(club()).map((o: any) => o.amount), [250, 200, 150]);
assert.deepEqual(m.parseFeeOptions([{ amount: 100, label: '' }, { amount: '80', label: '小孩' }]), [{ amount: 100, label: null }, { amount: 80, label: '小孩' }]);
await assert.rejects(m.updateSettings(env, club(), { casualFees: ' \n ' }), isUserError(/請至少設定一個臨打費/));
await assert.rejects(m.updateSettings(env, club(), { casualFees: '250\n250 學生' }), isUserError(/臨打費 \$250 重複了/));
await assert.rejects(m.updateSettings(env, club(), { casualFees: '學生 200' }), isUserError(/看不懂/));
await assert.rejects(m.updateSettings(env, club(), { casualFees: '1\n2\n3\n4\n5\n6\n7' }), isUserError(/最多設定 6 個價錢/));
await assert.rejects(m.updateSettings(env, club(), { casualFees: '200 這是一個很長很長的說明喔' }), isUserError(/說明最多 10 個字/));
assert.equal(club().casual_fee, 250, '設定失敗什麼都不改');
// 沒設定或資料壞掉：只有 casual_fee 一個價錢
assert.deepEqual(svc.feeOptions({ ...club(), casual_fees: null }), [{ amount: 250, label: null }]);
assert.deepEqual(svc.feeOptions({ ...club(), casual_fees: 'oops' }), [{ amount: 250, label: null }]);
// 報名選的要是設定的價錢；沒選 = null（收預設）
assert.deepEqual([svc.pickFee(club(), '200'), svc.pickFee(club(), 150), svc.pickFee(club(), ''), svc.pickFee(club(), null)], [200, 150, null, null]);
assert.throws(() => svc.pickFee(club(), 300), isUserError(/請從球團設定的臨打費裡選一個/));
// 選的價錢只記在這一筆報名（fee_amount）：戊自己（學生 200）、朋友A（前面報的，沒選）、朋友B（新朋友 150）、朋友C（250）、丁自己（沒選）
await m.adminRegister(env, club(), extra.id, 'U5', undefined, { feeAmount: 200, level: 6 });
await m.adminRegister(env, club(), extra.id, 'U5', '朋友B', { feeAmount: 150 });
await m.adminRegister(env, club(), extra.id, 'U5', '朋友C', { feeAmount: 250, level: 12 });
await m.adminRegister(env, club(), extra.id, 'U4');
const xreg = (uid: string, guest: string | null) =>
  q(`SELECT * FROM registrations WHERE session_id=? AND user_id=? AND guest_name IS ?`, extra.id, uid, guest)[0];
assert.deepEqual([xreg('U5', null).fee_amount, xreg('U5', '朋友B').fee_amount, xreg('U5', '朋友A').fee_amount, xreg('U4', null).fee_amount], [200, 150, null, null]);
const xatt = await m.attendanceList(env, club(), extra.id);
const xrow = (name: RegExp) => xatt.rows.find((r: any) => name.test(r.name));
// 點名收費：金額欄帶出報名時選的；沒選的預設是第一個價錢
assert.deepEqual([xrow(/^戊$/).feeAmount, xrow(/朋友B/).feeAmount, xrow(/朋友A/).feeAmount], [200, 150, null]);
assert.ok(xatt.rows.filter((r: any) => r.kind === 'casual').every((r: any) => r.defaultFee === 250));
// 程度：報名時可填 1–18 級，不填也可以；點名名單帶得出來
assert.deepEqual([xrow(/^戊$/).level, xrow(/朋友B/).level, xrow(/朋友C/).level, xrow(/^丁$/).level], [6, null, 12, null]);
assert.deepEqual([m.level(''), m.level(null), m.level('18'), m.level(1)], [null, null, 18, 1]);
for (const bad of [0, 19, 6.5, 'abc']) assert.throws(() => m.level(bad), isUserError(/程度需為 1–18 的整數/));
// 每次報名各自選：戊報另一場時沒選，不沿用上一場的
await svc.register(env, club(), S(), 'U5');
assert.equal(reg(sid, 'U5').fee_amount, null);
// 成員資料、點名名單都沒有性別了
assert.ok(!('gender' in (await m.listMembers(env, club()))[0]));
assert.ok(!('gender' in xrow(/^戊$/)));
assert.ok(!q(`PRAGMA table_info(registrations)`).some((c: any) => c.name === 'gender'));
// 勾已收：報名時選的金額照用；沒選的帶入預設的臨打費；已經填的金額不動
for (const [uid, guest, want] of [['U5', null, 200], ['U5', '朋友A', 250], ['U5', '朋友B', 150], ['U5', '朋友C', 250]] as const) {
  await m.setAttendance(env, club(), extra.id, xreg(uid, guest).id, { feePaid: true }, 'U1');
  assert.equal(xreg(uid, guest).fee_amount, want, `${guest ?? '戊'} 的臨打費`);
}
await m.setAttendance(env, club(), extra.id, xreg('U4', null).id, { feeAmount: 123 }, 'U1');
await m.setAttendance(env, club(), extra.id, xreg('U4', null).id, { feePaid: true }, 'U1');
assert.equal(xreg('U4', null).fee_amount, 123, '點名時可以改成任何金額');
// 改設定：已經報名的照他當時選的；預設改了，沒選的跟著新的預設
await m.updateSettings(env, club(), { casualFees: '260\n200 學生' });
assert.deepEqual([club().casual_fee, xreg('U5', '朋友B').fee_amount], [260, 150]);
assert.equal((await m.attendanceList(env, club(), extra.id)).rows.find((r: any) => r.kind === 'casual').defaultFee, 260);
await m.updateSettings(env, club(), { casualFees: '250' });

// 停用時段：有臨打報名的場次保留，其餘刪除
const res = await m.setScheduleActive(env, club(), sc.id, false);
assert.equal(res.kept, 1);
assert.equal(res.removed, sessions.length - 1);

// 角色
await assert.rejects(m.setRole(env, club(), 'admin', 'U2', 'admin'), isUserError(/擁有者/));
await m.setRole(env, club(), 'owner', 'U2', 'admin');
await m.transferOwner(env, club(), 'U1', 'owner', 'U2');
assert.deepEqual(q(`SELECT user_id, role FROM club_members WHERE user_id IN ('U1','U2') ORDER BY user_id`).map((r: any) => r.role), ['admin', 'owner']);

// ---------- 季期綁時段 ----------
{
  // 兩個時段（週一、週二）：季期只佔自己時段的場次；不同時段的季期日期可以重疊，同一個時段的不行
  const t1 = await m.createSchedule(env, club(), { weekday: 1, startTime: '20:00', endTime: '22:00', venue: 'A館', courts: 1, capacity: 8 });
  const t2 = await m.createSchedule(env, club(), { weekday: 2, startTime: '20:00', endTime: '22:00', venue: 'B館', courts: 1, capacity: 8 });
  const range = { startDate: `${futureYear + 2}-01-01`, endDate: `${futureYear + 2}-03-31` };
  await assert.rejects(m.createSeason(env, club(), { name: '沒選時段', ...range, fee: 1 }), isUserError(/請選擇這一季是哪個時段的/));
  await assert.rejects(m.createSeason(env, club(), { name: 'x', ...range, fee: 1, scheduleId: 'nope' }), isUserError(/找不到這個時段/));
  await assert.rejects(m.createSeason(env, club(), { name: 'x', ...range, fee: 1, scheduleId: sc.id }), isUserError(/已停用/));
  const a = await m.createSeason(env, club(), { name: '週一季', ...range, fee: 1000, scheduleId: t1.id });
  const b = await m.createSeason(env, club(), { name: '週二季', ...range, fee: 1500, scheduleId: t2.id });
  assert.deepEqual([a.schedule_id, b.schedule_id], [t1.id, t2.id]);
  await assert.rejects(
    m.createSeason(env, club(), { name: '週一又一季', startDate: `${futureYear + 2}-03-01`, endDate: `${futureYear + 2}-06-30`, fee: 1, scheduleId: t1.id }),
    isUserError(/和同一個時段的「週一季」重疊/),
  );
  // 還沒有排好的場次（季期在兩年後）：可以改時段；改到已經有同期季期的時段就不行
  await assert.rejects(m.updateSeason(env, club(), a.id, { scheduleId: t2.id }), isUserError(/和同一個時段的「週二季」重疊/));
  const t3 = await m.createSchedule(env, club(), { weekday: 4, startTime: '20:00', endTime: '22:00', venue: 'C館', courts: 1, capacity: 8 });
  await m.updateSeason(env, club(), a.id, { scheduleId: t3.id, name: '週四季' });
  assert.deepEqual({ ...q(`SELECT name, schedule_id FROM seasons WHERE id=?`, a.id)[0] }, { name: '週四季', schedule_id: t3.id });
  const sv = (await m.listSeasons(env, club())).find((x: any) => x.id === a.id);
  assert.equal(sv.session_count, 0);
  // 今年的季期綁在週一（和週三的「本季」日期重疊也可以，不同時段）：週一的場次掛這一季、季打佔位，週二的不掛
  const monSeason = await m.createSeason(env, club(), { name: '今年週一', startDate: `${futureYear}-01-01`, endDate: `${futureYear + 1}-12-31`, fee: 500, scheduleId: t1.id });
  await m.addSeasonMembers(env, club(), monSeason.id, ['U5']);
  const mon = q(`SELECT id, season_id FROM sessions WHERE schedule_id=? ORDER BY start_at`, t1.id);
  const tue = q(`SELECT id, season_id FROM sessions WHERE schedule_id=? ORDER BY start_at`, t2.id);
  assert.ok(mon.length && tue.length);
  assert.ok(mon.every((x: any) => x.season_id === monSeason.id), '這個時段的場次掛這一季');
  assert.ok(tue.every((x: any) => x.season_id === null), '別的時段的場次不掛');
  assert.equal(reg(mon[0].id, 'U5', 'season').status, 'confirmed', '季打佔自己時段的場次');
  assert.equal(reg(tue[0].id, 'U5'), undefined, '不佔別的時段');
  // 有排好的場次之後不能改時段
  assert.equal((await m.listSeasons(env, club())).find((x: any) => x.id === monSeason.id).session_count, mon.length);
  await assert.rejects(m.updateSeason(env, club(), monSeason.id, { scheduleId: t2.id }), isUserError(/已經有排好的場次/));
  await m.updateSeason(env, club(), monSeason.id, { scheduleId: t1.id, fee: 600 });
  assert.equal(q(`SELECT fee FROM seasons WHERE id=?`, monSeason.id)[0].fee, 600, '時段沒變就照樣能改其他的');
  // 收掉這段測試建的東西，後面的測試照舊
  for (const t of [t1, t2, t3]) await m.setScheduleActive(env, club(), t.id, false);
  for (const x of [a, b, monSeason]) {
    q(`DELETE FROM registrations WHERE session_id IN (SELECT id FROM sessions WHERE season_id = ?)`, x.id);
    q(`UPDATE sessions SET season_id = NULL WHERE season_id = ?`, x.id);
    q(`DELETE FROM season_members WHERE season_id = ?`, x.id);
    q(`DELETE FROM seasons WHERE id = ?`, x.id);
  }
}

// ---------- 一鍵新增下一季 ----------
{
  // 名稱與日期：整季（整月）接同樣月數；不是整月接同樣天數；名稱認得出季別就往下數
  const d = (name: string, start: string, end: string) => ({ ...m.nextSeasonDraft({ name, start_date: start, end_date: end }) });
  assert.deepEqual(d('2026第四季', '2026-10-01', '2026-12-31'), { name: '2027第一季', startDate: '2027-01-01', endDate: '2027-03-31' });
  assert.deepEqual(d('2027第一季', '2027-01-01', '2027-03-31'), { name: '2027第二季', startDate: '2027-04-01', endDate: '2027-06-30' });
  assert.deepEqual(d('115年第二季', '2026-04-01', '2026-06-30'), { name: '115年第三季', startDate: '2026-07-01', endDate: '2026-09-30' });
  assert.deepEqual(d('週日 2026 Q4', '2026-10-01', '2026-12-31'), { name: '週日 2027 Q1', startDate: '2027-01-01', endDate: '2027-03-31' });
  assert.deepEqual(d('秋季', '2026-10-25', '2026-12-31'), { name: '秋季（下一季）', startDate: '2027-01-01', endDate: '2027-03-09' }, '季中開始：接同樣天數');
  assert.deepEqual(d('上半年', '2027-01-01', '2027-06-30'), { name: '上半年（下一季）', startDate: '2027-07-01', endDate: '2027-12-31' });
  assert.deepEqual(d('冬季', '2027-12-01', '2028-02-29'), { name: '冬季（下一季）', startDate: '2028-03-01', endDate: '2028-05-31' }, '閏年二月月底也算整月');

  // 照這季複製：同一個時段、季費、季打名單與免季費；不複製已繳、個人調整的季費；已經不在球團的人略過
  const t4 = await m.createSchedule(env, club(), { weekday: 6, startTime: '09:00', endTime: '11:00', venue: 'D館', courts: 1, capacity: 8 });
  q(`INSERT INTO users VALUES ('U9','暫時',NULL,?)`, now);
  q(`INSERT INTO club_members (club_id, user_id, role, joined_at) VALUES ('c1','U9','member',?)`, now);
  const Y = futureYear + 3;
  const src = await m.createSeason(env, club(), { name: `${Y}第四季`, startDate: `${Y}-10-01`, endDate: `${Y}-12-31`, fee: 2000, scheduleId: t4.id });
  await m.addSeasonMembers(env, club(), src.id, ['U1', 'U2', 'U9']);
  await m.setSeasonFeePaid(env, club(), src.id, 'U1', true);
  await m.setSeasonFeeAmount(env, club(), src.id, 'U1', 1500);
  await m.setSeasonFeeExempt(env, club(), src.id, 'U2', true);
  q(`DELETE FROM club_members WHERE user_id = 'U9'`);
  assert.deepEqual({ ...(await m.listSeasons(env, club())).find((x: any) => x.id === src.id).next }, { name: `${Y + 1}第一季`, startDate: `${Y + 1}-01-01`, endDate: `${Y + 1}-03-31` });
  const r = await m.createNextSeason(env, club(), src.id);
  assert.deepEqual([r.season.name, r.season.start_date, r.season.end_date, r.season.fee, r.season.schedule_id, r.members, r.skipped],
    [`${Y + 1}第一季`, `${Y + 1}-01-01`, `${Y + 1}-03-31`, 2000, t4.id, 2, 1]);
  assert.deepEqual(q(`SELECT user_id, fee_paid, fee_exempt, fee_amount FROM season_members WHERE season_id=? ORDER BY user_id`, r.season.id).map((x: any) => ({ ...x })), [
    { user_id: 'U1', fee_paid: 0, fee_exempt: 0, fee_amount: null },
    { user_id: 'U2', fee_paid: 0, fee_exempt: 1, fee_amount: null },
  ]);
  // 從舊的那季再按一次：日期和已經建好的下一季重疊
  await assert.rejects(m.createNextSeason(env, club(), src.id), isUserError(/和同一個時段的「.+第一季」重疊/));
  // 從新的那季再往下接
  const r2 = await m.createNextSeason(env, club(), r.season.id);
  assert.deepEqual([r2.season.name, r2.season.start_date, r2.season.end_date], [`${Y + 1}第二季`, `${Y + 1}-04-01`, `${Y + 1}-06-30`]);
  // 沒綁時段的舊季期不能一鍵新增（要在時段底下新增）
  q(`UPDATE seasons SET schedule_id = NULL WHERE id = ?`, r2.season.id);
  await assert.rejects(m.createNextSeason(env, club(), r2.season.id), isUserError(/沒有指定時段/));
  // 時段停用了也不能
  await m.setScheduleActive(env, club(), t4.id, false);
  await assert.rejects(m.createNextSeason(env, club(), r.season.id), isUserError(/已停用/));
  // 收掉這段測試建的東西
  for (const x of [src, r.season, r2.season]) {
    q(`DELETE FROM season_members WHERE season_id = ?`, x.id);
    q(`DELETE FROM seasons WHERE id = ?`, x.id);
  }
}

// ---------- 不在 LINE 上的季打成員（例如教練） ----------
// 所有時段共用的季期（2026-11-16 之前、有多個時段的球團留下的舊資料，schedule_id 是 NULL）：新時段的場次也佔位
q(`UPDATE seasons SET schedule_id = NULL WHERE id = ?`, se.id);
// 新時段：上限 4，季打 3 人（甲、乙、丁）＋臨打丙 = 滿
const sc2 = await m.createSchedule(env, club(), { weekday: 5, startTime: '19:00', endTime: '21:00', venue: '體育館', courts: 1, capacity: 4 });
const s2 = () => q(`SELECT * FROM sessions WHERE schedule_id=? ORDER BY start_at`, sc2.id)[0];
const sid3 = s2().id;
await svc.register(env, club(), s2(), 'U3');
assert.deepEqual([reg(sid3, 'U3').status, q(`SELECT COUNT(*) n FROM registrations WHERE session_id=? AND status='confirmed'`, sid3)[0].n], ['confirmed', 4]);

await assert.rejects(m.addExternalSeasonMember(env, club(), se.id, '  '), isUserError(/請填寫名字/));
await assert.rejects(m.addExternalSeasonMember(env, club(), 'nope', '王教練'), isUserError(/找不到這個季期/));
assert.equal(q(`SELECT COUNT(*) n FROM users WHERE line_user_id LIKE 'ext%'`)[0].n, 0, '失敗時不會留下建到一半的人');
const coach = await m.addExternalSeasonMember(env, club(), se.id, ' 王教練 ');
assert.ok(coach.userId.startsWith('ext_'));
assert.equal(coach.name, '王教練');
assert.equal(q(`SELECT display_name FROM users WHERE line_user_id=?`, coach.userId)[0].display_name, '王教練');
assert.equal(q(`SELECT role FROM club_members WHERE club_id='c1' AND user_id=?`, coach.userId)[0].role, 'member');
// 免季費由管理員設定：加入時和其他人一樣要繳（不在 LINE 上也一樣）
const exemptOf = (uid: string) => q(`SELECT fee_exempt FROM season_members WHERE season_id=? AND user_id=?`, se.id, uid)[0].fee_exempt;
assert.deepEqual([exemptOf(coach.userId), exemptOf('U1')], [0, 0]);
await m.setSeasonFeeExempt(env, club(), se.id, coach.userId, true);
assert.equal(exemptOf(coach.userId), 1);
await assert.rejects(m.setSeasonFeePaid(env, club(), se.id, coach.userId, true), isUserError(/設定為免季費/));
const seView = (await m.listSeasons(env, club()))[0].members;
assert.deepEqual(seView.filter((x: any) => x.feeExempt || x.external).map((x: any) => [x.name, x.feeExempt, x.external]), [['王教練', true, true]]);
assert.equal(seView.find((x: any) => x.userId === 'U1').feeExempt, false);
// LINE 上的成員也能設免季費；已經勾已繳的要先取消已繳；取消免季費後又可以勾已繳
await m.setSeasonFeePaid(env, club(), se.id, 'U1', true);
await assert.rejects(m.setSeasonFeeExempt(env, club(), se.id, 'U1', true), isUserError(/先取消「已繳」/));
assert.equal(exemptOf('U1'), 0);
await m.setSeasonFeePaid(env, club(), se.id, 'U1', false);
await m.setSeasonFeeExempt(env, club(), se.id, 'U1', true);
assert.equal(exemptOf('U1'), 1);
await m.setSeasonFeeExempt(env, club(), se.id, 'U1', false);
await m.setSeasonFeePaid(env, club(), se.id, 'U1', true);
assert.deepEqual([exemptOf('U1'), q(`SELECT fee_paid FROM season_members WHERE season_id=? AND user_id='U1'`, se.id)[0].fee_paid], [0, 1]);
await m.setSeasonFeePaid(env, club(), se.id, 'U1', false);
// 不在名單上的人、別的季期
await assert.rejects(m.setSeasonFeeExempt(env, club(), se.id, 'U-nobody', true), isUserError(/不在這季的季打名單上/));
await assert.rejects(m.setSeasonFeeExempt(env, club(), 'nope', 'U1', true), isUserError(/找不到這個季期/));
// 佔一個季打名額：滿的那場，最後報名的臨打（丙）退回候補
assert.deepEqual([reg(sid3, coach.userId).kind, reg(sid3, coach.userId).status], ['season', 'confirmed']);
assert.deepEqual(coach.changes.demoted.filter((x: any) => x.session.id === sid3).map((x: any) => x.p.user_id), ['U3']);
assert.equal(reg(sid3, 'U3').status, 'waitlist');
const names3 = async () => (await svc.roster(DB, 'c1', sid3)).confirmed.map((e: any) => `${e.name}:${e.kind}`);
assert.ok((await names3()).includes('王教練:season'), '出現在名單上');
// 同名再加一次：沿用同一個人，不會多一個
assert.equal((await m.addExternalSeasonMember(env, club(), se.id, '王教練')).userId, coach.userId);
assert.equal(q(`SELECT COUNT(*) n FROM users WHERE line_user_id LIKE 'ext%'`)[0].n, 1);
// 成員名單：標成非 LINE，不能當管理員或擁有者
const mv = await m.listMembers(env, club());
assert.deepEqual(mv.filter((x: any) => x.external).map((x: any) => x.displayName), ['王教練']);
await assert.rejects(m.setRole(env, club(), 'owner', coach.userId, 'admin'), isUserError(/不在 LINE 上的人不能設為管理員/));
await assert.rejects(m.transferOwner(env, club(), 'U2', 'owner', coach.userId), isUserError(/不能轉移給不在 LINE 上的人/));

// 他沒辦法自己操作：管理員代請假（丙遞補）、代銷假（已滿 → 候補第一位）
const coachReg = reg(sid3, coach.userId);
ch = await m.adminCancelRegistration(env, club(), sid3, coachReg.id);
assert.deepEqual(ch.promoted.map((x: any) => x.p.user_id), ['U3']);
assert.deepEqual(await m.adminUnleave(env, club(), sid3, coachReg.id), { status: 'waitlist', position: 1 });
await assert.rejects(m.adminUnleave(env, club(), sid3, coachReg.id), isUserError(/沒有請假/));
await assert.rejects(m.adminUnleave(env, club(), sid3, reg(sid3, 'U3').id), isUserError(/沒有請假/));
// 丙取消 → 教練遞補。通知沒辦法 @ 他，改用名字（一般文字訊息）；LINE 成員照常 @
const promoted = await svc.cancel(env, club(), s2(), 'U3', undefined, true);
assert.equal(promoted.user_id, coach.userId);
const notice = await notify.promotedMessage(env, club(), s2(), promoted);
assert.equal(notice.type, 'text');
assert.match(notice.text, /^王教練 已從候補遞補為正取（/);
const lineNotice = await notify.promotedMessage(env, club(), s2(), { id: 'x', user_id: 'U3', guest_name: '小明' });
assert.equal(lineNotice.type, 'textV2');
assert.match(lineNotice.text, /^\{u0\} 你的朋友 小明 已從候補遞補為正取（/);
assert.equal(lineNotice.substitution.u0.mentionee.userId, 'U3');
assert.match((await notify.promotedMessage(env, club(), s2(), { id: 'x', user_id: coach.userId, guest_name: '小明' })).text, /^王教練 的朋友 小明 已從候補遞補為正取（/);
// 有空位時代銷假 → 直接正取
await m.adminCancelRegistration(env, club(), sid3, coachReg.id);
assert.deepEqual(await m.adminUnleave(env, club(), sid3, coachReg.id), { status: 'confirmed', position: 0 });
// 開打後、結束前：成員自己不能銷假，管理員可以（點名時按錯請假要能改回來）；結束後都不行
const orig3 = s2();
q(`UPDATE sessions SET start_at=?, status='closed' WHERE id=?`, new Date(Date.now() - 60e3).toISOString(), sid3);
await m.adminCancelRegistration(env, club(), sid3, coachReg.id);
await assert.rejects(svc.unleave(env, s2(), coach.userId), isUserError(/已經開始/));
assert.deepEqual(await m.adminUnleave(env, club(), sid3, coachReg.id), { status: 'confirmed', position: 0 });
await m.adminCancelRegistration(env, club(), sid3, coachReg.id);
q(`UPDATE sessions SET status='done' WHERE id=?`, sid3);
await assert.rejects(m.adminUnleave(env, club(), sid3, coachReg.id), isUserError(/已取消或結束/));
q(`UPDATE sessions SET start_at=?, status=? WHERE id=?`, orig3.start_at, orig3.status, sid3);
await m.adminUnleave(env, club(), sid3, coachReg.id);
assert.equal(reg(sid3, coach.userId).status, 'confirmed');

// 移除：只能移除非 LINE 的人；還在沒結束的季期裡要先移出季打
await assert.rejects(m.removeExternalMember(env, club(), 'U3'), isUserError(/只能移除不在 LINE 上的人/));
await assert.rejects(m.removeExternalMember(env, club(), coach.userId), isUserError(/還在「本季」的季打名單裡/));
await m.adminRegister(env, club(), extra.id, coach.userId); // 另外以臨打身分報了臨時場
await m.removeSeasonMember(env, club(), se.id, coach.userId);
assert.equal(reg(sid3, coach.userId), undefined, '移出季打：未開打場次的名額取消');
await m.removeExternalMember(env, club(), coach.userId);
assert.equal(q(`SELECT COUNT(*) n FROM club_members WHERE user_id=?`, coach.userId)[0].n, 0);
assert.equal(q(`SELECT status FROM registrations WHERE session_id=? AND user_id=?`, extra.id, coach.userId)[0].status, 'cancelled', '尚未開打的報名一併取消');
assert.equal(q(`SELECT display_name FROM users WHERE line_user_id=?`, coach.userId)[0].display_name, '王教練', '使用者紀錄保留，過去的名單仍顯示得出名字');
assert.ok(!(await m.listMembers(env, club())).some((x: any) => x.external));
await assert.rejects(m.removeExternalMember(env, club(), coach.userId), isUserError(/找不到這位成員/));

// ---------- 刪除球團 ----------
// 另一個球團 c2（有自己的時段、季期、場次、報名、記帳、非 LINE 成員），用來確認刪 c1 不會動到別人
q(`INSERT INTO clubs (id, line_group_id, name, casual_fee, created_at) VALUES ('c2','G2','隔壁團',100,?)`, now);
const club2 = () => q(`SELECT * FROM clubs WHERE id='c2'`)[0];
q(`INSERT INTO club_members (club_id, user_id, role, joined_at) VALUES ('c2','U1','owner',?),('c2','U3','member',?)`, now, now);
const sch2 = await m.createSchedule(env, club2(), { weekday: 2, startTime: '20:00', endTime: '22:00', venue: '隔壁館', courts: 1, capacity: 6 });
const se2 = await m.createSeason(env, club2(), { name: '隔壁季', startDate: `${futureYear}-01-01`, endDate: `${futureYear + 1}-12-31`, fee: 1000 });
await m.addSeasonMembers(env, club2(), se2.id, ['U1']);
const coach2 = await m.addExternalSeasonMember(env, club2(), se2.id, '隔壁教練');
const s2a = q(`SELECT * FROM sessions WHERE schedule_id=? ORDER BY start_at`, sch2.id)[0];
await m.adminRegister(env, club2(), s2a.id, 'U3');
const ledger = await import(SRC + '/src/ledger.ts');
await ledger.addLedgerEntry(env, club2(), { category: 'venue', amount: 500, date: d }, 'U1');
await ledger.addLedgerEntry(env, club(), { category: 'shuttle', amount: 800, date: d }, 'U2');
// c1 再加一位非 LINE 成員，刪球團時要跟著清掉
const coach1 = await m.addExternalSeasonMember(env, club(), se.id, '一團教練');
// 兩個球團各有一次抽籤紀錄（成員的勾選＋外面名單）
const drawsMod = await import(SRC + '/src/draws.ts');
for (const [c, uid] of [[club(), 'U2'], [club2(), 'U3']] as const) {
  const dr = await drawsMod.createDraw(env, c, { name: '場地抽籤' }, 'U1');
  await drawsMod.markDraw(env, c, dr.id, { userId: uid, field: 'won', value: true });
  await drawsMod.addOutsideEntries(env, c, dr.id, { names: '外面的人' });
}
const TABLES = ['club_members', 'schedules', 'seasons', 'season_members', 'sessions', 'registrations', 'ledger_entries', 'draws', 'draw_entries'];
const rowsOf = (clubId: string) => Object.fromEntries(TABLES.map((t) => [t, q(
  t === 'season_members' ? `SELECT COUNT(*) n FROM season_members WHERE season_id IN (SELECT id FROM seasons WHERE club_id=?)`
  : t === 'registrations' ? `SELECT COUNT(*) n FROM registrations WHERE session_id IN (SELECT id FROM sessions WHERE club_id=?)`
  : t === 'draw_entries' ? `SELECT COUNT(*) n FROM draw_entries WHERE draw_id IN (SELECT id FROM draws WHERE club_id=?)`
  : `SELECT COUNT(*) n FROM ${t} WHERE club_id=?`, clubId)[0].n]));
const before1 = rowsOf('c1');
const before2 = rowsOf('c2');
assert.ok(Object.values(before1).every((n: any) => n > 0) && Object.values(before2).every((n: any) => n > 0), '兩個球團每張表都有資料');
const auditsBefore = q(`SELECT COUNT(*) n FROM audit_logs`)[0].n;

// 只有擁有者、而且要打對球團名稱
await assert.rejects(m.deleteClub(env, club(), 'admin', '測試'), isUserError(/只有擁有者可以刪除球團/));
await assert.rejects(m.deleteClub(env, club(), 'owner', '測試團'), isUserError(/球團名稱不一樣，沒有刪除/));
await assert.rejects(m.deleteClub(env, club(), 'owner', undefined), isUserError(/球團名稱不一樣，沒有刪除/));
assert.deepEqual(rowsOf('c1'), before1, '沒通過確認就什麼都不刪');

const removed = await m.deleteClub(env, club(), 'owner', ' 測試 ');
assert.deepEqual({ ...removed }, { members: before1.club_members, schedules: before1.schedules, seasons: before1.seasons, sessions: before1.sessions, registrations: before1.registrations, ledgerEntries: before1.ledger_entries, draws: before1.draws, applications: 0 });
assert.equal(q(`SELECT COUNT(*) n FROM clubs WHERE id='c1'`)[0].n, 0);
assert.ok(Object.values(rowsOf('c1')).every((n: any) => n === 0), 'c1 的資料全部刪掉');
assert.deepEqual(rowsOf('c2'), before2, '別的球團原封不動');
assert.equal(q(`SELECT COUNT(*) n FROM clubs WHERE id='c2'`)[0].n, 1);
// 使用者：LINE 上的人保留；c1 手動建立的非 LINE 成員清掉，c2 還在用的留著
const userIds = q(`SELECT line_user_id FROM users`).map((r: any) => r.line_user_id);
assert.ok(['U1', 'U2', 'U3', 'U4', 'U5'].every((u) => userIds.includes(u)));
assert.ok(!userIds.includes(coach1.userId) && !userIds.includes(coach.userId), 'c1 的非 LINE 成員清掉了');
assert.ok(userIds.includes(coach2.userId));
assert.equal(q(`SELECT COUNT(*) n FROM audit_logs`)[0].n, auditsBefore, '稽核紀錄保留');
// 外鍵都還完整
assert.deepEqual(q(`PRAGMA foreign_key_check`), []);
console.log('ALL MANAGE TESTS PASSED');

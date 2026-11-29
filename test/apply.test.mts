// 臨時報名申請：公開頁面送申請、雙方留言、確認加入／婉拒／取消，以及各種限制。
import assert from 'node:assert/strict';
import { createTestDb } from './d1.mts';
const SRC = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const A = await import(SRC + '/src/apply.ts');
const m = await import(SRC + '/src/manage.ts');
const { UserError } = await import(SRC + '/src/types.ts');

const { DB, q } = createTestDb(SRC + '/schema.sql');
const env: any = { DB, LINE_CHANNEL_SECRET: 'secret', LIFF_ID: 'x', LINE_CHANNEL_ACCESS_TOKEN: 'x' };
const NOW = Date.now();
const H = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const t0 = iso(NOW);
for (const [id, n] of [['U1', '團長'], ['U2', '季打乙'], ['U9', '別團']]) q('INSERT INTO users VALUES (?,?,NULL,?)', id, n, t0);
q(`INSERT INTO clubs (id, line_group_id, name, casual_fee, casual_fees, rules, created_at) VALUES ('c1','G1','快樂羽球團',250,'[{"amount":250,"label":null},{"amount":200,"label":"學生"}]','請準時',?)`, t0);
q(`INSERT INTO clubs (id, line_group_id, name, created_at) VALUES ('c2','G2','隔壁團',?)`, t0);
q(`INSERT INTO club_members (club_id, user_id, role, joined_at) VALUES ('c1','U1','owner',?),('c1','U2','member',?),('c2','U9','owner',?)`, t0, t0, t0);
const club = (id = 'c1') => q(`SELECT * FROM clubs WHERE id=?`, id)[0];
const userError = (re: RegExp) => (e: unknown) => e instanceof UserError && re.test((e as Error).message);
const plain = (x: any) => JSON.parse(JSON.stringify(x));
const sess = (id: string, start: number, o: { status?: string; capacity?: number; club?: string } = {}) =>
  q(`INSERT INTO sessions (id, club_id, start_at, end_at, venue, court_no, courts, capacity, reg_open_at, reg_close_at, status) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    id, o.club ?? 'c1', iso(start), iso(start + 2 * H), '某球館', '第 3 場', 1, o.capacity ?? 2, iso(start - 72 * H), iso(start - H), o.status ?? 'open');
sess('s1', NOW + 48 * H);
sess('s2', NOW + 7 * 24 * H);
sess('later', NOW + 14 * 24 * H, { status: 'scheduled' }); // 還沒開放報名：不列、不能申請
sess('closed', NOW + 2 * H, { status: 'closed' });          // 已截止：不列、不能申請
sess('past', NOW - 24 * H, { status: 'done' });
sess('rain', NOW + 24 * H, { status: 'cancelled' });
sess('other', NOW + 48 * H, { club: 'c2' });
// s1 已經有一位季打正取：上限 2，還剩 1 個名額
q(`INSERT INTO registrations (id, session_id, user_id, kind, status, queued_at, updated_at) VALUES ('rs','s1','U2','season','confirmed',?,?)`, t0, t0);

// ---- 公開頁面：每一場一個連結（?s=），只看得到那一場的名額、狀態；球團名稱、規則、臨打費；看不到名單 ----
let info = plain(await A.applyInfo(env, 'c1', null, 's1'));
assert.deepEqual(info.session, {
  id: 's1', startAt: iso(NOW + 48 * H), endAt: iso(NOW + 50 * H), venue: '某球館', courtNo: '第 3 場', status: 'open', cancelReason: null,
  capacity: 2, confirmed: 1, waitlist: 0, regOpenAt: iso(NOW + 48 * H - 72 * H),
});
assert.deepEqual([info.club.name, info.club.rules, info.club.casualFee, info.club.casualFees, info.me], ['快樂羽球團', '請準時', 250, [{ amount: 250, label: null }, { amount: 200, label: '學生' }], null]);
assert.ok(!JSON.stringify(info).includes('季打乙'), '公開頁面看不到名單');
assert.equal((await A.applyInfo(env, 'c1', null, 'later')).session!.status, 'scheduled', '還沒開放的也看得到是哪一場（頁面說幾點開放）');
assert.equal((await A.applyInfo(env, 'c1', null, null)).session, null, '沒帶場次');
assert.equal((await A.applyInfo(env, 'c1', null, 'other')).session, null, '別團的場次');
await assert.rejects(A.applyInfo(env, 'nope', null, 's1'), userError(/找不到這個球團/));

// ---- 送申請：檢查欄位與場次 ----
const submit = (input: any, key: string | null = null, ip: string | null = '1.1.1.1', now = NOW) => A.submitApplication(env, 'c1', key, input, ip, now);
await assert.rejects(submit({ sessionId: 's1' }), userError(/請填寫名字/));
await assert.rejects(submit({ name: '小明', sessionId: 'nope' }), userError(/找不到這個場次/));
await assert.rejects(submit({ name: '小明', sessionId: 'other' }), userError(/找不到這個場次/), '別團的場次');
await assert.rejects(submit({ name: '小明', sessionId: 'rain' }), userError(/已取消/));
await assert.rejects(submit({ name: '小明', sessionId: 'past' }), userError(/已經開始/));
await assert.rejects(submit({ name: '小明', sessionId: 'later' }), userError(/還沒開放報名/));
await assert.rejects(submit({ name: '小明', sessionId: 'closed' }), userError(/已經截止報名/));
await assert.rejects(submit({ name: '小明', sessionId: 's1', level: 30 }), userError(/程度/));
await assert.rejects(submit({ name: '小明', sessionId: 's1', message: '字'.repeat(501) }), userError(/留言最多 500 個字/));
await assert.rejects(submit({ name: '小明', sessionId: 's1', fee: 300 }), userError(/請從球團設定的臨打費裡選一個/));
const r1 = await submit({ name: ' 小明 ', sessionId: 's1', fee: 200, level: 6, message: '  你好，我打了三年\r\n平常在新莊  ' });
assert.ok(r1.key && r1.key.length >= 30, '第一次申請拿到金鑰');
const k1 = r1.key!;
assert.equal(q(`SELECT COUNT(*) n FROM applicants WHERE key_hash = ?`, k1)[0].n, 0, '資料庫只存雜湊');
assert.deepEqual(q(`SELECT name, user_id FROM applicants`).map((r: any) => ({ ...r })), [{ name: '小明', user_id: null }]);
assert.deepEqual({ ...q(`SELECT status, fee_amount, level FROM applications WHERE id=?`, r1.id)[0] }, { status: 'pending', fee_amount: 200, level: 6 });
assert.equal(q(`SELECT body FROM application_messages WHERE application_id=?`, r1.id)[0].body, '你好，我打了三年\n平常在新莊');

// 帶金鑰看得到自己的申請；同一場不能重複；再申請別場不用再填名字、不會再發金鑰
info = plain(await A.applyInfo(env, 'c1', k1, null));
assert.equal(info.me.name, '小明');
assert.deepEqual(info.me.applications.map((a: any) => [a.session.id, a.status, a.messages.length, a.unread]), [['s1', 'pending', 1, 0]]);
await assert.rejects(submit({ sessionId: 's1' }, k1), userError(/已經申請過這一場/));
const r2 = await submit({ name: '別的名字', sessionId: 's2' }, k1);
assert.equal(r2.key, null);
assert.equal(q(`SELECT COUNT(*) n FROM applicants`)[0].n, 1, '同一個人');
// 金鑰不對：當成沒申請過
assert.equal((await A.applyInfo(env, 'c1', 'wrong-key', null)).me, null);
assert.equal((await A.applyInfo(env, 'c2', k1, null)).me, null, '別的球團用同一把金鑰也認不到');
await assert.rejects(A.applicantMessage(env, 'c1', 'wrong-key', r1.id, 'hi', NOW), userError(/找不到你的申請/));

// ---- 管理員：每一場的清單、未讀、留言 ----
const forSession = async (sid: string) => plain(await A.sessionApplications(env, club(), sid));
const list = await forSession('s1');
assert.deepEqual(list.map((a: any) => [a.name, a.session.id, a.status, a.unread, a.lastMessage?.body ?? null]), [
  ['小明', 's1', 'pending', 1, '你好，我打了三年\n平常在新莊'],
]);
assert.deepEqual((await forSession('s2')).map((a: any) => [a.name, a.unread, a.lastMessage]), [['小明', 0, null]]);
assert.equal(await A.attentionCount(env, club(), NOW), 2, '等待確認的兩筆');
// 場次列表上每一場的數字
const sessCounts = async () => Object.fromEntries((await m.listAdminSessions(env, club(), NOW)).map((x: any) => [x.id, [x.applications, x.apply_attention]]));
assert.deepEqual([(await sessCounts()).s1, (await sessCounts()).s2, (await sessCounts()).later], [[1, 1], [1, 1], [0, 0]]);
let detail = plain(await A.applicationDetail(env, club(), r1.id));
assert.deepEqual([detail.application.level, detail.application.feeAmount, detail.messages.length, detail.registration], [6, 200, 1, null]);
assert.equal((await forSession('s1')).find((a: any) => a.id === r1.id).unread, 0, '看過就算已讀');
await assert.rejects(A.applicationDetail(env, club('c2'), r1.id), userError(/找不到這筆申請/), '別團的管理員看不到');
await A.adminMessage(env, club(), r1.id, 'U1', '歡迎！請問會自己帶球嗎？', NOW + 1000);
await assert.rejects(A.adminMessage(env, club(), r1.id, 'U1', '   ', NOW), userError(/請輸入留言/));
detail = plain(await A.applicationDetail(env, club(), r1.id));
assert.deepEqual(detail.messages.map((x: any) => [x.author, x.authorName]), [['applicant', null], ['admin', '團長']]);
// 申請人看到新留言，看過之後就不算新的；公開頁面不帶管理員的名字
info = plain(await A.applyInfo(env, 'c1', k1, null));
const mine = () => info.me.applications.find((a: any) => a.id === r1.id);
assert.equal(mine().unread, 1);
assert.ok(!('authorName' in mine().messages[1]));
info = plain(await A.applyInfo(env, 'c1', k1, null));
assert.equal(mine().unread, 0);
// 申請人回覆：管理員那邊有新留言；自己的不算新留言
await A.applicantMessage(env, 'c1', k1, r1.id, '會，謝謝', NOW + 2000);
assert.equal((await forSession('s1')).find((a: any) => a.id === r1.id).unread, 1);
info = plain(await A.applyInfo(env, 'c1', k1, null));
assert.equal(mine().unread, 0);
await assert.rejects(A.applicantMessage(env, 'c1', k1, r1.id, '', NOW), userError(/請輸入留言/));

// ---- 確認加入：建一個 ext_ 使用者（不加入球團成員），照名額報名，帶申請時選的臨打費與程度 ----
let qr = await A.acceptApplication(env, club(), r1.id, 'U1', NOW);
assert.deepEqual(plain(qr), { status: 'confirmed', position: 0 });
const u1 = q(`SELECT user_id FROM applicants WHERE name='小明'`)[0].user_id;
assert.match(u1, /^ext_/);
assert.equal(q(`SELECT display_name FROM users WHERE line_user_id=?`, u1)[0].display_name, '小明');
assert.equal(q(`SELECT COUNT(*) n FROM club_members WHERE user_id=?`, u1)[0].n, 0, '不是球團成員');
const reg1 = q(`SELECT * FROM registrations WHERE session_id='s1' AND user_id=?`, u1)[0];
assert.deepEqual([reg1.kind, reg1.status, reg1.fee_amount, reg1.level], ['casual', 'confirmed', 200, 6], '申請時選的臨打費帶進報名');
assert.equal(q(`SELECT registration_id FROM applications WHERE id=?`, r1.id)[0].registration_id, reg1.id);
await assert.rejects(A.acceptApplication(env, club(), r1.id, 'U1', NOW), userError(/已經處理過了/));
info = plain(await A.applyInfo(env, 'c1', k1, null));
assert.deepEqual([mine().status, mine().registration, mine().messages.at(-1).body], ['accepted', { status: 'confirmed', position: null }, '管理員已確認加入：正取']);
assert.equal(await A.attentionCount(env, club(), NOW), 1);

// 第二個人：名額滿了，確認後排候補
const r3 = await submit({ name: '阿華', sessionId: 's1' }, null, '2.2.2.2');
const k3 = r3.key!;
qr = await A.acceptApplication(env, club(), r3.id, 'U1', NOW);
assert.deepEqual(plain(qr), { status: 'waitlist', position: 1 });
const u3 = q(`SELECT user_id FROM applicants WHERE name='阿華'`)[0].user_id;
assert.match((await A.applicationDetail(env, club(), r3.id)).messages.at(-1).body, /候補第 1 位/);

// ---- 申請人取消已確認的：報名一併取消、候補遞補（回傳給路由推播） ----
const w = await A.withdraw(env, 'c1', k1, r1.id, NOW);
assert.equal(w.promoted.user_id, u3);
assert.equal(q(`SELECT status FROM registrations WHERE id=?`, reg1.id)[0].status, 'cancelled');
assert.equal(q(`SELECT status FROM applications WHERE id=?`, r1.id)[0].status, 'withdrawn');
info = plain(await A.applyInfo(env, 'c1', k3, null));
assert.deepEqual(info.me.applications[0].registration, { status: 'confirmed', position: null }, '阿華遞補成正取');
await assert.rejects(A.withdraw(env, 'c1', k1, r1.id, NOW), userError(/已經結束/));
await assert.rejects(A.applicantMessage(env, 'c1', k1, r1.id, '還在嗎', NOW), userError(/已經結束/));
await assert.rejects(A.withdraw(env, 'c1', k3, r2.id, NOW), userError(/找不到這筆申請/), '不能動別人的申請');
// 取消後可以再申請同一場；再被確認時沿用同一個 ext_ 使用者
const r4 = await submit({ sessionId: 's1' }, k1);
await A.acceptApplication(env, club(), r4.id, 'U1', NOW);
assert.equal(q(`SELECT user_id FROM applicants WHERE name='小明'`)[0].user_id, u1);
assert.equal(q(`SELECT COUNT(*) n FROM users WHERE display_name='小明'`)[0].n, 1);

// ---- 婉拒：可以附一段話；之後申請人不能再留言，等待確認的取消 ----
await A.declineApplication(env, club(), r2.id, 'U1', '這場已經滿了，下次見', NOW);
detail = plain(await A.applicationDetail(env, club(), r2.id));
assert.deepEqual(detail.messages.map((x: any) => [x.author, x.body]), [['admin', '這場已經滿了，下次見'], ['system', '管理員婉拒了這次申請']]);
assert.equal(detail.application.status, 'declined');
await assert.rejects(A.applicantMessage(env, 'c1', k1, r2.id, '好', NOW), userError(/已經結束/));
await assert.rejects(A.declineApplication(env, club(), r2.id, 'U1', '', NOW), userError(/已經處理過了/));
const r5 = await submit({ sessionId: 's2' }, k1);
await A.withdraw(env, 'c1', k1, r5.id, NOW);
assert.equal(q(`SELECT status FROM applications WHERE id=?`, r5.id)[0].status, 'withdrawn');
assert.equal((await A.applicationDetail(env, club(), r5.id)).messages.at(-1).body, '申請人取消了申請');

// ---- 限制 ----
// 留言：一小時最多 20 則
for (let i = 0; i < 20; i++) await A.applicantMessage(env, 'c1', k3, r3.id, `第 ${i} 則`, NOW + i);
await assert.rejects(A.applicantMessage(env, 'c1', k3, r3.id, '再一則', NOW + 30), userError(/留言太頻繁/));
await A.applicantMessage(env, 'c1', k3, r3.id, '一小時後', NOW + 2 * H);
// 同一個人同時最多 3 筆等待確認
for (const [id, d] of [['s3', 8], ['s4', 9], ['s5', 10], ['s6', 11]] as const) sess(id, NOW + d * 24 * H);
const k6 = (await submit({ name: '小芳', sessionId: 's3' }, null, '3.3.3.3')).key!;
await submit({ sessionId: 's4' }, k6);
await submit({ sessionId: 's5' }, k6);
await assert.rejects(submit({ sessionId: 's6' }, k6), userError(/已經有 3 筆申請在等/));
// 同一個來源一天最多建立 5 個申請人（隔天、不同來源就可以）
const before = q(`SELECT COUNT(*) n FROM applicants`)[0].n;
for (let i = 0; i < 5; i++) await submit({ name: `路人${i}`, sessionId: 's6' }, null, '9.9.9.9');
await assert.rejects(submit({ name: '路人5', sessionId: 's6' }, null, '9.9.9.9'), userError(/申請太頻繁/));
await submit({ name: '路人5', sessionId: 's6' }, null, '9.9.9.9', NOW + 25 * H);
await submit({ name: '路人6', sessionId: 's6' }, null, '8.8.8.8');
assert.equal(q(`SELECT COUNT(*) n FROM applicants`)[0].n, before + 7);
assert.equal(q(`SELECT COUNT(*) n FROM applicants WHERE ip_hash LIKE '9.9%'`)[0].n, 0, '不存原始 IP');
// 整個球團等待確認的上限
A.LIMITS.pendingPerClub = q(`SELECT COUNT(*) n FROM applications WHERE club_id = 'c1' AND status = 'pending'`)[0].n;
await assert.rejects(submit({ name: '太多了', sessionId: 's6' }, null, '7.7.7.7'), userError(/等待確認的申請太多/));
A.LIMITS.pendingPerClub = 30;
// 場次截止報名之後：不能送新的，但已經申請的人照樣看得到留言、可以回覆；管理員照樣可以確認
q(`UPDATE sessions SET status = 'closed' WHERE id = 's1'`);
await assert.rejects(submit({ sessionId: 's1' }, k6), userError(/已經截止報名/));
info = plain(await A.applyInfo(env, 'c1', k3, 's1'));
assert.deepEqual([info.session.status, info.me.applications.length], ['closed', 1]);
await A.applicantMessage(env, 'c1', k3, r3.id, '截止之後也能留言', NOW + 3 * H);
const late = await submit({ sessionId: 's6' }, k3);
q(`UPDATE sessions SET status = 'closed' WHERE id = 's6'`);
assert.equal((await A.acceptApplication(env, club(), late.id, 'U1', NOW)).status, 'confirmed', '截止後管理員照樣可以確認');
q(`UPDATE sessions SET status = 'open' WHERE id IN ('s1', 's6')`);

// ---- 每一場的清單：等待確認的在前 ----
const order = (await forSession('s6')).map((a: any) => a.status);
assert.ok(order.includes('pending') && order.includes('accepted'));
assert.deepEqual(order, [...order].sort((a: string, b: string) => (a === 'pending' ? 0 : 1) - (b === 'pending' ? 0 : 1)), '等待確認的在前');

// ---- 停用時段：有人申請過的場次留著（申請掛在場次上） ----
const sc = await m.createSchedule(env, club(), { weekday: new Date(NOW + 3 * 24 * H).getDay(), startTime: '20:00', endTime: '22:00', venue: '館', courts: 1, capacity: 4 });
const gen = q(`SELECT id FROM sessions WHERE schedule_id=? ORDER BY start_at`, sc.id).map((r: any) => r.id);
assert.ok(gen.length >= 2);
q(`UPDATE sessions SET status = 'open' WHERE id = ?`, gen[0]);
const k8 = (await submit({ name: '申請時段場', sessionId: gen[0] }, null, '6.6.6.6')).key!;
await A.withdraw(env, 'c1', k8, (await A.applyInfo(env, 'c1', k8, null)).me!.applications[0].id, NOW);
const res = await m.setScheduleActive(env, club(), sc.id, false);
assert.deepEqual([res.kept, res.removed], [1, gen.length - 1]);
assert.equal(q(`SELECT COUNT(*) n FROM sessions WHERE id=?`, gen[0])[0].n, 1);

// ---- 刪除球團：申請、留言、申請人與他們的 ext_ 使用者一併清掉，別的球團不受影響 ----
q(`INSERT INTO applicants (id, club_id, key_hash, name, created_at) VALUES ('apl_c2','c2','h','別團申請人',?)`, t0);
q(`INSERT INTO applications (id, club_id, applicant_id, session_id, status, created_at, updated_at) VALUES ('ap_c2','c2','apl_c2','other','pending',?,?)`, t0, t0);
const removed = await m.deleteClub(env, club(), 'owner', '快樂羽球團');
assert.ok(removed.applications > 5);
assert.deepEqual(
  ['applicants', 'applications'].map((t) => q(`SELECT COUNT(*) n FROM ${t} WHERE club_id='c1'`)[0].n),
  [0, 0],
);
assert.equal(q(`SELECT COUNT(*) n FROM application_messages`)[0].n, 0);
assert.equal(q(`SELECT COUNT(*) n FROM users WHERE line_user_id IN (?, ?)`, u1, u3)[0].n, 0, '申請人的 ext_ 使用者也清掉');
assert.equal(q(`SELECT COUNT(*) n FROM applications WHERE club_id='c2'`)[0].n, 1);

console.log('ALL APPLY TESTS PASSED');

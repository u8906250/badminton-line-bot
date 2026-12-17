// 臨時報名申請：公開頁面、官方帳號聊天室的申請與對話、管理員回覆／確認／婉拒、遞補與取消的通知，以及各種限制。
import assert from 'node:assert/strict';
import { createTestDb } from './d1.mts';
const SRC = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const A = await import(SRC + '/src/apply.ts');
const m = await import(SRC + '/src/manage.ts');
const svc = await import(SRC + '/src/service.ts');
const { handleEvent } = await import(SRC + '/src/commands.ts');
const { UserError } = await import(SRC + '/src/types.ts');
const worker = (await import(SRC + '/src/index.ts')).default;

const { DB, q } = createTestDb(SRC + '/schema.sql');
const env: any = { DB, LINE_CHANNEL_SECRET: 's', LIFF_ID: 'liff-1', LINE_CHANNEL_ACCESS_TOKEN: 'x', LIFF_ORIGIN: 'https://p.example', LOGIN_CHANNEL_ID: 'x' };
const NOW = Date.now();
const H = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const t0 = iso(NOW);

// 假的 LINE：記下推播與回覆；down 模擬額度用完、連不上
const pushes: { to: string; text: string }[] = [];
const replies: string[] = [];
let down: null | 'quota' | 'net' = null;
const names: Record<string, string> = { A1: '小明', A2: '阿華', A3: '小芳' };
globalThis.fetch = (async (url: any, init: any = {}) => {
  const u = String(url);
  const p = u.match(/\/v2\/bot\/profile\/(.+)$/);
  if (p) return names[p[1]] ? new Response(JSON.stringify({ displayName: names[p[1]] })) : new Response('{}', { status: 404 });
  if (u.endsWith('/v2/bot/info')) return new Response(JSON.stringify({ basicId: '@123abcde' }));
  if (u.endsWith('/message/reply')) { replies.push(JSON.parse(init.body).messages.map((x: any) => x.text).join('|')); return new Response('{}'); }
  if (u.endsWith('/message/push')) {
    if (down === 'net') throw new TypeError('fetch failed');
    if (down) return new Response('{"message":"You have reached your monthly limit."}', { status: 429 });
    const b = JSON.parse(init.body);
    pushes.push({ to: b.to, text: b.messages[0].text });
    return new Response('{}');
  }
  throw new Error('unexpected request: ' + u);
}) as any;

for (const [id, n] of [['U1', '團長'], ['U2', '季打乙'], ['U3', '成員丙'], ['U9', '別團']]) q('INSERT INTO users VALUES (?,?,NULL,?)', id, n, t0);
q(`INSERT INTO clubs (id, line_group_id, name, casual_fee, casual_fees, rules, created_at) VALUES ('c1','G1','測試羽球團',250,'[{"amount":250,"label":null},{"amount":200,"label":"學生"}]','請準時',?)`, t0);
q(`INSERT INTO clubs (id, line_group_id, name, created_at) VALUES ('c2','G2','隔壁團',?)`, t0);
q(`INSERT INTO club_members (club_id, user_id, role, joined_at) VALUES ('c1','U1','owner',?),('c1','U2','member',?),('c1','U3','member',?),('c2','U9','owner',?)`, t0, t0, t0, t0);
const club = (id = 'c1') => q(`SELECT * FROM clubs WHERE id=?`, id)[0];
const userError = (re: RegExp) => (e: unknown) => e instanceof UserError && re.test((e as Error).message);
const plain = (x: any) => JSON.parse(JSON.stringify(x));
const sess = (id: string, start: number, o: { status?: string; capacity?: number; club?: string } = {}) =>
  q(`INSERT INTO sessions (id, club_id, start_at, end_at, venue, court_no, courts, capacity, reg_open_at, reg_close_at, status) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    id, o.club ?? 'c1', iso(start), iso(start + 2 * H), '某球館', '第 3 場', 1, o.capacity ?? 2, iso(start - 72 * H), iso(start - H), o.status ?? 'open');
sess('sch_1_s1', NOW + 48 * H);
sess('s2x', NOW + 7 * 24 * H);
sess('later', NOW + 14 * 24 * H, { status: 'scheduled' });
sess('closed', NOW + 2 * H, { status: 'closed' });
sess('past', NOW - 24 * H, { status: 'done' });
sess('rain', NOW + 24 * H, { status: 'cancelled' });
sess('other', NOW + 48 * H, { club: 'c2' });
const S = (id: string) => q(`SELECT * FROM sessions WHERE id=?`, id)[0];
// s1 已經有一位季打正取：上限 2，還剩 1 個名額
q(`INSERT INTO registrations (id, session_id, user_id, kind, status, queued_at, updated_at) VALUES ('rs','sch_1_s1','U2','season','confirmed',?,?)`, t0, t0);

// ---- 公開頁面：只看得到連結上那一場與球團資訊，看不到名單；報名中才給打開聊天室的網址 ----
const getPage = async (s: string | null, c = 'c1') => {
  const res = await worker.fetch(new Request(`https://p.example/api/apply/${c}${s ? `?s=${s}` : ''}`), env, { waitUntil() {}, passThroughOnException() {} } as any);
  return { status: res.status, body: (await res.json()) as any };
};
let page = (await getPage('sch_1_s1')).body;
assert.deepEqual([page.session.status, page.session.capacity, page.session.confirmed, page.club.rules, page.club.casualFee], ['open', 2, 1, '請準時', 250]);
assert.ok(!JSON.stringify(page).includes('季打乙'), '公開頁面看不到名單');
assert.match(page.text, /^申請臨打 \d+\/\d+（.）\d\d:\d\d \[sch_1_s1\]$/);
assert.equal(page.lineId, '@123abcde');
assert.equal(page.lineUrl, `https://line.me/R/oaMessage/%40123abcde/?${encodeURIComponent(page.text)}`);
for (const s of ['later', 'closed', 'past', 'rain']) {
  page = (await getPage(s)).body;
  assert.deepEqual([page.session.id, page.lineUrl, page.text], [s, null, null], `${s} 不給申請`);
}
assert.equal((await getPage(null)).body.session, null);
assert.equal((await getPage('other')).body.session, null, '別團的場次');
assert.equal((await getPage('sch_1_s1', 'nope')).status, 400);

// ---- 聊天室：沒有申請時回覆怎麼使用；送出打好的訊息就是申請 ----
const say = (u: string, text: string, now = NOW) => A.handleChat(env, u, { type: 'text', text }, now);
const applyTo = (u: string, s: string, extra = '', now = NOW) => say(u, `${A.applyText(club(S(s).club_id), S(s))}${extra}`, now);
assert.match((await say('A1', '你好'))!, /目前沒有進行中的申請/);
assert.match((await A.handleChat(env, 'A1', { type: 'sticker' }, NOW))!, /目前沒有進行中的申請/);
await assert.rejects(say('A1', '申請臨打 [nope]'), userError(/找不到這一場/));
await assert.rejects(applyTo('A1', 'rain'), userError(/已取消/));
await assert.rejects(applyTo('A1', 'past'), userError(/已經開始/));
await assert.rejects(applyTo('A1', 'later'), userError(/還沒開放報名/));
await assert.rejects(applyTo('A1', 'closed'), userError(/已經截止報名/));
await assert.rejects(applyTo('U3', 'sch_1_s1'), userError(/已經是「測試羽球團」的成員，不用申請/));
const answer = await applyTo('A1', 'sch_1_s1', 'hi 我打了三年');
assert.match(answer!, /已收到你的申請.*\n測試羽球團 .*\n某球館 第 3 場/);
assert.equal(pushes.length, 0, '申請用 reply 回覆，不花推播額度');
assert.equal(q(`SELECT display_name FROM users WHERE line_user_id='A1'`)[0].display_name, '小明', '名字用 LINE 的');
assert.equal(q(`SELECT COUNT(*) n FROM club_members WHERE user_id='A1'`)[0].n, 0, '不是球團成員');
await assert.rejects(applyTo('A1', 'sch_1_s1'), userError(/已經申請過/));
const id1 = q(`SELECT id FROM applications WHERE user_id='A1'`)[0].id;

// ---- 聊天室說的話轉進申請，不另外回覆；圖片說明看不到，貼圖不理 ----
assert.equal(await say('A1', '請問有停車場嗎？'), null);
assert.match((await A.handleChat(env, 'A1', { type: 'image' }, NOW))!, /只能把文字轉給管理員/);
assert.equal(await A.handleChat(env, 'A1', { type: 'sticker' }, NOW), null);
const forSession = async (s: string) => plain(await A.sessionApplications(env, club(), s));
assert.deepEqual((await forSession('sch_1_s1')).map((a: any) => [a.name, a.status, a.unread, a.lastMessage.body, a.acceptedBefore]), [['小明', 'pending', 2, '請問有停車場嗎？', 0]]);
const counts = async () => Object.fromEntries((await m.listAdminSessions(env, club(), NOW)).map((x: any) => [x.id, [x.applications, x.apply_attention]]));
assert.deepEqual([(await counts()).sch_1_s1, (await counts()).s2x], [[1, 1], [0, 0]]);
assert.equal(await A.attentionCount(env, club(), NOW), 1);
const detail = async (id: string) => plain(await A.applicationDetail(env, club(), id));
assert.deepEqual((await detail(id1)).messages.map((x: any) => [x.author, x.body]), [['applicant', 'hi 我打了三年'], ['applicant', '請問有停車場嗎？']]);
assert.equal((await forSession('sch_1_s1'))[0].unread, 0, '看過就算已讀');
await assert.rejects(A.applicationDetail(env, club('c2'), id1), userError(/找不到這筆申請/), '別團的管理員看不到');

// ---- 管理員回覆：推播到他的 LINE；沒送到留下原因 ----
await assert.rejects(A.adminMessage(env, club(), id1, 'U1', '  '), userError(/請輸入留言/));
assert.deepEqual(await A.adminMessage(env, club(), id1, 'U1', '有，在地下室', NOW + 1), { sendError: null });
assert.equal(pushes.length, 1);
assert.equal(pushes[0].to, 'A1');
assert.match(pushes[0].text, /^【測試羽球團 .+】管理員：\n有，在地下室$/);
down = 'quota';
assert.deepEqual(await A.adminMessage(env, club(), id1, 'U1', '還在嗎', NOW + 2), { sendError: '本月 LINE 推播額度用完了' });
down = 'net';
assert.deepEqual(await A.adminMessage(env, club(), id1, 'U1', '哈囉', NOW + 3), { sendError: 'LINE 傳送失敗' });
down = null;
assert.deepEqual((await detail(id1)).messages.slice(2).map((x: any) => [x.authorName, x.body, x.sendError]), [['團長', '有，在地下室', null], ['團長', '還在嗎', '本月 LINE 推播額度用完了'], ['團長', '哈囉', 'LINE 傳送失敗']]);

// ---- 確認加入：照名額報名（臨打費、程度空著），通知他；第二位排候補 ----
pushes.length = 0;
let r: any = await A.acceptApplication(env, club(), id1, 'U1', NOW);
assert.deepEqual(plain(r), { status: 'confirmed', position: 0, sendError: null });
assert.match(pushes[0].text, /已經加入：\n測試羽球團 .*\n某球館 第 3 場\n不能來請輸入「取消報名」/);
const reg1 = q(`SELECT * FROM registrations WHERE user_id='A1'`)[0];
assert.deepEqual([reg1.kind, reg1.status, reg1.fee_amount, reg1.session_id], ['casual', 'confirmed', null, 'sch_1_s1']);
assert.equal((await m.attendanceList(env, club(), 'sch_1_s1')).rows.find((x: any) => x.userId === 'A1').defaultFee, 250);
await assert.rejects(A.acceptApplication(env, club(), id1, 'U1', NOW), userError(/已經處理過了/));
assert.deepEqual((await detail(id1)).registration, { status: 'confirmed', position: null });
await applyTo('A2', 'sch_1_s1');
const id2 = q(`SELECT id FROM applications WHERE user_id='A2'`)[0].id;
r = await A.acceptApplication(env, club(), id2, 'U1', NOW);
assert.deepEqual([r.status, r.position], ['waitlist', 1]);
assert.match(pushes.at(-1)!.text, /候補第 1 位：.*遞補到會在這裡通知你/s);

// ---- 申請人取消報名：候補遞補，群組用名字通知（不在群組的人不能 @），遞補的人另外收到通知 ----
pushes.length = 0;
assert.match((await say('A1', '取消報名'))!, /^已取消 .+ 的報名。$/);
assert.equal(q(`SELECT status FROM registrations WHERE id=?`, reg1.id)[0].status, 'cancelled');
assert.equal(q(`SELECT status FROM registrations WHERE user_id='A2'`)[0].status, 'confirmed');
assert.deepEqual(pushes.map((p) => p.to), ['G1', 'A2']);
assert.match(pushes[0].text, /^阿華 已從候補遞補為正取/);
assert.match(pushes[1].text, /^測試羽球團 .+：你已從候補遞補為正取$/);
assert.equal((await detail(id2)).messages.at(-1).body, '你已從候補遞補為正取');
assert.match((await say('A1', '那下次'))!, /目前沒有進行中的申請/);
assert.equal(q(`SELECT COUNT(*) n FROM audit_logs WHERE action IN ('application.create','application.withdraw')`)[0].n, 3);

// 群組指令造成的遞補（reply）：申請進來的人也會另外收到
await applyTo('A1', 'sch_1_s1');
const id3 = q(`SELECT id FROM applications WHERE user_id='A1' AND status='pending'`)[0].id;
await A.acceptApplication(env, club(), id3, 'U1', NOW);
assert.equal((await forSession('sch_1_s1')).find((a: any) => a.id === id3).acceptedBefore, 0, '取消掉的不算來過');
pushes.length = 0; replies.length = 0;
await svc.leave(env, S('sch_1_s1'), 'U2').then(async (p: any) => (await import(SRC + '/src/notify.ts')).noticePromoted(env, club(), S('sch_1_s1'), p));
assert.deepEqual(pushes.map((p) => [p.to, /遞補為正取/.test(p.text)]), [['A1', true]]);

// 管理員調低上限：退回候補也通知
const notify = await import(SRC + '/src/notify.ts');
pushes.length = 0;
await notify.pushChanges(env, club(), await m.setSessionCapacity(env, club(), 'sch_1_s1', 1));
assert.deepEqual(pushes.map((p) => p.to), ['G1', 'A1']);
assert.match(pushes[1].text, /因為名額調整，你改為候補/);
// 管理員從名單管理取消他的報名之後，可以重新申請同一場
await m.adminCancelRegistration(env, club(), 'sch_1_s1', q(`SELECT registration_id r FROM applications WHERE id=?`, id3)[0].r);
assert.match((await applyTo('A1', 'sch_1_s1'))!, /已收到你的申請/);

// ---- 婉拒：附的話和結果一起傳，只算 1 則 ----
const id4 = q(`SELECT id FROM applications WHERE user_id='A1' AND status='pending'`)[0].id;
pushes.length = 0;
assert.deepEqual(await A.declineApplication(env, club(), id4, 'U1', '這場滿了，下次見', NOW), { sendError: null });
assert.equal(pushes.length, 1);
assert.match(pushes[0].text, /這次沒辦法安排你加入。\n管理員：這場滿了，下次見$/);
assert.deepEqual((await detail(id4)).messages.map((x: any) => [x.author, x.body]), [['admin', '這場滿了，下次見'], ['system', '管理員婉拒了這次申請']]);
await assert.rejects(A.declineApplication(env, club(), id4, 'U1', '', NOW), userError(/已經處理過了/));

// ---- 同時申請兩場：話算在最新那一場；取消要說哪一天 ----
sess('s3x', NOW + 9 * 24 * H);
await applyTo('A3', 's2x');
await applyTo('A3', 's3x', '', NOW + 10);
await say('A3', '我可以兩場都打');
assert.equal((await forSession('s3x'))[0].lastMessage.body, '我可以兩場都打');
assert.equal((await forSession('s2x'))[0].lastMessage, null);
const err: any = await say('A3', '取消申請').catch((e) => e);
const days = [...err.message.matchAll(/取消申請 (\d+\/\d+)/g)].map((x: any) => x[1]);
assert.equal(days.length, 2);
assert.match((await say('A3', `取消申請 ${days[1]}`))!, /已取消 .+ 的申請/);
assert.equal((await forSession('s2x'))[0].status, 'withdrawn');
await assert.rejects(say('A3', '取消申請 1/1x'.replace('x', '')), userError(/沒有 1\/1 的申請/));
assert.equal(await say('A3', '我想取消申請可以嗎'), null, '句子裡提到取消不會真的取消');
assert.equal((await forSession('s3x'))[0].status, 'pending');

// ---- 整場取消：等待確認和已確認的申請人都通知 ----
const { noticeSession } = await import(SRC + '/src/applychat.ts');
pushes.length = 0;
await svc.cancelSession(env, S('s3x'), '下雨');
await noticeSession(env, club(), S('s3x'), '這場取消了（下雨）');
assert.deepEqual(pushes.map((p) => [p.to, /這場取消了（下雨）/.test(p.text)]), [['A3', true]]);

// ---- 有新申請時私訊管理員：各自開關、預設關；只有新申請才通知；傳不出去申請照樣成立 ----
q(`INSERT INTO users VALUES ('U4','副團長',NULL,?)`, t0);
q(`INSERT INTO club_members (club_id, user_id, role, joined_at) VALUES ('c1','U4','admin',?)`, t0);
sess('n1', NOW + 15 * 24 * H); sess('n2', NOW + 16 * 24 * H); sess('n3', NOW + 17 * 24 * H);
names.B1 = '新朋友';
assert.equal(await A.getNotifyApply(env, club(), 'U1'), false, '預設不通知');
pushes.length = 0;
await applyTo('B1', 'n1');
assert.equal(pushes.length, 0);
await A.setNotifyApply(env, club(), 'U1', true);
assert.deepEqual([await A.getNotifyApply(env, club(), 'U1'), await A.getNotifyApply(env, club(), 'U4')], [true, false], '各自開關');
await applyTo('B1', 'n2', '可以帶朋友嗎');
const idN = q(`SELECT id FROM applications WHERE session_id='n2'`)[0].id;
assert.deepEqual(pushes.map((p) => p.to), ['U1']);
assert.match(pushes[0].text, /^【測試羽球團】新的臨時申請\n新朋友 想打 .+，等你確認。\n他說：可以帶朋友嗎\n打開來回覆或確認：https:\/\/liff\.line\.me\/liff-1\?club=c1&apply=/);
assert.ok(pushes[0].text.endsWith(`&apply=${idN}`));
await say('B1', '再問一句');
assert.equal(pushes.length, 1, '之後的對話不通知');
q(`UPDATE club_members SET role = 'member', notify_apply = 1 WHERE user_id = 'U4'`);
down = 'quota';
assert.match((await applyTo('B1', 'n3'))!, /已收到你的申請/);
down = null;
for (const s of ['n1', 'n2', 'n3']) q(`UPDATE applications SET status = 'withdrawn' WHERE session_id = ?`, s);
pushes.length = 0;
await applyTo('B1', 'n1');
assert.deepEqual(pushes.map((p) => p.to), ['U1'], '不是管理員的人打開過也不通知');
q(`UPDATE applications SET status = 'withdrawn' WHERE session_id = 'n1'`);
await applyTo('B1', 'n1');
q(`UPDATE applications SET status = 'withdrawn' WHERE session_id = 'n1'`);
await assert.rejects(applyTo('B1', 'n1'), userError(/今天申請太多次/), '取消再申請不能一直洗通知');
await A.setNotifyApply(env, club(), 'U1', false);

// ---- 常見問題自動回答：看得出在問什麼才答；正在和管理員對話時不亂插話 ----
const { faqTopics } = await import(SRC + '/src/faq.ts');
const same: [string, string[]][] = [
  ['地點', ['地點']], ['請問在哪裡打？', ['地點']], ['幾點開始', ['時間']], ['臨打費多少錢', ['費用']], ['還有名額嗎', ['名額']], ['有什麼規則嗎', ['規則']],
  ['場地費多少', ['費用']], ['時間跟地點？', ['地點', '時間']], ['時間、費用', ['時間', '費用']], ['你好', []], ['請問可以停車嗎', []],
];
for (const [t, topics] of same) assert.deepEqual([faqTopics(t, true), faqTopics(t, false)], [topics, topics], t);
for (const t of ['我時間上可能會晚到', '費用可以轉帳嗎', '規則我都看過了沒問題', '場地很好']) assert.deepEqual(faqTopics(t, true), [], t);
assert.deepEqual(faqTopics('我想了解一下'.repeat(8) + '地點', false), [], '太長的不猜');

// 陌生人：官方帳號服務好幾個球團時猜不出是哪一團，回使用說明；以前申請過、是成員的就知道
assert.match((await say('Z1', '還有名額嗎'))!, /^目前沒有進行中的申請.*\/綁定/s);
let faq = (await say('U3', '地點 時間 費用 名額 規則'))!;
assert.match(faq, /^測試羽球團 .+\n・地點：某球館 第 3 場\n・時間：\d+\/\d+（.）\d\d:\d\d–\d\d:\d\d\n・費用：臨打 \$250、\$200（學生）\n・名額：.+\n・規則：\n請準時\n\n想打臨打/);
assert.match((await say('U3', '哈囉'))!, /也可以直接問我：地點、時間、費用、規則、還有名額嗎/);
assert.match((await say('U9', '費用'))!, /^隔壁團\n・費用：還沒填，請問管理員/);

// 名額：沒有場次、報名中、已滿、已截止、尚未開放
q(`INSERT INTO clubs (id, line_group_id, name, created_at) VALUES ('c3','G3','第三團',?)`, t0);
q(`INSERT INTO users VALUES ('V1','成員',NULL,?)`, t0);
q(`INSERT INTO club_members (club_id, user_id, role, joined_at) VALUES ('c3','V1','owner',?)`, t0);
assert.match((await say('V1', '還有名額嗎'))!, /^第三團\n・名額：目前沒有排定的場次/);
assert.match((await say('V1', '規則'))!, /・規則：沒有另外的規則/);
sess('f1', NOW + 20 * H, { club: 'c3', capacity: 1 });
assert.match((await say('V1', '還有名額嗎'))!, /・名額：報名中，剩 1 個名額/);
q(`INSERT INTO registrations (id, session_id, user_id, kind, status, queued_at, updated_at) VALUES ('rv','f1','V1','casual','confirmed',?,?)`, t0, t0);
assert.match((await say('V1', '還有名額嗎'))!, /・名額：報名中，已滿，可以排候補/);
q(`UPDATE sessions SET status = 'closed' WHERE id = 'f1'`);
assert.match((await say('V1', '還有名額嗎'))!, /・名額：已經截止報名（已滿）/);
q(`UPDATE sessions SET status = 'scheduled', capacity = 4 WHERE id = 'f1'`);
assert.match((await say('V1', '還有名額嗎'))!, /・名額：剩 3 個名額，.+ 開放報名/);

// 有進行中的申請：答他申請的那一場，問題照樣轉給管理員，並記下機器人答過了
sess('fq', NOW + 18 * 24 * H, { capacity: 7 });
await applyTo('C1', 'fq');
const idF = q(`SELECT id FROM applications WHERE user_id='C1'`)[0].id;
pushes.length = 0;
faq = (await say('C1', '請問還有名額嗎？'))!;
assert.match(faq, /・名額：報名中，剩 7 個名額\n\n（機器人自動回答。管理員也看得到你的問題/);
assert.equal(pushes.length, 0, '用 reply 回答，不花額度');
assert.equal(await say('C1', '費用可以轉帳嗎'), null, '個別問題留給管理員');
assert.equal((await forSession('fq'))[0].unread, 2);
assert.deepEqual((await detail(idF)).messages.map((x: any) => [x.author, x.body]), [
  ['applicant', '請問還有名額嗎？'], ['system', '機器人已自動回答：名額'], ['applicant', '費用可以轉帳嗎'],
]);

// ---- 限制：一人 3 筆等待確認、整團上限、一小時 30 則 ----
for (const [i, d] of [[1, 10], [2, 11], [3, 12], [4, 13]] as const) sess(`lim${i}`, NOW + d * 24 * H);
for (const i of [1, 2, 3]) await applyTo('A2', `lim${i}`);
await assert.rejects(applyTo('A2', 'lim4'), userError(/已經有 3 筆申請在等/));
A.LIMITS.pendingPerClub = 3;
await assert.rejects(applyTo('A1', 'lim4'), userError(/等待確認的申請太多/));
A.LIMITS.pendingPerClub = 30;
for (let i = 0; i < 30; i++) await say('A2', `第 ${i} 則`, NOW + i);
await assert.rejects(say('A2', '再一則', NOW + 40), userError(/留言太頻繁/));
assert.equal(await say('A2', '一小時後', NOW + 2 * H), null);
// 場次結束一週後，聊天室的話不再算在那筆申請裡
assert.match((await say('A2', '好久不見', NOW + 40 * 24 * H))!, /目前沒有進行中的申請/);

// ---- 管理員可以自己試一次流程；名字查不到時沿用之前存的 ----
assert.match((await applyTo('U1', 'lim4'))!, /已收到你的申請/);
assert.equal(q(`SELECT display_name FROM users WHERE line_user_id='U1'`)[0].display_name, '團長');

// ---- webhook：一對一訊息用 reply 回覆；規則錯誤也回覆；群組指令不受影響 ----
const chat = async (u: string, message: any, source: any = { type: 'user', userId: u }) => {
  replies.length = 0;
  await handleEvent(env, { type: 'message', replyToken: 'r', source, message });
  return replies;
};
assert.match((await chat('A9', { type: 'text', text: '+1' }))[0], /目前沒有進行中的申請/);
assert.match((await chat('A9', { type: 'text', text: '申請臨打 [nope]' }))[0], /找不到這一場/);
assert.match((await chat('A9', { type: 'text', text: A.applyText(club(), S('lim4')) }))[0], /已收到你的申請/);
assert.equal(q(`SELECT display_name FROM users WHERE line_user_id='A9'`)[0].display_name, 'LINE 使用者');
assert.deepEqual(await chat('A9', { type: 'text', text: '我第一次打' }), [], '轉給管理員的話不用回');
assert.match((await chat('U1', { type: 'text', text: '選單' }, { type: 'group', groupId: 'G1', userId: 'U1' }))[0], /報名頁/);

// ---- 停用時段：有人申請過的場次留著；刪除球團：申請與對話一併刪掉，別的球團不受影響 ----
const sc = await m.createSchedule(env, club(), { weekday: new Date(NOW + 3 * 24 * H).getDay(), startTime: '20:00', endTime: '22:00', venue: '館', courts: 1, capacity: 4 });
const gen = q(`SELECT id FROM sessions WHERE schedule_id=? ORDER BY start_at`, sc.id).map((x: any) => x.id);
q(`UPDATE sessions SET status = 'open' WHERE id = ?`, gen[0]);
await applyTo('A3', gen[0]);
assert.deepEqual(plain(await m.setScheduleActive(env, club(), sc.id, false)), { removed: gen.length - 1, kept: 1 });
q(`INSERT INTO applications (id, club_id, user_id, session_id, status, created_at, updated_at) VALUES ('ap_c2','c2','A1','other','pending',?,?)`, t0, t0);
const removed = await m.deleteClub(env, club(), 'owner', '測試羽球團');
assert.ok(removed.applications > 5);
assert.deepEqual([q(`SELECT COUNT(*) n FROM applications`)[0].n, q(`SELECT COUNT(*) n FROM application_messages`)[0].n], [1, 0]);

// 只剩一個球團：不認識的人問也知道是哪一團
await m.deleteClub(env, club('c3'), 'owner', '第三團');
assert.match((await say('Z1', '還有名額嗎'))!, /^隔壁團 .+\n・名額：報名中，剩 2 個名額\n\n想打臨打/);
assert.match((await say('Z1', '哈囉'))!, /也可以直接問我/);

console.log('ALL APPLY TESTS PASSED');
